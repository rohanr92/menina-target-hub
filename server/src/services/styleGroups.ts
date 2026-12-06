// Style groups: several Shopify products that are the same style in different colors
// (e.g. "Clara Mary Jane - Black" + "Clara Mary Jane - Cognac") sent to Target as ONE family:
// one parent (VAP, theme "size and color") and every size of every color as a child (VC).
// The lead product holds the parent on Target and the shared content (description, bullets, your edits).
import { eq, inArray, isNull, sql } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import type { Product, Variant } from '../db/schema.js';
import { descriptionWithoutList, normalize } from './text.js';
import * as T from '../target/api.js';

export interface StyleGroup {
  id: number; name: string; parent_sku: string; lead_product_id: string;
  colors: Record<string, string>; description: string | null; bullets: string[];
}

const bad = (m: string, code = 400) => Object.assign(new Error(m), { statusCode: code });
const SIZE_RE = /size|talla|tamaño|eu|us size/i;
const COLOR_RE = /colou?r|farbe/i;
const COLOR_WORDS = ['black', 'white', 'brown', 'tan', 'cognac', 'camel', 'beige', 'nude', 'ivory', 'cream', 'red', 'burgundy', 'wine', 'pink', 'blush',
  'fuchsia', 'purple', 'lilac', 'blue', 'navy', 'denim', 'green', 'olive', 'khaki', 'yellow', 'mustard', 'orange', 'gold', 'silver', 'bronze', 'grey',
  'gray', 'taupe', 'sand', 'stone', 'natural', 'multi', 'multicolor', 'leopard', 'snake', 'metallic', 'patent', 'suede', 'nappa', 'chocolate', 'coffee',
  'mocha', 'rose', 'coral', 'mint', 'teal', 'turquoise', 'champagne', 'pewter', 'platinum', 'off white', 'light blue', 'dark brown'];

const optsOf = (p: Product) => {
  const names = (p.optionNames as string[]) ?? [];
  return { sizeOption: p.sizeOption || names.find((n) => SIZE_RE.test(n)) || null, colorOption: p.colorOption || names.find((n) => COLOR_RE.test(n)) || null };
};

export async function getGroup(id: number): Promise<StyleGroup | null> {
  const r = (await db.execute(sql`SELECT * FROM style_groups WHERE id = ${id}`)).rows[0] as any;
  return r ? { ...r, colors: r.colors ?? {}, bullets: r.bullets ?? [] } : null;
}

/** The group a product belongs to, with its member products (lead first). */
export async function groupOf(productId: string): Promise<{ group: StyleGroup; members: Product[] } | null> {
  const p = await db.query.products.findFirst({ where: eq(schema.products.id, productId) });
  if (!p?.styleGroupId) return null;
  const group = await getGroup(p.styleGroupId);
  if (!group) return null;
  const members = await db.select().from(schema.products).where(eq(schema.products.styleGroupId, group.id));
  members.sort((a, b) => (a.id === group.lead_product_id ? -1 : b.id === group.lead_product_id ? 1 : a.title.localeCompare(b.title)));
  if (!members.length || members[0].id !== group.lead_product_id) return null;
  return { group, members };
}

/** Ids of the products that are sent together with this one (just itself when not grouped). */
export async function familyProductIds(productId: string): Promise<string[]> {
  const g = await groupOf(productId);
  return g ? g.members.map((m) => m.id) : [productId];
}
export async function leadOf(productId: string): Promise<string> {
  const g = await groupOf(productId);
  return g ? g.group.lead_product_id : productId;
}

/** Color of one variant inside a group: the color you gave its product in the group, else its own Color option. */
export function memberColor(member: Product, v: Variant, group: StyleGroup | null): string {
  const label = String(group?.colors?.[member.id] ?? '').trim();
  if (label) return label;
  const { colorOption } = optsOf(member);
  return colorOption ? String((v.options as any)?.[colorOption] ?? '').trim() : '';
}
export function memberSize(member: Product, v: Variant): string {
  const { sizeOption } = optsOf(member);
  return sizeOption ? String((v.options as any)?.[sizeOption] ?? '') : '';
}

