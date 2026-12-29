import { eq, inArray } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import * as T from '../target/api.js';
import { detectOptions } from './builder.js';
import { reloadProductFromShopify } from './catalog.js';
import { familyProductIds, groupOf, memberColor } from './styleGroups.js';
import { storeTargetProduct } from './targetCatalog.js';
import { getActiveEnv } from '../lib/settings.js';
import { splitImagesByColor } from './imageSplit.js';
import { effectiveListing, sendEnabled, isUnlisted } from './listing.js';

/**
 * Image plan per color, chosen by hand in the hub (drag & drop of the Shopify images):
 *   products.overrides._image_plan = { "<color value>": [url, url, ...], "_all": [...] }
 * The first image of a color is its primary image, the rest are its alternate images.
 * "Send images" changes ONLY the images on Target: every other field Target already has is sent back unchanged.
 */
export type ImagePlan = Record<string, string[]>;
const ALL = '_all';
const IMG_RE = /^digital_assets\.images\.(primary_image_url|alternate_image_urls|parent_image_url)/;
const MAX_ALT = 10;

const imagesOf = (fields: { name: string; value: any }[] | null | undefined) => {
  const f = fields ?? [];
  const val = (n: string) => f.find((x) => x.name === n)?.value;
  const alts = f.filter((x) => x.name.startsWith('digital_assets.images.alternate_image_urls'))
    .sort((a, b) => Number(a.name.match(/\[(\d+)\]/)?.[1] ?? 0) - Number(b.name.match(/\[(\d+)\]/)?.[1] ?? 0))
    .map((x) => String(x.value)).filter(Boolean);
  const primary = val('digital_assets.images.primary_image_url') ?? val('digital_assets.images.parent_image_url');
  return [primary, ...alts].filter(Boolean).map(String);
};

async function load(productId: string) {
  // Style group: the lead product holds the image plan for every color of the family
  const g = await groupOf(productId);
  const leadId = g ? g.group.lead_product_id : productId;
  const p = await db.query.products.findFirst({ where: eq(schema.products.id, leadId) });
  if (!p) throw Object.assign(new Error('Product not found'), { statusCode: 404 });
  const members = g ? g.members : [p];
  const vs = await db.select().from(schema.variants).where(inArray(schema.variants.productId, members.map((m) => m.id)));
  const { colorOption } = detectOptions(p);
  const memberOf = new Map(members.map((m) => [m.id, m]));
  const colorOf = (v: typeof vs[number]) => (g ? memberColor(memberOf.get(v.productId) ?? p, v, g.group) : colorOption ? String((v.options as any)?.[colorOption] ?? '') : '') || ALL;
  // Shopify product images + images edited/added in the hub (kept in Shopify Files, not on the product)
  const hubImages = members.flatMap((m) => ((m.overrides as any)?._hub_images as string[]) ?? []);
  const memberImages = [...members.flatMap((m) => (m.images as string[]) ?? []), ...hubImages];
  // no saved order: Shopify photos split by color (each color's variant photo starts its block); style groups keep one product per color
  const auto = !g && colorOption ? splitImagesByColor((p.images as string[]) ?? [], vs.map((v) => ({ color: colorOf(v), imageUrl: v.imageUrl }))) : { byColor: {} as ImagePlan, ok: false };
  return { p, vs, colorOption: g ? 'Color' : colorOption, colorOf, members, memberImages, hubImages, auto, plan: ((p.overrides as any)?._image_plan ?? {}) as ImagePlan };
}

