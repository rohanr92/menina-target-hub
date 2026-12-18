// Target price per SKU, set in the hub without touching Shopify:
//   Price from: Shopify price (default) · Custom price · % lower than Shopify · % higher than Shopify
//   Discount:   a sale price on Target (fixed $ or % off the Target price), list price stays
// Plus a price sheet (Excel): download every SKU's prices, change them, upload by SKU / TCIN / UPC.
import ExcelJS from 'exceljs';
import { eq, inArray, isNotNull } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import type { Variant } from '../db/schema.js';
import { getSync } from '../lib/settings.js';
import { computePrice, priceIssues } from './builder.js';
import { normBarcode } from './targetCatalog.js';
import { enqueue } from './sync.js';
import * as T from '../target/api.js';

export type PriceFrom = 'shopify' | 'custom' | 'down' | 'up';
export type Discount = { type: 'percent' | 'fixed' | 'nosale'; value: number } | null;
const bad = (m: string) => Object.assign(new Error(m), { statusCode: 400 });
const num = (x: any) => (x === null || x === undefined || x === '' ? null : Number(String(x).replace(/[$,%\s]/g, '')));
const r2 = (n: number) => Math.round(n * 100) / 100;

/** What the hub does with this SKU's price, and what it sends to Target. */
export async function pricingOf(v: Variant) {
  const ov = (v.overrides as any) ?? {};
  const pr = ov._price_rule as { mode: 'percent' | 'fixed'; value: number } | undefined;
  const from: PriceFrom = pr?.mode === 'fixed' ? 'custom' : pr?.mode === 'percent' ? (Number(pr.value) < 0 ? 'down' : 'up') : 'shopify';
  const value = pr ? (pr.mode === 'percent' ? Math.abs(Number(pr.value)) : Number(pr.value)) : null;
  const target = await computePrice(v).catch(() => null);
  return {
    from, value,
    manual: ov.list_price ? { list_price: Number(ov.list_price), offer_price: ov.offer_price ? Number(ov.offer_price) : null } : null,
    discount: (ov._discount ?? null) as Discount,
    promo: ov._promo && new Date(ov._promo.end) > new Date() ? ov._promo : null,
    target, // { list_price, offer_price?, map_price? } that the hub sends
    issues: priceIssues(target),
    lastSent: v.lastPriceSent ?? null, lastSentAt: v.lastPriceSentAt ?? null,
    onTarget: (ov._target_price ?? null) as { list_price: number | null; offer_price: number | null; map_price: number | null; at: string } | null, // read from Target
    unlisted: v.listingStatus === 'UNLISTED',
  };
}

