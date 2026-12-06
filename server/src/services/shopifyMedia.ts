// Upload images to a Shopify product (edited in the Image Studio, or added by hand) and get back their CDN URL.
// Only ADDS media to the product: nothing in Shopify is deleted or reordered, and nothing is sent to Target here.
import { eq, inArray } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { getActiveEnv, getSync } from '../lib/settings.js';
import { shopifyGraphql, ShopifyError } from '../shopify/client.js';
import { reloadProductFromShopify } from './catalog.js';
import { groupOf, memberColor } from './styleGroups.js';

const STAGED = `mutation StagedImage($input: [StagedUploadInput!]!) {
  stagedUploadsCreate(input: $input) { stagedTargets { url resourceUrl parameters { name value } } userErrors { field message } }
}`;
const ADD_MEDIA = `mutation AddProductMedia($product: ProductUpdateInput!, $media: [CreateMediaInput!]) {
  productUpdate(product: $product, media: $media) { product { id } userErrors { field message } }
}`;
const MEDIA_IDS = `query ProductMediaIds($id: ID!) { product(id: $id) { media(first: 250) { nodes { id } } } }`;
const MEDIA_STATUS = `query MediaStatus($ids: [ID!]!) {
  nodes(ids: $ids) { ... on MediaImage { id status image { url } mediaErrors { message } } }
}`;

const bad = (m: string) => Object.assign(new Error(m), { statusCode: 400 });

/** Same rule as orders/stock: in stage mode Shopify is only written when "allow Shopify writes" is on. */
async function assertShopifyWritable() {
  if ((await getActiveEnv()) === 'production') return;
  const sync = await getSync();
  if (!sync.stage.allowShopifyWrites) throw bad('The hub is in Stage mode and Shopify writes are off (Settings › Stage). Switch to Production to upload images to Shopify.');
}

/** The Shopify product an image belongs to: in a style group each color is its own Shopify product. */
export async function shopifyProductFor(productId: string, color?: string) {
  let pid = productId;
  const g = await groupOf(productId);
  if (g && color && color !== '_all') {
    const vs = await db.select().from(schema.variants).where(inArray(schema.variants.productId, g.members.map((m) => m.id)));
    const byId = new Map(g.members.map((m) => [m.id, m]));
    const v = vs.find((x) => memberColor(byId.get(x.productId)!, x, g.group).toLowerCase() === color.toLowerCase());
    if (v) pid = v.productId;
  } else if (g) pid = g.group.lead_product_id;
  const p = await db.query.products.findFirst({ where: eq(schema.products.id, pid) });
  if (!p) throw Object.assign(new Error('Product not found'), { statusCode: 404 });
  if (p.source !== 'shopify' || !p.sourceId.startsWith('gid://shopify/Product/')) throw bad('This product does not come from Shopify, so images cannot be added there.');
  return p;
}

// one change at a time per product: the new media is found by comparing the product's media before and after
const locks = new Map<string, Promise<unknown>>();
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (locks.get(key) ?? Promise.resolve()).catch(() => undefined).then(fn);
  locks.set(key, run.catch(() => undefined));
  return run;
}

type Attached = { ok: true; mediaId: string; url: string } | { ok: false; error: string };

/** Add several images to the product in ONE Shopify call, then wait for all of them at the same time. */
async function attachAllAndWait(gid: string, sources: string[], alt: string): Promise<Attached[]> {
  const ids = async () => ((((await shopifyGraphql<any>(MEDIA_IDS, { id: gid }, 'shopify-media')).product?.media?.nodes) ?? []) as any[]).map((n) => String(n.id));
  const newIds = await serial(gid, async () => {
    const before = new Set(await ids());
    const r: any = await shopifyGraphql(ADD_MEDIA, { product: { id: gid }, media: sources.map((originalSource) => ({ originalSource, mediaContentType: 'IMAGE', alt: alt.slice(0, 500) })) }, 'shopify-media');
    const errs = r.productUpdate?.userErrors ?? [];
    if (errs.length) throw new ShopifyError('Shopify: ' + errs.map((e: any) => e.message).join('; '));
    return (await ids()).filter((id) => !before.has(id)); // new media are added at the end, in the order sent
  });
  if (newIds.length !== sources.length) throw new ShopifyError(`Shopify added ${newIds.length} of ${sources.length} image(s); reload the images to see them`);
  // Shopify processes the images in the background; check all of them together until each has its CDN URL
  const out: (Attached | null)[] = sources.map(() => null);
  for (let i = 0; i < 90 && out.some((x) => !x); i++) {
    await new Promise((res) => setTimeout(res, i < 20 ? 700 : 2000));
    const open = newIds.map((id, k) => (out[k] ? null : id)).filter(Boolean) as string[];
    const s: any = await shopifyGraphql(MEDIA_STATUS, { ids: open }, 'shopify-media');
    for (const m of (s.nodes ?? []) as any[]) {
      const k = newIds.indexOf(m?.id);
      if (k < 0) continue;
      if (m.status === 'FAILED') out[k] = { ok: false, error: 'Shopify could not process the image: ' + (m.mediaErrors ?? []).map((e: any) => e.message).join('; ') };
      else if (m.status === 'READY' && m.image?.url) out[k] = { ok: true, mediaId: m.id, url: m.image.url };
    }
  }
  return out.map((x) => x ?? { ok: false, error: 'Shopify is still processing this image. It was added to the product; reload the images in a minute.' });
}

