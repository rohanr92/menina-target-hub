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

async function attachAndWait(gid: string, originalSource: string, alt: string) {
  // remember which media the product already has, so the new one can be found afterwards
  const ids = async () => new Set<string>((((await shopifyGraphql<any>(MEDIA_IDS, { id: gid }, 'shopify-media')).product?.media?.nodes) ?? []).map((n: any) => n.id));
  const before = await ids();
  const r: any = await shopifyGraphql(ADD_MEDIA, { product: { id: gid }, media: [{ originalSource, mediaContentType: 'IMAGE', alt: alt.slice(0, 500) }] }, 'shopify-media');
  const errs = r.productUpdate?.userErrors ?? [];
  if (errs.length) throw new ShopifyError('Shopify: ' + errs.map((e: any) => e.message).join('; '));
  const mediaId = [...(await ids())].find((id) => !before.has(id));
  if (!mediaId) throw new ShopifyError('Shopify did not return the new image');
  // Shopify processes the image in the background; wait until it has its CDN URL
  for (let i = 0; i < 40; i++) {
    await new Promise((res) => setTimeout(res, i < 5 ? 1000 : 2000));
    const s: any = await shopifyGraphql(MEDIA_STATUS, { ids: [mediaId] }, 'shopify-media');
    const m = (s.nodes ?? [])[0];
    if (m?.status === 'FAILED') throw new ShopifyError('Shopify could not process the image: ' + (m.mediaErrors ?? []).map((e: any) => e.message).join('; '));
    if (m?.status === 'READY' && m.image?.url) return { mediaId, url: m.image.url as string };
  }
  throw new ShopifyError('Shopify is still processing the image. It was added to the product; reload the images in a minute.');
}

/** Upload image bytes (edited image or a file from the computer) to the product in Shopify. */
export async function uploadProductImage(productId: string, opts: { color?: string; filename: string; mimeType: string; data: Buffer; alt?: string }) {
  await assertShopifyWritable();
  if (!/^image\/(jpeg|png|webp|gif)$/.test(opts.mimeType)) throw bad(`Shopify accepts JPEG, PNG, WebP or GIF images (got ${opts.mimeType})`);
  if (!opts.data.length) throw bad('The image is empty');
  const p = await shopifyProductFor(productId, opts.color);
  const filename = opts.filename.replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'image.jpg';
  const st: any = await shopifyGraphql(STAGED, { input: [{ resource: 'IMAGE', filename, mimeType: opts.mimeType, httpMethod: 'POST', fileSize: String(opts.data.length) }] }, 'shopify-media');
  const se = st.stagedUploadsCreate?.userErrors ?? [];
  if (se.length) throw new ShopifyError('Shopify: ' + se.map((e: any) => e.message).join('; '));
  const target = st.stagedUploadsCreate?.stagedTargets?.[0];
  if (!target?.url) throw new ShopifyError('Shopify did not give an upload address');
  const form = new FormData();
  for (const prm of target.parameters ?? []) form.append(prm.name, prm.value);
  form.append('file', new Blob([new Uint8Array(opts.data)], { type: opts.mimeType }), filename);
  const up = await fetch(target.url, { method: 'POST', body: form, signal: AbortSignal.timeout(120_000) });
  if (!up.ok) throw new ShopifyError(`Upload to Shopify failed (${up.status}): ${(await up.text()).slice(0, 200)}`);
  const res = await attachAndWait(p.sourceId, target.resourceUrl, opts.alt ?? p.title);
  try { await reloadProductFromShopify(p.id); } catch { /* the image is in Shopify; the pool refreshes on next load */ }
  return { ...res, productId: p.id, productTitle: p.title };
}

/** Add an image from a web address (https) to the product in Shopify. */
export async function addProductImageFromUrl(productId: string, opts: { color?: string; url: string; alt?: string }) {
  await assertShopifyWritable();
  const url = String(opts.url ?? '').trim();
  if (!/^https:\/\/\S+$/i.test(url)) throw bad('Paste a full image address starting with https://');
  const p = await shopifyProductFor(productId, opts.color);
  const res = await attachAndWait(p.sourceId, url, opts.alt ?? p.title);
  try { await reloadProductFromShopify(p.id); } catch { /* ignore */ }
  return { ...res, productId: p.id, productTitle: p.title };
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