// ---------------- suggestions & automatic content ----------------
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Color words of a product: its Color option values + known color words in its title. */
function colorWordsOf(p: Product, vs: Variant[]): string[] {
  const { colorOption } = optsOf(p);
  const fromOpt = colorOption ? vs.map((v) => String((v.options as any)?.[colorOption] ?? '').trim()).filter(Boolean) : [];
  const t = ` ${p.title.toLowerCase()} `;
  const fromTitle = COLOR_WORDS.filter((w) => t.includes(` ${w} `) || t.includes(`-${w}`) || t.includes(`/${w}`));
  return [...new Set([...fromOpt, ...fromTitle].map((x) => x.toLowerCase()))].sort((a, b) => b.length - a.length);
}

/** "Clara Mary Jane - Black" → "Clara Mary Jane" (removes the color words and the separators around them). */
export function styleName(title: string, colors: string[]): string {
  let t = ` ${title} `;
  for (const c of colors) if (c) t = t.replace(new RegExp(`[\\s\\-–—/|,(]*\\b${esc(c)}\\b[\\s)]*`, 'gi'), ' ');
  return t.replace(/\s+[-–—/|,]\s*$/g, '').replace(/^\s*[-–—/|,]\s+/g, '').replace(/\s{2,}/g, ' ').trim() || title;
}

/** Color label of a product = its single Color option value, else the title words that are not in the style name. */
function colorLabelOf(p: Product, vs: Variant[], name: string): string {
  const { colorOption } = optsOf(p);
  const vals = colorOption ? [...new Set(vs.map((v) => String((v.options as any)?.[colorOption] ?? '').trim()).filter(Boolean))] : [];
  if (vals.length === 1) return vals[0];
  const trim = (x: string) => x.replace(/^[\s\-–—/|,]+|[\s\-–—/|,]+$/g, '').replace(/\s{2,}/g, ' ').trim();
  let extra = trim(p.title.replace(new RegExp(esc(name), 'i'), ''));
  // the title does not contain the whole style name ("Adriana Brown Suede" vs "Adriana Chelsea Boot"):
  // drop the style-name words instead, so the color is "Brown Suede", not "Adriana Brown Suede"
  if (extra && extra.toLowerCase() === p.title.trim().toLowerCase()) {
    const words = new Set(name.toLowerCase().split(/\s+/).filter((w) => w.length > 2));
    const left = trim(p.title.split(/\s+/).filter((w) => !words.has(w.toLowerCase())).join(' '));
    if (left) extra = left;
  }
  return extra || vals.join(' / ');
}

function commonPrefix(list: string[]) {
  if (!list.length) return '';
  let pre = list[0];
  for (const s of list) { while (pre && !s.startsWith(pre)) pre = pre.slice(0, -1); }
  return pre;
}
/** Parent SKU: the start all the SKUs share (e.g. AMDOST-COG-W36 + AMDOST-BLK-W37 → AMDOST), else VAP-<style>. */
export function suggestParentSku(skus: string[], name: string) {
  const pre = commonPrefix(skus.filter(Boolean)).replace(/[-_\s]+[^-_\s]*$/, '').replace(/[-_\s]+$/, '');
  const base = pre.length >= 3 ? pre : `VAP-${name.toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30)}`;
  return skus.includes(base) ? `${base}-P` : base;
}

/**
 * Who else already uses this parent SKU: another style group, another product's parent, any size SKU,
 * or (checkTarget) another item already on Target. Returns a sentence, or null when the SKU is free.
 */
