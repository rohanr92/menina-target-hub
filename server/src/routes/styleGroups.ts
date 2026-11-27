import type { FastifyInstance } from 'fastify';
import { pushProduct } from '../services/items.js';
import { deleteGroup, draftGroup, getGroup, listGroups, parentSkuUsedBy, saveGroup, suggestGroups, suggestParentSku, uniqueParentSku } from '../services/styleGroups.js';
import { db, schema } from '../db/index.js';
import { inArray } from 'drizzle-orm';
import { buildProduct } from '../services/builder.js';

export default async function (app: FastifyInstance) {
  app.get('/api/style-groups', async () => listGroups());
  app.get('/api/style-groups/suggestions', async () => suggestGroups());
  /** A draft for these products: name, lead, parent SKU, color per product, description + bullets made from all colors. */
  app.post('/api/style-groups/draft', async (req) => { const b = req.body as any; return draftGroup((b?.productIds ?? []).map(String), b?.leadProductId); });
  /** Is this parent SKU free (hub + Target)? Also gives a free one made from the SKUs. */
  app.post('/api/style-groups/parent-sku', async (req) => {
    const b = (req.body ?? {}) as any;
    const ids: string[] = (b.productIds ?? []).map(String);
    const groupId = b.id ? Number(b.id) : null;
    const lead = ids.length ? (await db.select().from(schema.products).where(inArray(schema.products.id, ids))).find((p) => p.id === String(b.leadProductId)) : undefined;
    const vs = ids.length ? await db.select({ sku: schema.variants.sku }).from(schema.variants).where(inArray(schema.variants.productId, ids)) : [];
    const sku = String(b.sku ?? '').trim();
    const clash = sku ? await parentSkuUsedBy(sku, { groupId, familyIds: ids, targetParentId: lead?.targetParentId, checkTarget: true }) : null;
    const suggestion = await uniqueParentSku(suggestParentSku(vs.map((v) => v.sku ?? ''), String(b.name ?? 'style')), { groupId, familyIds: ids });
    return { sku, free: !!sku && !clash, clash, suggestion };
  });
  app.post('/api/style-groups', async (req) => saveGroup(req.body as any));
  app.put('/api/style-groups/:id', async (req) => saveGroup(req.body as any, Number((req.params as any).id)));
  app.delete('/api/style-groups/:id', async (req) => deleteGroup(Number((req.params as any).id)));
  /** What the family will look like on Target (parent + every color/size), with the problems to fix. */
  app.get('/api/style-groups/:id/preview', async (req) => {
    const g = await getGroup(Number((req.params as any).id));
    if (!g) throw Object.assign(new Error('Style group not found'), { statusCode: 404 });
    const b = await buildProduct(g.lead_product_id);
    const val = (fs: any[], n: string) => fs.find((f) => f.name === n)?.value ?? '';
    return {
      parent: b.parent ? { sku: b.parent.external_id, title: val(b.parent.fields, 'descriptions.parent_title'), theme: val(b.parent.fields, 'variation.theme') } : null,
      children: b.items.map((i) => ({ sku: i.sku, title: val(i.payload.fields, 'descriptions.title'), color: val(i.payload.fields, 'child_variations.color'), size: val(i.payload.fields, 'child_variations.size'), image: val(i.payload.fields, 'digital_assets.images.primary_image_url') })),
      issues: b.issues,
    };
  });
  app.post('/api/style-groups/:id/push', async (req) => {
    const g = await getGroup(Number((req.params as any).id));
    if (!g) throw Object.assign(new Error('Style group not found'), { statusCode: 404 });
    return pushProduct(g.lead_product_id, { force: !!(req.body as any)?.force });
  });
}
