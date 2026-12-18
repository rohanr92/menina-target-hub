// Sync FROM Target: keep the hub's stored values equal to what Target has now (changes made in the Target portal,
// by Target staff, or by one-off fixes). Only items whose content the hub copied from Target (_from_target) are synced.
// Your unsent edits are protected: a field you changed in the hub since the last sync is never overwritten.
import { eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import * as T from '../target/api.js';
import { storeTargetProduct } from './targetCatalog.js';
import { saveParentFromTarget, saveVariantFromTarget } from './items.js';

type Ov = Record<string, any>;
const txt = (x: any) => (x === undefined || x === null ? undefined : Array.isArray(x) ? x.join('|') : String(x));
// fields that are the hub's own business, never copied from Target
const SKIP = (k: string) => k.startsWith('_') || k === 'item_type.name' || k === 'external_id' || k === 'relationship_type';

/**
 * Merge Target's current fields into stored overrides. _tsync = Target's values at the last sync.
 * A field is updated when the hub still holds the last-synced value (or has none); a field you edited since then is kept.
 * Fields Target no longer has (e.g. a removed alternate image) are dropped when you had not edited them.
 */
export function mergeFromTarget(cur: Ov, fields: { name: string; value: any }[]) {
  const o: Ov = { ...cur };
  const prev: Ov = (cur._tsync as Ov) ?? {};
  const now: Ov = {};
  for (const f of fields) if (f?.name && !SKIP(f.name) && f.value !== undefined && f.value !== null && f.value !== '') now[f.name] = txt(f.value);
  let changed = 0; const kept: string[] = [];
  for (const [k, tv] of Object.entries(now)) {
    const hv = txt(o[k]);
    if (hv === tv) continue;
    const untouched = hv === undefined || prev[k] === undefined || hv === txt(prev[k]);
    if (untouched) { o[k] = tv; changed++; } else kept.push(k);
  }
  for (const k of Object.keys(prev)) {
    if (now[k] !== undefined || SKIP(k)) continue;
    if (txt(o[k]) === txt(prev[k])) { delete o[k]; changed++; }
  }
  o._tsync = now;
  return { o, changed, kept };
}

export type SyncProgress = { total: number; done: number; updated: number; failed: number; kept: number };

/** Read each linked item from Target and update the hub (values, TCIN, status). variantIds/productIds narrow it. */
export async function syncFromTarget(opts: { variantIds?: string[]; productIds?: string[] } = {}, onProgress?: (p: SyncProgress) => void) {
  let vs = await db.select().from(schema.variants).where(isNotNull(schema.variants.targetProductId));
  if (opts.variantIds?.length) vs = vs.filter((v) => opts.variantIds!.includes(v.id));
  if (opts.productIds?.length) vs = vs.filter((v) => opts.productIds!.includes(v.productId));
  const pids = [...new Set(vs.map((v) => v.productId))];
  const prods = pids.length ? await db.select().from(schema.products).where(inArray(schema.products.id, pids)) : [];
  const parents = prods.filter((p) => p.targetParentId);
  const prog: SyncProgress = { total: vs.length + parents.length, done: 0, updated: 0, failed: 0, kept: 0 };
  const errors: string[] = [];
  onProgress?.({ ...prog });
  const jobs: (() => Promise<void>)[] = [
    ...vs.map((v) => async () => {
      try {
        const prod = await T.getProduct(v.targetProductId!);
        await storeTargetProduct({ ...prod, id: v.targetProductId });
        await saveVariantFromTarget(v.id, { ...prod, id: v.targetProductId }); // TCIN + status (only when Target gives them)
        // the price Target has now (shown in Bulk mapping › Target price)
        try {
          const { priceFromTarget } = await import('./pricing.js');
          const tp = priceFromTarget(await T.getPrice(v.targetProductId!));
          const f0 = await db.query.variants.findFirst({ where: eq(schema.variants.id, v.id) });
          await db.update(schema.variants).set({ overrides: { ...((f0?.overrides as Ov) ?? {}), _target_price: tp } }).where(eq(schema.variants.id, v.id));
        } catch { /* price read is a bonus; keep syncing */ }
        const fresh = await db.query.variants.findFirst({ where: eq(schema.variants.id, v.id) });
        const ov = ((fresh?.overrides as Ov) ?? {});
        if (ov._from_target && !ov._reunlist && !ov._relisting) {
          const m = mergeFromTarget(ov, prod.fields ?? []);
          prog.kept += m.kept.length;
          if (m.changed || JSON.stringify(m.o._tsync) !== JSON.stringify(ov._tsync)) { await db.update(schema.variants).set({ overrides: m.o }).where(eq(schema.variants.id, v.id)); if (m.changed) prog.updated++; }
        }
      } catch (e: any) { prog.failed++; if (errors.length < 20) errors.push(`${v.sku}: ${e?.message ?? e}`); }
      finally { prog.done++; onProgress?.({ ...prog }); }
    }),
    ...parents.map((p) => async () => {
      try {
        const prod = await T.getProduct(p.targetParentId!);
        await storeTargetProduct({ ...prod, id: p.targetParentId });
        await saveParentFromTarget(p.id, { ...prod, id: p.targetParentId });
        const fresh = await db.query.products.findFirst({ where: eq(schema.products.id, p.id) });
        const ov = ((fresh?.overrides as Ov) ?? {});
        if (ov._from_target) {
          // parent fields only: never touch your "all sizes" edits (_edited) or the image plan
          const edited = new Set<string>((ov._edited ?? []) as string[]);
          const fields = (prod.fields ?? []).filter((f: any) => !edited.has(f.name));
          const m = mergeFromTarget(ov, fields);
          for (const k of edited) if (ov[k] !== undefined) m.o[k] = ov[k];
          prog.kept += m.kept.length;
          if (m.changed || JSON.stringify(m.o._tsync) !== JSON.stringify(ov._tsync)) { await db.update(schema.products).set({ overrides: m.o }).where(eq(schema.products.id, p.id)); if (m.changed) prog.updated++; }
        }
      } catch (e: any) { prog.failed++; if (errors.length < 20) errors.push(`parent ${p.title}: ${e?.message ?? e}`); }
      finally { prog.done++; onProgress?.({ ...prog }); }
    }),
  ];
  let next = 0;
  await Promise.all(Array.from({ length: 3 }, async () => { while (next < jobs.length) await jobs[next++](); }));
  return { ...prog, errors };
}

// one background run at a time (button, after-send, nightly)
let job: { startedAt: number; finishedAt?: number; progress: SyncProgress; finished: boolean; result?: any; error?: string; scope: string } | null = null;
export function syncStatus() { return job; }
export function startSync(opts: { variantIds?: string[]; productIds?: string[] } = {}, scope = 'all') {
  if (job && !job.finished) return { started: false, job };
  const j = { startedAt: Date.now(), progress: { total: 0, done: 0, updated: 0, failed: 0, kept: 0 }, finished: false, scope } as NonNullable<typeof job>;
  job = j;
  syncFromTarget(opts, (p) => { j.progress = p; })
    .then((r) => { j.result = r; }).catch((e) => { j.error = e?.message ?? String(e); })
    .finally(() => { j.finished = true; j.finishedAt = Date.now(); });
  return { started: true, job: j };
}
/** After a send: re-read just those items a little later (Target needs a moment to store the new version). */
export function syncAfterSend(variantIds: string[]) {
  if (!variantIds.length) return;
  setTimeout(() => { syncFromTarget({ variantIds }).catch(() => null); }, 60_000);
}
void sql;