/** Everything the image editor needs: Shopify image pool, colors, what Target shows now, saved plan. */
export async function imageEditor(productId: string) {
  // always show the latest Shopify photos (new ones added in Shopify appear right away)
  let reloadError: string | null = null;
  for (const id of await familyProductIds(productId)) {
    try { await reloadProductFromShopify(id); } catch (e: any) { reloadError = e?.message ?? String(e); }
  }
  const { p, vs, colorOption, colorOf, plan, memberImages, hubImages, auto } = await load(productId);
  const pool = [...new Set([...memberImages, ...vs.map((v) => v.imageUrl).filter(Boolean) as string[]])];
  const groups = new Map<string, typeof vs>();
  for (const v of vs) { const c = colorOf(v); groups.set(c, [...(groups.get(c) ?? []), v]); }
  const colors: any[] = [];
  for (const [color, list] of groups) {
    // "Now on Target" shows a listed size; unlisted sizes (not live, Target won't take updates) get their own row
    const liveList = list.filter((v) => v.targetProductId && v.listingStatus !== 'UNLISTED');
    const unlistedList = list.filter((v) => v.targetProductId && v.listingStatus === 'UNLISTED');
    const linked = liveList[0];
    const t = linked ? await db.query.targetItems.findFirst({ where: eq(schema.targetItems.id, linked.targetProductId!) }) : null;
    const tu = unlistedList[0] ? await db.query.targetItems.findFirst({ where: eq(schema.targetItems.id, unlistedList[0].targetProductId!) }) : null;
    // suggestion: the variant image first, then pool images whose file name mentions the color
    const word = color.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const varImg = list.map((v) => v.imageUrl).find(Boolean);
    const suggested = auto.ok && auto.byColor[color]?.length ? auto.byColor[color]
      : [...new Set([varImg, ...pool.filter((u) => color !== ALL && word && u.toLowerCase().includes(word))].filter(Boolean) as string[])];
    colors.push({
      color, skus: list.map((v) => v.sku), linkedCount: list.filter((v) => v.targetProductId).length, willGet: list.filter((v) => v.targetProductId && (sendEnabled(v) || isUnlisted(v))).length, skippedSkus: list.filter((v) => v.targetProductId && !sendEnabled(v) && !isUnlisted(v)).map((v) => `${v.sku} (Send OFF)`),
      onTarget: imagesOf(t?.fields as any), onTargetFetchedAt: t?.fetchedAt ?? null, liveCount: liveList.length,
      unlistedCount: unlistedList.length, onTargetUnlisted: imagesOf(tu?.fields as any), unlistedSkus: unlistedList.map((v) => v.sku),
      plan: plan[color] ?? null, suggested: suggested.length ? suggested : pool.slice(0, 5),
    });
  }
  return { colorOption, pool, hubImages: [...new Set(hubImages)], colors, hasParent: !!p.targetParentId, reloadError };
}

