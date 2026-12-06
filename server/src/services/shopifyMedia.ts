// Upload images (edited in the Image Studio, or added by hand) to Shopify FILES (Content › Files) and get back their CDN URL.
// The product's own images in Shopify are never touched. The hub remembers the new images on the product
// (overrides._hub_images) so they show in the Images tab, and from there they are sent to Target.
import { eq, inArray, sql } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { getActiveEnv, getSync } from '../lib/settings.js';
import { shopifyGraphql, ShopifyError } from '../shopify/client.js';
import { groupOf, memberColor } from './styleGroups.js';

const STAGED = `mutation StagedImage($input: [StagedUploadInput!]!) {
  stagedUploadsCreate(input: $input) { stagedTargets { url resourceUrl parameters { name value } } userErrors { field message } }
}`;
const FILE_CREATE = `mutation CreateImageFiles($files: [FileCreateInput!]!) {
  fileCreate(files: $files) { files { id fileStatus } userErrors { field message } }
}`;
const FILE_STATUS = `query ImageFileStatus($ids: [ID!]!) {
  nodes(ids: $ids) { ... on MediaImage { id fileStatus image { url } fileErrors { message } } }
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
  return p;
}

type Created = { ok: true; fileId: string; url: string } | { ok: false; error: string };

/** Create image files in Shopify Files (one call for all), then wait for all of them at the same time. */
async function createFilesAndWait(sources: string[], alt: string): Promise<Created[]> {
  const r: any = await shopifyGraphql(FILE_CREATE, { files: sources.map((originalSource) => ({ originalSource, contentType: 'IMAGE', alt: alt.slice(0, 500) })) }, 'shopify-files');
  const errs = r.fileCreate?.userErrors ?? [];
  if (errs.length) throw new ShopifyError('Shopify: ' + errs.map((e: any) => e.message).join('; '));
  const ids: string[] = (r.fileCreate?.files ?? []).map((f: any) => String(f.id));
  if (ids.length !== sources.length) throw new ShopifyError(`Shopify created ${ids.length} of ${sources.length} file(s)`);
  // Shopify processes the files in the background; check all of them together until each has its CDN URL
  const out: (Created | null)[] = sources.map(() => null);
  for (let i = 0; i < 90 && out.some((x) => !x); i++) {
    await new Promise((res) => setTimeout(res, i < 20 ? 700 : 2000));
    const open = ids.filter((_, k) => !out[k]);
    const s: any = await shopifyGraphql(FILE_STATUS, { ids: open }, 'shopify-files');
    for (const m of (s.nodes ?? []) as any[]) {
      const k = ids.indexOf(m?.id);
      if (k < 0) continue;
      if (m.fileStatus === 'FAILED') out[k] = { ok: false, error: 'Shopify could not process the image: ' + (m.fileErrors ?? []).map((e: any) => e.message).join('; ') };
      else if (m.fileStatus === 'READY' && m.image?.url) out[k] = { ok: true, fileId: m.id, url: m.image.url };
    }
  }
  return out.map((x) => x ?? { ok: false, error: 'Shopify is still processing this image. It is in Shopify Files; try again in a minute.' });
}

/** Remember the new images on the product so the Images tab shows them (atomic: never overwrites other edits). */
async function rememberHubImages(productId: string, urls: string[]) {
  if (!urls.length) return;
  await db.execute(sql`UPDATE products SET overrides = jsonb_set(coalesce(overrides, '{}'::jsonb), '{_hub_images}',
    coalesce(overrides->'_hub_images', '[]'::jsonb) || ${JSON.stringify(urls)}::jsonb), updated_at = now() WHERE id = ${productId}`);
}

export type UploadFile = { filename: string; mimeType: string; data: Buffer };

/**
 * Upload image files (edited images or files from the computer) to Shopify Files, all in parallel:
 * one staged-upload call, parallel file uploads, one fileCreate, then all images are awaited together.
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
    const att = await createFilesAndWait(ready.map((x) => x.source), opts.alt ?? p.title);
    att.forEach((a, k) => { const r = results[ready[k].i]; if (a.ok) { r.ok = true; r.url = a.url; r.mediaId = a.fileId; } else r.error = a.error; });
    await rememberHubImages(p.id, results.filter((r) => r.ok && r.url).map((r) => r.url!));
  }
  return { productId: p.id, productTitle: p.title, results };
}

/** Add an image from a web address (https) to Shopify Files. */
export async function addProductImageFromUrl(productId: string, opts: { color?: string; url: string; alt?: string }) {
  await assertShopifyWritable();
  const url = String(opts.url ?? '').trim();
  if (!/^https:\/\/\S+$/i.test(url)) throw bad('Paste a full image address starting with https://');
  const p = await shopifyProductFor(productId, opts.color);
  const [res] = await createFilesAndWait([url], opts.alt ?? p.title);
  if (!res.ok) throw new ShopifyError(res.error);
  await rememberHubImages(p.id, [res.url]);
  return { mediaId: res.fileId, url: res.url, productId: p.id, productTitle: p.title };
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