/** Change price source and/or discount for SKUs; queues a price update to Target when price sync is on. */
export async function setPricing(ids: string[], b: { from?: PriceFrom; value?: any; discount?: Discount | 'none'; includeUnlisted?: boolean }) {
  if (!ids.length) throw bad('Select at least one SKU');
  const from = b.from;
  if (from && !['shopify', 'custom', 'down', 'up'].includes(from)) throw bad('Price from must be shopify, custom, down or up');
  const value = num(b.value);
  if (from === 'custom' && !(value! > 0)) throw bad('Custom price must be more than 0');
  if ((from === 'down' && !(value! > 0 && value! < 90)) || (from === 'up' && !(value! > 0 && value! < 500))) throw bad(from === 'down' ? '% lower must be between 1 and 89' : '% higher must be between 1 and 499');
  let disc: Discount | undefined;
  if (b.discount === 'none' || b.discount === null) disc = null;
  else if (b.discount && b.discount.type === 'nosale') disc = { type: 'nosale', value: 0 };
  else if (b.discount) {
    const dv = num(b.discount.value);
    if (b.discount.type === 'percent' && !(dv! > 0 && dv! < 90)) throw bad('Discount % must be between 1 and 89');
    if (b.discount.type === 'fixed' && !(dv! > 0)) throw bad('Discount price must be more than 0');
    disc = { type: b.discount.type === 'percent' ? 'percent' : 'fixed', value: dv! };
  }
  const vs = await db.select().from(schema.variants).where(inArray(schema.variants.id, ids));
  for (const v of vs) {
    const ov: any = { ...((v.overrides as any) ?? {}) };
    if (from) {
      if (from === 'shopify') delete ov._price_rule;
      else ov._price_rule = from === 'custom' ? { mode: 'fixed', value } : { mode: 'percent', value: from === 'down' ? -value! : value };
      delete ov.list_price; delete ov.offer_price; delete ov.map_price; // an old hand-set price would win over the new choice
    }
    if (disc !== undefined) { if (disc) ov._discount = disc; else delete ov._discount; }
    await db.update(schema.variants).set({ overrides: ov }).where(eq(schema.variants.id, v.id));
  }
  const sync = await getSync();
  let queued = 0;
  // unlisted sizes: the price is sent too when asked (default), they stay unlisted (stock stays 0)
  const withUnlisted = b.includeUnlisted !== false;
  let unlistedSent = 0;
  if (sync.priceEnabled) for (const v of vs) {
    if (!v.targetProductId) continue;
    const unl = v.listingStatus === 'UNLISTED';
    if (unl && !withUnlisted) continue;
    await enqueue('price', v.id, { force: true, unlisted: unl });
    queued++; if (unl) unlistedSent++;
  }
  return { updated: vs.length, queued, unlistedSent, priceSyncOn: sync.priceEnabled };
}

// ------------------------------------------------------------------ price sheet
const FROM_LABEL: Record<PriceFrom, string> = { shopify: 'Shopify price', custom: 'Custom price', down: '% lower', up: '% higher' };
const COLS = [
  { h: 'SKU', w: 22 }, { h: 'TCIN', w: 13 }, { h: 'UPC', w: 15 }, { h: 'Product', w: 34 }, { h: 'Color / Size', w: 18 }, { h: 'Listing', w: 11 },
  { h: 'Shopify price', w: 13 }, { h: 'Shopify compare-at', w: 16 },
  { h: 'Price from', w: 15, edit: true }, { h: 'Value', w: 10, edit: true },
  { h: 'Target price', w: 13 }, { h: 'Percent off', w: 12, edit: true }, { h: 'Discount price', w: 14, edit: true },
  { h: 'Price on Target now', w: 18 }, { h: 'Sale price on Target now', w: 21 },
];