export async function saveImagePlan(productId: string, plan: ImagePlan) {
  const { p } = await load(productId);
  const clean: ImagePlan = {};
  for (const [k, list] of Object.entries(plan ?? {})) {
    const urls = [...new Set((list ?? []).map(String).filter((u) => /^https?:\/\//.test(u)))].slice(0, MAX_ALT + 1);
    if (urls.length) clean[k] = urls;
  }
  await db.update(schema.products).set({ overrides: { ...((p.overrides as any) ?? {}), _image_plan: clean } }).where(eq(schema.products.id, p.id)); // p = the lead in a style group
  return { saved: Object.keys(clean).length };
}

/** Replace only the image fields, keep every other field exactly as Target has it. */
/** Highest alternate image slot target.com may still show from earlier sends (cleared when clearOld is on). */
export const CLEAR_ALT_TO = 14;
export function withImages(fields: { name: string; value: any }[], urls: string[], level: string, clearOld = false, clearValue = '') {
  const keep = fields.filter((f) => !IMG_RE.test(f.name));
  const alts = urls.slice(1, MAX_ALT + 1);
  const img = level === 'VAP'
    ? [{ name: 'digital_assets.images.parent_image_url', value: urls[0] }]
    : [{ name: 'digital_assets.images.primary_image_url', value: urls[0] },
       ...alts.map((u, i) => ({ name: `digital_assets.images.alternate_image_urls[${i + 1}]`, value: u })),
       // clear the old slots above the new photos, so target.com stops showing photos from earlier sends
       ...(clearOld ? Array.from({ length: Math.max(0, CLEAR_ALT_TO - alts.length) }, (_, k) => ({ name: `digital_assets.images.alternate_image_urls[${alts.length + k + 1}]`, value: clearValue })) : [])];
  return [...keep, ...img];
}

export type PushProgress = { total: number; done: number; sent: number; failed: number; current?: string };

/** Send only the images of the saved plan to Target (works on locked "keep Target content" products).
 * Sizes go out 4 at a time (the global Target rate limit still applies); onProgress reports each finished size. */
export async function pushImages(productId: string, opts: { colors?: string[]; skus?: string[]; clearOld?: boolean; clearValue?: string } = {}, onProgress?: (p: PushProgress) => void) {
  const { p, vs, colorOf, plan: saved, auto } = await load(productId);
  // nothing saved in the Images tab: send each color only its own Shopify photos (split by color)
  const plan: ImagePlan = Object.keys(saved).length ? saved : auto.ok ? auto.byColor : {};
  if (!Object.keys(plan).length) throw Object.assign(new Error('No images chosen yet. Arrange the images per color and save first.'), { statusCode: 400 });
  const results: any[] = [];
  const pick = (c: string) => plan[c] ?? plan[ALL];
  const todo: typeof vs = [];
  for (const v of vs) {
    if (!v.targetProductId) continue;
    // Send OFF on a listed size: never touched. Unlisted sizes DO get the images, and are unlisted again after review.
    if (!sendEnabled(v) && !isUnlisted(v)) { results.push({ sku: v.sku, color: colorOf(v), action: 'skipped', reason: 'Send is OFF for this SKU' }); continue; }
    const color = colorOf(v);
    if (opts.colors?.length && !opts.colors.includes(color)) continue;
    if (opts.skus?.length && !opts.skus.includes(String(v.sku))) continue;
    if (!pick(color)?.length) { results.push({ sku: v.sku, color, action: 'skipped', reason: 'no images chosen for this color' }); continue; }
    todo.push(v);
  }
  const first = !opts.colors?.length && !opts.skus?.length && p.targetParentId ? Object.entries(plan).find(([, l]) => l.length)?.[1] : undefined;
  const prog: PushProgress = { total: todo.length + (first ? 1 : 0), done: 0, sent: 0, failed: 0 };
  const tick = (r: any) => { results.push(r); prog.done++; if (/sent/.test(r.action)) prog.sent++; if (r.action === 'failed') prog.failed++; prog.current = r.sku; onProgress?.({ ...prog }); };
  onProgress?.({ ...prog });
  const one = async (v: typeof vs[number]) => {
    const color = colorOf(v); const urls = pick(color)!;
    try {
      const cur = await T.getProduct(v.targetProductId!); // fresh copy: never send stale fields back
      const fields = withImages(cur.fields ?? [], urls, cur.relationship_type ?? 'VC', !!opts.clearOld, String(opts.clearValue ?? ''));
      const body = { external_id: cur.external_id, relationship_type: cur.relationship_type, fields };
      if (isUnlisted(v, cur)) {
        const r = await T.updateKeepUnlisted(v.targetProductId!, body);
        await storeTargetProduct({ ...cur, ...r, id: r?.id ?? v.targetProductId, fields });
        return tick({ sku: v.sku, color, action: 'images sent (stays unlisted)', count: urls.length });
      }
      let r: any;
      try { r = await T.updateProduct(v.targetProductId!, body, { fresh: cur }); }
      catch (e: any) { if (!e?.blocked) throw e; return tick({ sku: v.sku, color, action: 'skipped', reason: e.message }); }
      await storeTargetProduct({ ...cur, ...r, id: r?.id ?? v.targetProductId, fields });
      tick({ sku: v.sku, color, action: 'images sent', count: urls.length });
    } catch (e: any) {
      tick({ sku: v.sku, color, action: 'failed', reason: e?.message ?? String(e) });
    }
  };
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, todo.length) }, async () => { while (next < todo.length) await one(todo[next++]); }));
  // parent: first color's first image (only when sending everything)
  if (first && p.targetParentId) {
    try {
      const cur = await T.getProduct(p.targetParentId);
      const fields = withImages(cur.fields ?? [], first, 'VAP');
      const r = await T.updateProduct(p.targetParentId, { external_id: cur.external_id, relationship_type: 'VAP', fields }, { fresh: cur });
      await storeTargetProduct({ ...cur, ...r, id: r?.id ?? p.targetParentId, fields });
      tick({ sku: cur.external_id, color: 'parent', action: 'images sent', count: 1 });
    } catch (e: any) {
      tick({ sku: 'parent', color: 'parent', action: 'failed', reason: e?.message ?? String(e) });
    }
  }
  const failed = results.filter((r) => r.action === 'failed');
  return { ok: !failed.length, sent: results.filter((r) => /sent/.test(r.action)).length, failed: failed.length, results };
}

/**
 * "Get images from Target": read each size (and the parent) fresh from Target, so "Now on Target" shows what
 * Target has right now. Read-only: nothing is sent to Target.
 */
export async function refreshFromTarget(productId: string, opts: { colors?: string[] } = {}) {
  const { p, vs, colorOf } = await load(productId);
  const env = await getActiveEnv();
  const ids: string[] = vs.filter((v) => v.targetProductId && (!opts.colors?.length || opts.colors.includes(colorOf(v)))).map((v) => v.targetProductId!);
  if (p.targetParentId && !opts.colors?.length) ids.push(p.targetParentId);
  let refreshed = 0; const failed: string[] = [];
  let next = 0;
  const work = async () => {
    while (next < ids.length) {
      const id = ids[next++];
      try { await storeTargetProduct(await T.getProduct(id), env); refreshed++; }
      catch (e: any) { failed.push(`${id}: ${e?.message ?? e}`); }
    }
  };
  await Promise.all([work(), work(), work(), work()]);
  return { refreshed, failed };
}