export async function parentSkuUsedBy(sku: string, o: { groupId?: number | null; familyIds?: string[]; targetParentId?: string | null; checkTarget?: boolean } = {}): Promise<string | null> {
  const k = sku.trim().toLowerCase();
  if (!k) return 'Parent SKU is empty';
  // when our parent is already live on Target with this SKU, it keeps it: only another live item can clash;
  // a newer style that copied the SKU is the one blocked
  const live = !!o.targetParentId;
  const gs = (await db.execute(sql`SELECT g.id, g.name, p.target_parent_id FROM style_groups g LEFT JOIN products p ON p.id = g.lead_product_id
    WHERE lower(g.parent_sku) = ${k} AND g.id <> ${o.groupId ?? 0}`)).rows as any[];
  const g = gs.find((x) => !live || (x.target_parent_id && x.target_parent_id !== o.targetParentId));
  if (g) return `Parent SKU ${sku} is already used by style group "${g.name}"`;
  const fam = o.familyIds ?? [];
  const prods = await db.select({ id: schema.products.id, title: schema.products.title, tp: schema.products.targetParentId }).from(schema.products).where(sql`lower(${schema.products.parentExternalId}) = ${k}`);
  const other = prods.find((x) => !fam.includes(x.id) && (!live || (x.tp && x.tp !== o.targetParentId)));
  if (other) return `Parent SKU ${sku} is already the parent of "${other.title}"`;
  const v = (await db.execute(sql`SELECT v.sku, p.title FROM variants v JOIN products p ON p.id = v.product_id WHERE lower(v.sku) = ${k} LIMIT 1`)).rows[0] as any;
  if (v) return `Parent SKU ${sku} is the same as a size SKU (${v.sku} of "${v.title}")`;
  if (o.checkTarget) {
    try {
      const onT = (await T.getCatalog({ external_id: sku })).filter((c: any) => String(c.external_id ?? '').toLowerCase() === k);
      const taken = onT.find((c: any) => !o.targetParentId || c.id !== o.targetParentId);
      if (taken) return `Parent SKU ${sku} already exists on Target as another item${taken.tcin ? ` (TCIN ${taken.tcin})` : ''}`;
    } catch (e: any) { console.warn('[style groups] Target parent SKU check failed:', e?.message ?? e); }
  }
  return null;
}

/** A free parent SKU: base, else base-2, base-3 … (also avoiding SKUs in `taken`). */
export async function uniqueParentSku(base: string, o: { groupId?: number | null; familyIds?: string[]; taken?: Set<string> } = {}) {
  const clean = base.trim() || 'VAP-STYLE';
  for (let i = 1; i < 100; i++) {
    const cand = i === 1 ? clean : `${clean}-${i}`;
    if (o.taken?.has(cand.toLowerCase())) continue;
    if (!(await parentSkuUsedBy(cand, o))) { o.taken?.add(cand.toLowerCase()); return cand; }
  }
  return `${clean}-${Date.now().toString(36).toUpperCase()}`;
}

const sentences = (text: string) => text.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
const hasColor = (s: string, colors: string[]) => colors.some((c) => c && new RegExp(`\\b${esc(c)}\\b`, 'i').test(s));

/**
 * One description for the whole family: the sentences every color shares (in the lead's order), without
 * color-only sentences. When the colors share nothing, the lead's description without its color sentences.
 */
export function familyDescription(descs: string[], colors: string[]): string {
  const lists = descs.map((d) => sentences(d)).filter((l) => l.length);
  if (!lists.length) return '';
  const norm = lists.map((l) => new Set(l.map(normalize)));
  const lead = lists[0];
  let keep = lead.filter((s) => norm.every((n) => n.has(normalize(s))) && !hasColor(s, colors));
  if (!keep.length) keep = lead.filter((s) => norm.filter((n) => n.has(normalize(s))).length >= Math.ceil(lists.length / 2) && !hasColor(s, colors));
  if (!keep.length) keep = lead.filter((s) => !hasColor(s, colors));
  return keep.join(' ');
}
/** Bullets every color shares (lead order), without color-specific ones; else the lead's bullets without color words. */
export function familyBullets(bulletLists: string[][], colors: string[]): string[] {
  const lists = bulletLists.filter((l) => l?.length);
  if (!lists.length) return [];
  const norm = lists.map((l) => new Set(l.map(normalize)));
  let keep = lists[0].filter((b) => norm.every((n) => n.has(normalize(b))) && !hasColor(b, colors));
  if (!keep.length) keep = lists[0].filter((b) => !hasColor(b, colors));
  return keep.slice(0, 10);
}