/** Every SKU on Target (or the given ones) with their prices, as an Excel file. */
export async function exportPriceSheet(variantIds?: string[]) {
  const vs = variantIds?.length
    ? await db.select().from(schema.variants).where(inArray(schema.variants.id, variantIds))
    : await db.select().from(schema.variants).where(isNotNull(schema.variants.targetProductId));
  const pids = [...new Set(vs.map((v) => v.productId))];
  const prods = pids.length ? await db.select({ id: schema.products.id, title: schema.products.title }).from(schema.products).where(inArray(schema.products.id, pids)) : [];
  const title = new Map(prods.map((p) => [p.id, p.title]));
  vs.sort((a, b) => (title.get(a.productId) ?? '').localeCompare(title.get(b.productId) ?? '') || (a.sku ?? '').localeCompare(b.sku ?? '', undefined, { numeric: true }));

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Prices', { views: [{ state: 'frozen', xSplit: 1, ySplit: 1 }] });
  ws.columns = COLS.map((c) => ({ header: c.h, width: c.w }));
  ws.getRow(1).font = { bold: true };
  COLS.forEach((c, i) => { ws.getRow(1).getCell(i + 1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: c.edit ? 'FFFFF3C4' : 'FFE5E7EB' } }; });
  for (const v of vs) {
    const p = await pricingOf(v);
    const d = p.discount;
    const last = (v.lastPriceSent as any) ?? null;
    ws.addRow([
      v.sku ?? '', v.tcin ?? '', v.barcode ?? '', title.get(v.productId) ?? '', Object.values((v.options as any) ?? {}).join(' / '), v.listingStatus ?? '',
      num(v.price), num(v.compareAtPrice),
      FROM_LABEL[p.from], p.value,
      p.target?.list_price ?? null, d?.type === 'percent' ? d.value : d?.type === 'nosale' ? 'no sale' : null, d?.type === 'fixed' ? d.value : null,
      (p.onTarget ?? last)?.list_price ?? null, (p.onTarget ?? last)?.offer_price ?? null,
    ]);
  }
  const n = vs.length + 1;
  for (let r = 2; r <= Math.max(2, n); r++) ws.getCell(r, 9).dataValidation = { type: 'list', allowBlank: true, formulae: ['"Shopify price,Custom price,% lower,% higher"'] };
  for (const col of ['G', 'H', 'K', 'M', 'N', 'O']) ws.getColumn(col).numFmt = '$#,##0.00';
  const help = wb.addWorksheet('How to use');
  help.getColumn(1).width = 110;
  [
    'Change only the yellow columns, then upload this file on Bulk mapping › Price sheet › Upload.',
    'Each row needs one of: SKU, TCIN or UPC. You can also upload your own sheet with just those columns plus the ones you want to change.',
    'Price from: Shopify price (Target follows Shopify) · Custom price (Value = the $ price on Target) · % lower / % higher (Value = % below / above the Shopify price).',
    'Discount: Percent off (e.g. 20 = 20% off the Target price) OR Discount price (the sale price in $). If both are filled, Discount price is used.',
    'Discount: leave Percent off and Discount price empty = NO discount (a discount set in the hub is removed). Write "no sale" to stop every sale price on Target, also a Shopify sale.',
    'Price from = Shopify price and no discount = the SKU goes back to following Shopify (price and Shopify sales).',
    'Unlisted sizes: when you tick "also update unlisted sizes" on upload, their price is updated on Target too and they stay unlisted.',
    'Nothing is changed until you check the preview and click Apply in the hub. Shopify prices are never changed.',
  ].forEach((t) => help.addRow([t]));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

type Plan = { variantId: string; sku: string; code: string; from?: PriceFrom; value?: number | null; discount?: Discount | 'none'; before: string; after: string };