const urlKey = (u: string) => String(u).split('?')[0];

/**
 * Find products whose Target photos are mixed between colors (e.g. Isa Black showing the tan photos):
 * products with 2+ colors and NO order saved in the Images tab, compared against what the hub last read from Target.
 * Read-only: nothing is sent.
 */
export async function auditImageColors() {
  const products = await db.select().from(schema.products);
  const out: any[] = [];
  for (const p0 of products) {
    if (Object.keys(((p0.overrides as any)?._image_plan ?? {})).length) continue; // you arranged this one by hand
    if (await groupOf(p0.id)) continue; // style group: one Shopify product per color, photos are already per color
    const { colorOption } = detectOptions(p0);
    if (!colorOption) continue;
    const { p, vs, colorOf, auto } = await load(p0.id);
    const colors = [...new Set(vs.map(colorOf))];
    if (colors.length < 2 || !vs.some((v) => v.targetProductId)) continue;
    if (!auto.ok) { out.push({ productId: p.id, title: p.title, colors, status: 'cannot split', reason: auto.reason }); continue; }
    const ownOf = new Map(Object.entries(auto.byColor).map(([c, l]) => [c, new Set(l.map(urlKey))]));
    const wrong: { color: string; sku: string; otherPhotos: number }[] = [];
    let compared = 0;
    for (const c of colors) {
      const v = vs.find((x) => colorOf(x) === c && x.targetProductId);
      if (!v) continue;
      const t = await db.query.targetItems.findFirst({ where: eq(schema.targetItems.id, v.targetProductId!) });
      const onT = imagesOf(t?.fields as any).map(urlKey);
      if (!onT.length) continue;
      const known = new Set([...ownOf.values()].flatMap((x) => [...x]));
      if (!onT.some((u) => known.has(u))) continue; // Target's links can't be matched to the Shopify photos
      compared++;
      const own = ownOf.get(c)!;
      const others = onT.filter((u) => !own.has(u) && [...ownOf.entries()].some(([oc, s]) => oc !== c && s.has(u)));
      if (others.length) wrong.push({ color: c, sku: v.sku ?? '', otherPhotos: others.length });
    }
    if (wrong.length) out.push({ productId: p.id, title: p.title, colors, status: 'mixed', wrong, sizes: vs.filter((v) => v.targetProductId).length });
    else if (!compared) out.push({ productId: p.id, title: p.title, colors, status: 'unknown', reason: 'could not compare: Target photos not read yet, or their links do not match Shopify (open the product\'s Images tab to look)' });
  }
  const order: Record<string, number> = { mixed: 0, unknown: 1, 'cannot split': 2 };
  return { products: out.sort((a, b) => order[a.status] - order[b.status] || String(a.title).localeCompare(String(b.title))) };
}

/** Send each color only its own photos for the chosen products (only image fields change; unlisted sizes stay unlisted). */
export async function fixImageColors(productIds: string[], onProgress?: (p: { done: number; total: number; last?: string }) => void) {
  const per = await Promise.all(productIds.map(async (id) => (await load(id)).vs.filter((v) => v.targetProductId).length));
  const total = per.reduce((a, b) => a + b, 0);
  let base = 0; const results: any[] = [];
  onProgress?.({ done: 0, total });
  for (const [i, id] of productIds.entries()) {
    try {
      const r = await pushImages(id, {}, (pr) => onProgress?.({ done: Math.min(total, base + pr.done), total, last: pr.current }));
      results.push({ productId: id, sent: r.sent, failed: r.failed, problems: r.results.filter((x: any) => x.action === 'failed').map((x: any) => `${x.sku}: ${x.reason}`) });
      const skus = r.results.filter((x: any) => /sent/.test(x.action)).map((x: any) => x.sku).filter(Boolean);
      if (skus.length) { const ids = (await db.select({ id: schema.variants.id }).from(schema.variants).where(inArray(schema.variants.sku, skus))).map((v) => v.id); (await import('./targetSync.js')).syncAfterSend(ids); }
    } catch (e: any) { results.push({ productId: id, sent: 0, failed: 1, problems: [e?.message ?? String(e)] }); }
    base += per[i];
    onProgress?.({ done: base, total });
  }
  return { products: results.length, sent: results.reduce((a, r) => a + r.sent, 0), failed: results.reduce((a, r) => a + r.failed, 0), results };
}
