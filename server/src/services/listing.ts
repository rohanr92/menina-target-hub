// One place that decides "is this item unlisted on Target?" and "may the hub send to this SKU?".
// Target keeps several versions of an item. An item counts as UNLISTED when its current (selling) version or its
// latest version is unlisted (or, without those flags, its newest version is).
// (Reading only the latest version missed unlisted items whose newer update was pending/rejected, so the hub
// thought they were listed and sent updates that put them on sale again.)

export function effectiveListing(prod: any): string | null {
  const st: any[] = prod?.product_statuses ?? [];
  if (!st.length) return null;
  const ver = (s: any) => Number(s?.version ?? 0);
  if (st.some((s) => s.listing_status === 'UNLISTED' && (s.current || s.latest))) return 'UNLISTED';
  // no current/latest flags: the newest version decides (a newer version after an unlist = listed again on purpose)
  const newest = [...st].sort((a, b) => ver(b) - ver(a))[0];
  if (!st.some((s) => s.current || s.latest) && newest?.listing_status === 'UNLISTED') return 'UNLISTED';
  const latest = st.find((s) => s.latest) ?? st.find((s) => s.current) ?? [...st].sort((a, b) => ver(b) - ver(a))[0];
  return latest?.listing_status ?? null;
}

/**
 * Send switch per SKU: OFF when unlisted on Target (always), otherwise your ON/OFF, otherwise ON.
 * OFF = the hub sends no content, images or price to that SKU, and stock 0.
 */
export function sendEnabled(v: { overrides: any; listingStatus: string | null }) {
  // unlisted on Target always wins, even over a Send ON: any update would put the size on sale again
  if (v?.listingStatus === 'UNLISTED') return false;
  const s = (v?.overrides as any)?._send;
  if (s === true || s === false) return s;
  return true;
}

/** Unlisted on Target (the hub's status or Target's fresh copy): such SKUs get updates but are unlisted again after. */
export function isUnlisted(v: { listingStatus: string | null } | null | undefined, fresh?: any) {
  return v?.listingStatus === 'UNLISTED' || (fresh ? effectiveListing(fresh) === 'UNLISTED' : false);
}

/**
 * Job: SKUs updated while unlisted (overrides._reunlist). When Target approves the new version, unlist it again.
 * Rejected or gone: stop watching. Watched for at most 3 days.
 */
export async function reunlistApproved() {
  const { db, schema } = await import('../db/index.js');
  const { sql, eq } = await import('drizzle-orm');
  const T = await import('../target/api.js');
  const rows = await db.select().from(schema.variants).where(sql`${schema.variants.overrides} ? '_reunlist' AND ${schema.variants.targetProductId} IS NOT NULL`);
  let unlisted = 0, rejected = 0, waiting = 0, failed = 0;
  const clear = async (v: typeof rows[number], extra: Record<string, any> = {}) => {
    const o: any = { ...((v.overrides as any) ?? {}), ...extra }; delete o._reunlist;
    await db.update(schema.variants).set({ overrides: o, listingStatus: 'UNLISTED', statusCheckedAt: new Date() }).where(eq(schema.variants.id, v.id));
  };
  for (const v of rows) {
    try {
      const cur = await T.getProduct(v.targetProductId!);
      const st: any[] = cur?.product_statuses ?? [];
      const latest = st.find((s) => s.latest) ?? st[0];
      if (latest?.listing_status === 'APPROVED') {
        // in stock and auto-relist on: keep it on sale instead of unlisting it again
        const { getSync } = await import('../lib/settings.js');
        if ((await getSync()).autoRelistInStock && Number(v.inventory ?? 0) > 0) {
          const o: any = { ...((v.overrides as any) ?? {}) }; delete o._reunlist; delete o._send; delete o._unlisted_by_hub;
          await db.update(schema.variants).set({ overrides: o, listingStatus: 'APPROVED', statusCheckedAt: new Date() }).where(eq(schema.variants.id, v.id));
          continue;
        }
        await T.unlistProduct(v.targetProductId!);
        await clear(v, { _send: false, _unlisted_by_hub: new Date().toISOString() }); unlisted++;
      } else if (latest?.listing_status === 'UNLISTED') { await clear(v); unlisted++; }
      else if (latest?.listing_status === 'REJECTED') { await clear(v); rejected++; }
      else {
        const since = Date.parse((v.overrides as any)._reunlist) || 0;
        if (Date.now() - since > 3 * 864e5) await clear(v); else waiting++;
      }
    } catch { failed++; }
  }
  return { checked: rows.length, unlisted, rejected, waiting, failed };
}

/**
 * Job (Settings › "Relist unlisted sizes when they get stock"): any size unlisted on Target whose Shopify stock is 1+
 * is relisted (its own Target content sent back), then price and stock follow. Includes sizes unlisted in the hub.
 */
export async function autoRelistInStock(limit = 25) {
  const { db, schema } = await import('../db/index.js');
  const { sql } = await import('drizzle-orm');
  const { relistTargetProduct } = await import('./items.js');
  const rows = await db.select().from(schema.variants).where(sql`${schema.variants.targetProductId} IS NOT NULL AND ${schema.variants.listingStatus} = 'UNLISTED' AND COALESCE(${schema.variants.inventory}, 0) > 0 AND NOT (${schema.variants.overrides} ? '_reunlist') AND NOT (${schema.variants.overrides} ? '_relisting')`).limit(limit);
  const done: any[] = [];
  for (const v of rows) {
    try { const r = await relistTargetProduct(v.targetProductId!, v.id); done.push({ sku: v.sku, inventory: v.inventory, status: r.status }); }
    catch (e: any) { done.push({ sku: v.sku, error: e?.message ?? String(e) }); }
  }
  return { found: rows.length, done };
}