/** Read an uploaded price sheet → what would change (nothing saved). */
export async function readPriceSheet(buf: Buffer) {
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(buf as any); } catch { throw bad('Could not read the file. Upload an .xlsx Excel file.'); }
  const ws = wb.worksheets.find((w) => w.name === 'Prices') ?? wb.worksheets[0];
  if (!ws) throw bad('The file has no sheet');
  const cell = (c: any) => { const v = c?.value; if (v && typeof v === 'object') return 'result' in v ? v.result : 'text' in v ? v.text : 'richText' in v ? v.richText.map((x: any) => x.text).join('') : ''; return v; };
  const head = new Map<string, number>();
  ws.getRow(1).eachCell((c, i) => head.set(String(cell(c) ?? '').trim().toLowerCase(), i));
  const col = (...names: string[]) => names.map((n) => head.get(n)).find((x) => x) ?? 0;
  const cSku = col('sku', 'shop sku', 'seller sku'), cTcin = col('tcin'), cUpc = col('upc', 'barcode', 'gtin');
  const cFrom = col('price from', 'price source'), cVal = col('value', 'custom price', 'new price', 'price');
  const cPct = col('percent off', '% off', 'discount %', 'percentage off'), cDisc = col('discount price', 'sale price', 'discounted price');
  if (!cSku && !cTcin && !cUpc) throw bad('The sheet needs a SKU, TCIN or UPC column (first row = column names)');
  if (!cFrom && !cVal && !cPct && !cDisc) throw bad('Nothing to change: add a Price from / Value, Percent off or Discount price column');

  const all = await db.select().from(schema.variants);
  const bySku = new Map(all.filter((v) => v.sku).map((v) => [v.sku!.trim().toLowerCase(), v]));
  const byTcin = new Map(all.filter((v) => v.tcin).map((v) => [String(v.tcin), v]));
  const byUpc = new Map(all.filter((v) => v.barcode).map((v) => [normBarcode(v.barcode!), v]));
  const fromOf = (x: any): PriceFrom | undefined => {
    const t = String(x ?? '').trim().toLowerCase(); if (!t) return undefined;
    if (t.startsWith('shopify')) return 'shopify'; if (t.startsWith('custom') || t === 'fixed') return 'custom';
    if (t.includes('lower') || t.includes('off') || t === 'down') return 'down'; if (t.includes('higher') || t === 'up') return 'up';
    return undefined;
  };
  const money = (n: any) => (n == null ? '—' : `$${Number(n).toFixed(2)}`);
  const plans: Plan[] = []; const notFound: string[] = []; const problems: string[] = []; const seen = new Set<string>();
  let rows = 0;
  for (let i = 2; i <= ws.rowCount; i++) {
    const row = ws.getRow(i);
    const sku = cSku ? String(cell(row.getCell(cSku)) ?? '').trim() : '';
    const tcin = cTcin ? String(cell(row.getCell(cTcin)) ?? '').trim() : '';
    const upc = cUpc ? String(cell(row.getCell(cUpc)) ?? '').trim() : '';
    if (!sku && !tcin && !upc) continue;
    rows++;
    const v = (sku && bySku.get(sku.toLowerCase())) || (tcin && byTcin.get(tcin)) || (upc && byUpc.get(normBarcode(upc))) || null;
    const code = sku || tcin || upc;
    if (!v) { notFound.push(code); continue; }
    if (seen.has(v.id)) { problems.push(`Row ${i}: ${code} is in the sheet more than once; the first row is used`); continue; }
    seen.add(v.id);
    const cur = await pricingOf(v);
    const plan: Plan = { variantId: v.id, sku: v.sku ?? code, code, before: '', after: '' };
    // price source
    const rawFrom = cFrom ? cell(row.getCell(cFrom)) : undefined;
    let from = fromOf(rawFrom);
    if (cFrom && String(rawFrom ?? '').trim() && !from) { problems.push(`Row ${i} (${code}): Price from "${rawFrom}" is not one of Shopify price, Custom price, % lower, % higher`); continue; }
    const val = cVal ? num(cell(row.getCell(cVal))) : null;
    if (!from && val != null && !cFrom) from = 'custom'; // sheet with just a price column = custom price
    if (from && from !== 'shopify' && !(val! > 0)) { problems.push(`Row ${i} (${code}): ${FROM_LABEL[from]} needs a Value`); continue; }
    if (from && !(from === cur.from && (from === 'shopify' || val === cur.value))) { plan.from = from; plan.value = from === 'shopify' ? null : val; }
    // discount
    const rawPct = cPct ? String(cell(row.getCell(cPct)) ?? '').trim().toLowerCase() : '';
    const rawDp = cDisc ? String(cell(row.getCell(cDisc)) ?? '').trim().toLowerCase() : '';
    const noSale = /^(no sale|stop|stop sale|none)$/.test(rawPct) || /^(no sale|stop|stop sale|none)$/.test(rawDp);
    const pct = noSale ? null : cPct ? num(cell(row.getCell(cPct))) : null;
    const dp = noSale ? null : cDisc ? num(cell(row.getCell(cDisc))) : null;
    if (noSale) plan.discount = { type: 'nosale', value: 0 };
    else if (dp != null && dp > 0) plan.discount = { type: 'fixed', value: dp };
    else if (pct != null && pct > 0) plan.discount = { type: 'percent', value: pct };
    else if (pct === 0 || dp === 0) plan.discount = 'none';
    // the sheet is the truth: no discount on this row = no discount (your hub discount is removed)
    else if (!rawPct && !rawDp && cur.discount) plan.discount = 'none';
    if (plan.discount && plan.discount !== 'none' && plan.discount.type === 'percent' && !(plan.discount.value < 90)) { problems.push(`Row ${i} (${code}): Percent off must be below 90`); continue; }
    const same = (a: any, b: any) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    if (plan.discount !== undefined && same(plan.discount === 'none' ? null : plan.discount, cur.discount)) delete plan.discount;
    if (plan.from === undefined && plan.discount === undefined) continue;
    // before / after (simulated with the same price logic the sync uses)
    const ov: any = { ...((v.overrides as any) ?? {}) };
    if (plan.from) { if (plan.from === 'shopify') delete ov._price_rule; else ov._price_rule = plan.from === 'custom' ? { mode: 'fixed', value: plan.value } : { mode: 'percent', value: plan.from === 'down' ? -plan.value! : plan.value }; delete ov.list_price; delete ov.offer_price; delete ov.map_price; }
    if (plan.discount !== undefined) { if (plan.discount === 'none') delete ov._discount; else ov._discount = plan.discount; }
    const next = await computePrice({ ...v, overrides: ov } as Variant);
    const show = (p: any) => (p ? `${money(p.list_price)}${p.offer_price ? ` · sale ${money(p.offer_price)}` : ''}` : 'no price');
    plan.before = show(cur.target); plan.after = show(next);
    if (plan.discount && plan.discount !== 'none' && next && !next.offer_price) problems.push(`Row ${i} (${code}): the discount is not lower than the Target price ${money(next.list_price)}, so no sale price would be sent`);
    plans.push(plan);
  }
  return { rows, changes: plans, notFound, problems };
}