/** Draft a group from products: name, lead, parent SKU, colors, description, bullets. */
export async function draftGroup(productIds: string[], leadId?: string, opts: { taken?: Set<string> } = {}) {
  const ps = await db.select().from(schema.products).where(inArray(schema.products.id, productIds));
  if (ps.length < 2) throw bad('Pick at least 2 products');
  const vs = await db.select().from(schema.variants).where(inArray(schema.variants.productId, ps.map((p) => p.id)));
  const vOf = (id: string) => vs.filter((v) => v.productId === id);
  // lead: the one already on Target, else the one with an item type and most sizes
  const ranked = [...ps].sort((a, b) => (Number(!!b.targetParentId) - Number(!!a.targetParentId)) || (Number(!!b.itemTypeId) - Number(!!a.itemTypeId)) || (vOf(b.id).length - vOf(a.id).length));
  const lead = ps.find((p) => p.id === leadId) ?? ranked[0];
  const ordered = [lead, ...ps.filter((p) => p.id !== lead.id)];
  const allColors = [...new Set(ordered.flatMap((p) => colorWordsOf(p, vOf(p.id))))];
  const name = styleName(lead.title, allColors);
  const colors = Object.fromEntries(ordered.map((p) => [p.id, colorLabelOf(p, vOf(p.id), name)]));
  const labelWords = [...new Set([...allColors, ...Object.values(colors).map((c) => c.toLowerCase())])].filter(Boolean);
  const fam = ps.map((p) => p.id);
  const parentSku = lead.parentExternalId && !(await parentSkuUsedBy(lead.parentExternalId, { familyIds: fam, groupId: lead.styleGroupId }))
    ? lead.parentExternalId
    : await uniqueParentSku(suggestParentSku(vs.map((v) => v.sku ?? ''), name), { familyIds: fam, groupId: lead.styleGroupId, taken: opts.taken });
  return {
    name, leadProductId: lead.id, parentSku, colors,
    description: familyDescription(ordered.map((p) => descriptionWithoutList(p.descriptionHtml)), labelWords),
    bullets: familyBullets(ordered.map((p) => (p.bullets as string[]) ?? []), labelWords),
    members: ordered.map((p) => ({ id: p.id, title: p.title, image: (p.images as string[])[0] ?? null, color: colors[p.id], skus: vOf(p.id).length, itemTypeId: p.itemTypeId, onTarget: vOf(p.id).some((v) => v.targetProductId) || !!p.targetParentId })),
  };
}