export type UploadFile = { filename: string; mimeType: string; data: Buffer };

/**
 * Upload image files (edited images or files from the computer) to the product in Shopify, all in parallel:
 * one staged-upload call, parallel file uploads, one productUpdate, then all images are awaited together.
 * Returns one result per file, in the same order.
 */
export async function uploadProductImages(productId: string, files: UploadFile[], opts: { color?: string; alt?: string } = {}) {
  await assertShopifyWritable();
  if (!files.length) throw bad('No image files');
  const p = await shopifyProductFor(productId, opts.color);
  const results: ({ name: string; ok: boolean; url?: string; mediaId?: string; error?: string })[] = files.map((f) => ({ name: f.filename, ok: false }));
  const valid = files.map((f, i) => ({ f, i })).filter(({ f, i }) => {
    if (!/^image\/(jpeg|png|webp|gif)$/.test(f.mimeType)) { results[i].error = `Shopify accepts JPEG, PNG, WebP or GIF images (got ${f.mimeType})`; return false; }
    if (!f.data.length) { results[i].error = 'The image is empty'; return false; }
    return true;
  });
  if (!valid.length) return { productId: p.id, productTitle: p.title, results };
  const names = valid.map(({ f }) => f.filename.replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'image.jpg');
  const st: any = await shopifyGraphql(STAGED, { input: valid.map(({ f }, k) => ({ resource: 'IMAGE', filename: names[k], mimeType: f.mimeType, httpMethod: 'POST', fileSize: String(f.data.length) })) }, 'shopify-media');
  const se = st.stagedUploadsCreate?.userErrors ?? [];
  if (se.length) throw new ShopifyError('Shopify: ' + se.map((e: any) => e.message).join('; '));
  const targets: any[] = st.stagedUploadsCreate?.stagedTargets ?? [];
  // send every file to Shopify's storage at the same time
  const sent = await Promise.all(valid.map(async ({ f, i }, k) => {
    const t = targets[k];
    if (!t?.url) { results[i].error = 'Shopify did not give an upload address'; return null; }
    try {
      const form = new FormData();
      for (const prm of t.parameters ?? []) form.append(prm.name, prm.value);
      form.append('file', new Blob([new Uint8Array(f.data)], { type: f.mimeType }), names[k]);
      const up = await fetch(t.url, { method: 'POST', body: form, signal: AbortSignal.timeout(180_000) });
      if (!up.ok) { results[i].error = `Upload to Shopify failed (${up.status}): ${(await up.text()).slice(0, 200)}`; return null; }
      return { i, source: String(t.resourceUrl) };
    } catch (e: any) { results[i].error = `Upload to Shopify failed: ${e?.message ?? e}`; return null; }
  }));
  const ready = sent.filter(Boolean) as { i: number; source: string }[];
  if (ready.length) {
    const att = await attachAllAndWait(p.sourceId, ready.map((x) => x.source), opts.alt ?? p.title);
    att.forEach((a, k) => { const r = results[ready[k].i]; if (a.ok) { r.ok = true; r.url = a.url; r.mediaId = a.mediaId; } else r.error = a.error; });
    try { await reloadProductFromShopify(p.id); } catch { /* the images are in Shopify; the pool refreshes on next load */ }
  }
  return { productId: p.id, productTitle: p.title, results };
}

/** Add an image from a web address (https) to the product in Shopify. */
export async function addProductImageFromUrl(productId: string, opts: { color?: string; url: string; alt?: string }) {
  await assertShopifyWritable();
  const url = String(opts.url ?? '').trim();
  if (!/^https:\/\/\S+$/i.test(url)) throw bad('Paste a full image address starting with https://');
  const p = await shopifyProductFor(productId, opts.color);
  const [res] = await attachAllAndWait(p.sourceId, [url], opts.alt ?? p.title);
  if (!res.ok) throw new ShopifyError(res.error);
  try { await reloadProductFromShopify(p.id); } catch { /* ignore */ }
  return { mediaId: res.mediaId, url: res.url, productId: p.id, productTitle: p.title };
}

/** Image hosts the editor may load through the hub (so the canvas can read the pixels). */
const PROXY_HOSTS = [/(^|\.)shopify\.com$/i, /(^|\.)shopifycdn\.com$/i, /(^|\.)myshopify\.com$/i, /(^|\.)scene7\.com$/i, /(^|\.)target\.com$/i, /(^|\.)targetimg1\.com$/i];
export async function proxyImage(raw: string) {
  let u: URL;
  try { u = new URL(raw); } catch { throw bad('Bad image address'); }
  const localMock = !!process.env.SHOPIFY_API_BASE && u.hostname === 'localhost'; // local testing against the mock Shopify only
  if (!localMock && (u.protocol !== 'https:' || !PROXY_HOSTS.some((re) => re.test(u.hostname)))) throw bad('Only Shopify or Target image addresses can be opened in the editor');
  const r = await fetch(u, { signal: AbortSignal.timeout(60_000), redirect: 'follow' });
  if (!r.ok) throw Object.assign(new Error(`Could not load the image (${r.status})`), { statusCode: 502 });
  const type = r.headers.get('content-type') ?? 'image/jpeg';
  if (!type.startsWith('image/')) throw bad('That address is not an image');
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > 40 * 1024 * 1024) throw bad('Image is too large');
  return { type, buf };
}