/** Save the changes read from a price sheet. */
export async function applyPriceSheet(changes: Plan[], opts: { includeUnlisted?: boolean } = {}) {
  let updated = 0, queued = 0, unlistedSent = 0;
  for (const c of changes ?? []) {
    const r = await setPricing([c.variantId], { from: c.from, value: c.value, discount: c.discount, includeUnlisted: opts.includeUnlisted !== false });
    updated += r.updated; queued += r.queued; unlistedSent += r.unlistedSent;
  }
  return { updated, queued, unlistedSent, priceSyncOn: (await getSync()).priceEnabled };
}

/** Read the prices Target has now for these SKUs (and remember them for the hub's Target price column). */
const pnum = (x: any) => (x === null || x === undefined || x === '' || isNaN(Number(x)) ? null : Number(x));
export function priceFromTarget(d: any) {
  const x = d?.price ?? d ?? {};
  return { list_price: pnum(x.list_price), offer_price: pnum(x.offer_price), map_price: pnum(x.map_price), at: new Date().toISOString() };
}
export async function readTargetPrices(ids: string[]) {
  const vs = (await db.select().from(schema.variants).where(inArray(schema.variants.id, ids.slice(0, 500)))).filter((v) => v.targetProductId);
  let read = 0, failed = 0, next = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (next < vs.length) {
      const v = vs[next++];
      try {
        const tp = priceFromTarget(await T.getPrice(v.targetProductId!));
        const fresh = await db.query.variants.findFirst({ where: eq(schema.variants.id, v.id) });
        await db.update(schema.variants).set({ overrides: { ...((fresh?.overrides as any) ?? {}), _target_price: tp } }).where(eq(schema.variants.id, v.id));
        read++;
      } catch { failed++; }
    }
  }));
  return { read, failed };
}