/** Products that look like the same style in different colors (same vendor + same title without the color). */
export async function suggestGroups() {
  const ps = await db.select().from(schema.products).where(isNull(schema.products.styleGroupId));
  const vs = ps.length ? await db.select().from(schema.variants).where(inArray(schema.variants.productId, ps.map((p) => p.id))) : [];
  const vBy = new Map<string, Variant[]>();
  for (const v of vs) vBy.set(v.productId, [...(vBy.get(v.productId) ?? []), v]);
  const buckets = new Map<string, Product[]>();
  for (const p of ps) {
    const key = `${normalize(p.vendor ?? '')}|${normalize(styleName(p.title, colorWordsOf(p, vBy.get(p.id) ?? [])))}`;
    if (key.endsWith('|')) continue;
    buckets.set(key, [...(buckets.get(key) ?? []), p]);
  }
  const out: any[] = [];
  const taken = new Set<string>(); // two suggestions never get the same parent SKU
  for (const list of buckets.values()) {
    if (list.length < 2) continue;
    // members already on Target as their own family cannot be moved under another parent
    const onTarget = list.filter((p) => p.targetParentId || (vBy.get(p.id) ?? []).some((v) => v.targetProductId));
    if (onTarget.length > 1) continue;
    const d = await draftGroup(list.map((p) => p.id), undefined, { taken });
    out.push({ name: d.name, parentSku: d.parentSku, leadProductId: d.leadProductId, members: d.members });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// ---------------- create / update / ungroup ----------------
async function checkMembers(productIds: string[], leadId: string, groupId?: number) {
  const ps = await db.select().from(schema.products).where(inArray(schema.products.id, productIds));
  if (ps.length !== productIds.length) throw bad('Some products were not found');
  if (ps.length < 2) throw bad('A style group needs at least 2 products');
  if (!productIds.includes(leadId)) throw bad('The lead product must be one of the members');
  for (const p of ps) if (p.styleGroupId && p.styleGroupId !== groupId) throw bad(`“${p.title}” is already in another style group`);
  const lead = ps.find((p) => p.id === leadId)!;
  const vs = await db.select().from(schema.variants).where(inArray(schema.variants.productId, productIds));
  // only the lead may already be on Target (its family then gets the new colors); others must be new
  for (const p of ps) {
    if (p.id === leadId) continue;
    const live = p.targetParentId || vs.some((v) => v.productId === p.id && v.targetProductId);
    if (live && !(groupId && (await alreadyInFamily(p.id, lead)))) throw bad(`“${p.title}” is already on Target as its own item/family. Only the lead product may already be on Target; moving live items into another family is not supported.`);
  }
  // one item type for the family
  const types = [...new Set(ps.map((p) => p.itemTypeId).filter(Boolean))];
  if (types.length > 1) throw bad('The products have different Target item types. Give them the same item type first (Products › Item type).');
  return { ps, lead, itemTypeId: lead.itemTypeId ?? types[0] ?? null, vs };
}
/** A member whose sizes were created under the lead's parent (by an earlier send of this group). */
async function alreadyInFamily(productId: string, lead: Product) {
  if (!lead.targetParentId) return false;
  const p = await db.query.products.findFirst({ where: eq(schema.products.id, productId) });
  return !p?.targetParentId; // its sizes are children of the lead's parent, it has no parent of its own
}

export async function saveGroup(body: any, id?: number) {
  const productIds: string[] = [...new Set<string>((body.productIds ?? []).map(String))];
  const leadId = String(body.leadProductId ?? productIds[0] ?? '');
  const { ps, lead, itemTypeId, vs } = await checkMembers(productIds, leadId, id);
  const name = String(body.name ?? '').trim();
  if (!name) throw bad('Name the style (the parent title, without the color)');
  let parentSku = String(body.parentSku ?? '').trim();
  const live = !!(lead.targetParentId && lead.parentExternalId);
  if (live) parentSku = lead.parentExternalId!; // the live parent keeps its SKU
  if (!parentSku) parentSku = await uniqueParentSku(suggestParentSku(vs.map((v) => v.sku ?? ''), name), { groupId: id, familyIds: productIds }); // left empty: make one
  const clash = await parentSkuUsedBy(parentSku, { groupId: id, familyIds: productIds, targetParentId: lead.targetParentId, checkTarget: !live });
  if (clash) throw bad(`${clash}. Every style needs its own parent SKU: change it, or clear the box to make one automatically.`);
  const colors: Record<string, string> = Object.fromEntries(productIds.map((pid) => [pid, String(body.colors?.[pid] ?? '').trim()]));
  // every color must be different, or Target sees two sizes with the same size + color
  const seen = new Map<string, string>();
  for (const p of ps) {
    const pv = vs.filter((v) => v.productId === p.id);
    for (const v of pv) {
      const key = `${memberColor(p, v, { colors } as any).toLowerCase()}|${memberSize(p, v)}`;
      if (seen.has(key) && seen.get(key) !== p.id) throw bad(`Two products have the same color and size (${key.replace('|', ' / ')}). Give each product its own color.`);
      seen.set(key, p.id);
    }
  }
  const bullets = JSON.stringify(Array.isArray(body.bullets) ? body.bullets.map(String).filter(Boolean).slice(0, 10) : []);
  const description = body.description ? String(body.description) : null;
  let gid = id;
  if (id) {
    await db.execute(sql`UPDATE style_groups SET name = ${name}, parent_sku = ${parentSku}, lead_product_id = ${leadId}, colors = ${JSON.stringify(colors)}::jsonb,
      description = ${description}, bullets = ${bullets}::jsonb, updated_at = now() WHERE id = ${id}`);
    // products taken out of the group
    const before = await db.select({ id: schema.products.id }).from(schema.products).where(eq(schema.products.styleGroupId, id));
    for (const b of before) if (!productIds.includes(b.id)) await removeMember(id, b.id);
  } else {
    const r = (await db.execute(sql`INSERT INTO style_groups (name, parent_sku, lead_product_id, colors, description, bullets)
      VALUES (${name}, ${parentSku}, ${leadId}, ${JSON.stringify(colors)}::jsonb, ${description}, ${bullets}::jsonb) RETURNING id`)).rows[0] as any;
    gid = r.id;
  }
  await db.update(schema.products).set({ styleGroupId: gid!, ...(itemTypeId ? { itemTypeId } : {}), updatedAt: new Date() }).where(inArray(schema.products.id, productIds));
  // the lead's parent SKU is the group's
  await db.update(schema.products).set({ parentExternalId: parentSku, theme: 'size and color' }).where(eq(schema.products.id, leadId));
  return { id: gid, members: productIds.length };
}

async function removeMember(groupId: number, productId: string) {
  const g = await getGroup(groupId);
  const p = await db.query.products.findFirst({ where: eq(schema.products.id, productId) });
  if (!g || !p) return;
  const lead = await db.query.products.findFirst({ where: eq(schema.products.id, g.lead_product_id) });
  const vs = await db.select().from(schema.variants).where(eq(schema.variants.productId, productId));
  if (lead?.targetParentId && vs.some((v) => v.targetProductId)) throw bad(`“${p.title}” was already sent to Target inside this family and cannot be taken out.`);
  await db.update(schema.products).set({ styleGroupId: null, theme: null, parentExternalId: p.id === g.lead_product_id ? p.parentExternalId : null }).where(eq(schema.products.id, productId));
}

export async function deleteGroup(id: number) {
  const g = await getGroup(id);
  if (!g) throw bad('Style group not found', 404);
  const members = await db.select().from(schema.products).where(eq(schema.products.styleGroupId, id));
  const lead = members.find((m) => m.id === g.lead_product_id);
  const vs = members.length ? await db.select().from(schema.variants).where(inArray(schema.variants.productId, members.map((m) => m.id))) : [];
  if (lead?.targetParentId && vs.some((v) => v.productId !== lead.id && v.targetProductId)) throw bad('This family is already on Target with several colors, so it cannot be split. Edit it instead.');
  await db.update(schema.products).set({ styleGroupId: null }).where(eq(schema.products.styleGroupId, id));
  if (lead && !lead.targetParentId) await db.update(schema.products).set({ theme: null, parentExternalId: null }).where(eq(schema.products.id, lead.id));
  await db.execute(sql`DELETE FROM style_groups WHERE id = ${id}`);
  return { deleted: true };
}

export async function listGroups() {
  const groups = (await db.execute(sql`SELECT * FROM style_groups ORDER BY name`)).rows as any[];
  if (!groups.length) return [];
  const members = await db.select().from(schema.products).where(inArray(schema.products.styleGroupId, groups.map((g) => g.id)));
  const vs = members.length ? await db.select().from(schema.variants).where(inArray(schema.variants.productId, members.map((m) => m.id))) : [];
  const parents = await db.select({ id: schema.products.id, title: schema.products.title, pe: schema.products.parentExternalId, sg: schema.products.styleGroupId, tp: schema.products.targetParentId }).from(schema.products).where(sql`${schema.products.parentExternalId} IS NOT NULL`);
  const liveOf = (g: any) => parents.find((x) => x.id === g.lead_product_id)?.tp ?? null;
  const clashOf = (g: any) => {
    const k = String(g.parent_sku ?? '').toLowerCase();
    const mine = liveOf(g); // a style already live with this parent keeps it; only the copy is flagged
    const og = groups.find((x) => x.id !== g.id && String(x.parent_sku ?? '').toLowerCase() === k && (!mine || (liveOf(x) && liveOf(x) !== mine)));
    if (og) return `Same parent SKU as style "${og.name}"`;
    const op = parents.find((x) => x.sg !== g.id && String(x.pe).toLowerCase() === k && (!mine || (x.tp && x.tp !== mine)));
    return op ? `Same parent SKU as "${op.title}"` : null;
  };
  return groups.map((g) => {
    const ms = members.filter((m) => m.styleGroupId === g.id).sort((a, b) => (a.id === g.lead_product_id ? -1 : b.id === g.lead_product_id ? 1 : a.title.localeCompare(b.title)));
    const lead = ms.find((m) => m.id === g.lead_product_id);
    const gv = vs.filter((v) => ms.some((m) => m.id === v.productId));
    return {
      id: g.id, name: g.name, parentSku: g.parent_sku, parentSkuClash: clashOf(g), leadProductId: g.lead_product_id, colors: g.colors ?? {}, description: g.description, bullets: g.bullets ?? [],
      parentTcin: lead?.targetParentTcin ?? null, parentOnTarget: !!lead?.targetParentId, lastPushError: lead?.lastPushError ?? null, lastPushedAt: lead?.lastPushedAt ?? null,
      sizes: gv.length, sizesOnTarget: gv.filter((v) => v.targetProductId).length,
      members: ms.map((m) => ({ id: m.id, title: m.title, image: (m.images as string[])[0] ?? null, color: (g.colors ?? {})[m.id] ?? '', itemTypeId: m.itemTypeId,
        skus: gv.filter((v) => v.productId === m.id).length, onTarget: gv.filter((v) => v.productId === m.id && v.targetProductId).length })),
    };
  });
}
