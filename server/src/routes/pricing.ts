// Target price per SKU (Bulk mapping › Price columns) and the price sheet (download / upload).
import type { FastifyInstance } from 'fastify';
import { inArray } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { applyPriceSheet, exportPriceSheet, pricingOf, readPriceSheet, readTargetPrices, samplePriceSheet, setPricing } from '../services/pricing.js';

const bad = (m: string) => Object.assign(new Error(m), { statusCode: 400 });

export default async function (app: FastifyInstance) {
  /** Price info for SKUs: { [variantId]: { from, value, discount, target, lastSent, issues } } */
  app.post('/api/pricing/get', async (req) => {
    const ids = ((req.body as any)?.variantIds ?? []) as string[];
    if (!ids.length) return {};
    const vs = await db.select().from(schema.variants).where(inArray(schema.variants.id, ids.slice(0, 2000)));
    const out: Record<string, any> = {};
    for (const v of vs) out[v.id] = await pricingOf(v);
    return out;
  });
  /** Body: { variantIds, from?: shopify|custom|down|up, value?, discount?: {type:'percent'|'fixed', value} | 'none' } */
  app.post('/api/pricing/set', async (req) => {
    const b = (req.body ?? {}) as any;
    return setPricing((b.variantIds ?? []).map(String), { from: b.from, value: b.value, discount: b.discount, includeUnlisted: b.includeUnlisted !== false });
  });
  /** Excel with every SKU on Target (or the given variantIds) and their prices. */
  app.post('/api/pricing/sheet/download', async (req, reply) => {
    const b = (req.body ?? {}) as any;
    const buf = await exportPriceSheet(b.variantIds);
    return reply
      .header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('content-disposition', `attachment; filename="target-prices-${new Date().toISOString().slice(0, 10)}.xlsx"`)
      .send(buf);
  });
  app.get('/api/pricing/sheet/sample', async (_req, reply) => reply
    .header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    .header('content-disposition', 'attachment; filename="target-price-sheet-sample.xlsx"')
    .send(await samplePriceSheet()));
  /** Upload → preview only (nothing is saved). */
  app.post('/api/pricing/sheet/preview', async (req) => {
    const file = await req.file();
    if (!file) throw bad('No file');
    return readPriceSheet(await file.toBuffer());
  });
  /** Save the previewed changes. Body: { changes } from the preview. */
  app.post('/api/pricing/sheet/apply', async (req) => applyPriceSheet(((req.body as any)?.changes ?? []) as any[], { includeUnlisted: (req.body as any)?.includeUnlisted !== false }));
  /** Read the prices Target has now (Bulk mapping › Read Target prices). Body: { variantIds } (up to 500). */
  app.post('/api/pricing/read-target', async (req) => readTargetPrices(((req.body as any)?.variantIds ?? []).map(String)));
}