/** A small example sheet that shows which columns to use (required vs optional). */
export async function samplePriceSheet() {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Prices');
  const head = ['SKU', 'TCIN', 'UPC', 'Price from', 'Value', 'Percent off', 'Discount price'];
  ws.columns = head.map((h) => ({ header: h, width: h.length < 8 ? 16 : 18 }));
  ws.getRow(1).font = { bold: true };
  head.forEach((h, i) => { ws.getRow(1).getCell(i + 1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: i < 3 ? 'FFDBEAFE' : 'FFFFF3C4' } }; });
  // made-up codes on purpose: uploading the sample as it is changes nothing
  const rows: any[][] = [
    ['EXAMPLE-SKU-1', '', '', 'Custom price', 129, '', ''],          // own price, no discount
    ['', '1234567890', '', 'Custom price', 139, 20, ''],             // found by TCIN: own price + 20% off
    ['', '', '000000000001', '% lower', 10, '', ''],                 // found by UPC: 10% below the Shopify price
    ['EXAMPLE-SKU-4', '', '', '% higher', 15, '', ''],               // 15% above the Shopify price
    ['EXAMPLE-SKU-5', '', '', 'Shopify price', '', '', 99],          // follow Shopify, sale price $99
    ['EXAMPLE-SKU-6', '', '', 'Shopify price', '', '', ''],          // back to Shopify, no discount
    ['EXAMPLE-SKU-7', '', '', '', '', 'no sale', ''],                // keep the price, stop every sale
  ];
  const notes = ['Own price $129, no discount', 'Own price $139 with 20% off (found by TCIN)', '10% below the Shopify price (found by UPC)', '15% above the Shopify price', 'Follows Shopify, sale price $99', 'Back to Shopify price, no discount', 'Keeps the price, stops every sale'];
  ws.getColumn(8).width = 44; ws.getRow(1).getCell(8).value = 'What this example row does (ignored on upload)'; ws.getRow(1).getCell(8).font = { italic: true };
  rows.forEach((r, i) => ws.addRow([...r, notes[i]]));
  for (let r = 2; r <= 50; r++) ws.getCell(r, 4).dataValidation = { type: 'list', allowBlank: true, formulae: ['"Shopify price,Custom price,% lower,% higher"'] };
  ws.getColumn(5).numFmt = '0.00'; ws.getColumn(7).numFmt = '$#,##0.00';
  const help = wb.addWorksheet('How to use');
  help.columns = [{ width: 18 }, { width: 14 }, { width: 90 }];
  help.addRow(['Column', 'Needed?', 'What to put']).font = { bold: true };
  [
    ['SKU / TCIN / UPC', 'REQUIRED', 'Fill ONE of the three on every row (the hub finds the size by it). The other two can stay empty.'],
    ['Price from', 'optional', 'Shopify price = Target follows Shopify · Custom price = your own price · % lower / % higher = Shopify price minus / plus a %. Empty = keep how the price is set now.'],
    ['Value', 'with Price from', 'Custom price: the $ price (e.g. 129). % lower / % higher: the % (e.g. 10). Leave empty for Shopify price.'],
    ['Percent off', 'optional', 'Discount in % off the Target price (e.g. 20). Write "no sale" to stop every sale price, also a Shopify sale.'],
    ['Discount price', 'optional', 'Discount as a sale price in $ (e.g. 99). If both discount columns are filled, this one is used.'],
    ['', '', ''],
    ['No discount on a row', '', '= no discount: a discount set in the hub is removed for that size.'],
    ['Only a Price column', '', 'A sheet with just SKU + Price also works: that sets a custom price.'],
    ['Unlisted sizes', '', 'Tick "Also update unlisted sizes" when you upload: they get the new price on Target and stay unlisted.'],
    ['Safe', '', 'Nothing changes until you check the preview and click Apply. Shopify prices are never changed.'],
    ['Example rows', '', 'The codes in this sample are made up: replace them with your SKUs / TCINs / UPCs.'],
  ].forEach((r) => help.addRow(r));
  help.getColumn(3).alignment = { wrapText: true };
  return Buffer.from(await wb.xlsx.writeBuffer());
}
