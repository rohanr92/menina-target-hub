// Bulk mapping › Target price columns: where the Target price comes from (Shopify / custom / % lower / % higher),
// the value, the resulting Target price, and a discount (sale price) — set in the hub, Shopify is never changed.
import React, { useEffect, useRef, useState } from 'react';
import { api, post } from '../lib/api';
import { Btn, Modal } from './ui';

export type Pricing = {
  from: 'shopify' | 'custom' | 'down' | 'up'; value: number | null;
  manual: { list_price: number; offer_price: number | null } | null;
  discount: { type: 'percent' | 'fixed' | 'nosale'; value: number } | null;
  onTarget: { list_price: number | null; offer_price: number | null; map_price: number | null; at: string } | null; unlisted: boolean;
  promo: any; target: { list_price: number; offer_price?: number; map_price?: number } | null;
  issues: string[]; lastSent: { list_price: number; offer_price?: number } | null;
};
const usd = (n: any) => (n == null || n === '' ? '—' : `$${Number(n).toFixed(2)}`);
export const FROM_OPTS: [Pricing['from'], string][] = [['shopify', 'Shopify price'], ['custom', 'Custom price'], ['down', '% lower'], ['up', '% higher']];

/** Price info for the SKUs on the page. */
export function usePricing(ids: string[]) {
  const [data, setData] = useState<Record<string, Pricing>>({});
  const key = ids.join(',');
  const load = () => { if (ids.length) post('/api/pricing/get', { variantIds: ids }).then(setData).catch(() => null); };
  useEffect(load, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return { pricing: data, reloadPricing: load };
}

type SetBody = { from?: Pricing['from']; value?: any; discount?: { type: 'percent' | 'fixed' | 'nosale'; value: number } | 'none' };

/** The 4 cells of one row (or of the "selected" row when bulk). */
export function PriceCells({ p, bulk, onSet }: { p?: Pricing; bulk?: boolean; onSet: (b: SetBody) => void }) {
  const [from, setFrom] = useState<Pricing['from'] | ''>(bulk ? '' : p?.from ?? 'shopify');
  const [val, setVal] = useState<string>(bulk ? '' : p?.value != null ? String(p.value) : '');
  const [dType, setDType] = useState<'none' | 'percent' | 'fixed' | 'nosale'>(bulk ? 'none' : p?.discount?.type ?? 'none');
  const [dVal, setDVal] = useState<string>(bulk ? '' : p?.discount ? String(p.discount.value) : '');
  useEffect(() => {
    if (bulk || !p) return;
    setFrom(p.from); setVal(p.value != null ? String(p.value) : ''); setDType(p.discount?.type ?? 'none'); setDVal(p.discount ? String(p.discount.value) : '');
  }, [JSON.stringify(p)]); // eslint-disable-line react-hooks/exhaustive-deps

  const commitFrom = (f: Pricing['from'] | '', v = val) => {
    if (!f) return;
    if (f === 'shopify') return onSet({ from: 'shopify' });
    if (Number(v) > 0) onSet({ from: f, value: Number(v) });
  };
  const commitDisc = (t = dType, v = dVal) => {
    if (t === 'none') { if (bulk || p?.discount) onSet({ discount: 'none' }); return; }
    if (t === 'nosale') { onSet({ discount: { type: 'nosale', value: 0 } }); return; }
    if (Number(v) > 0) onSet({ discount: { type: t, value: Number(v) } });
  };
  const unit = from === 'custom' ? '$' : from === 'down' || from === 'up' ? '%' : '';
  const t = p?.target;
  const now = p?.onTarget ?? (p?.lastSent ? { list_price: p.lastSent.list_price, offer_price: p.lastSent.offer_price ?? null, map_price: null, at: '' } : null); // what Target has
  const off = (l: any, o: any) => (l && o && o < l ? Math.round((1 - o / l) * 100) : 0);
  const differs = !bulk && now && t && (now.list_price !== t.list_price || (now.offer_price ?? null) !== (t.offer_price ?? null));
  return (
    <>
      <td>
        <select className="cell" value={from} onChange={(e) => { const f = e.target.value as any; setFrom(f); commitFrom(f); }}>
          {bulk && <option value="">Set for selected…</option>}
          {FROM_OPTS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
        {!bulk && p?.manual && <div className="small warn" title="A price typed on Price & inventory › Set price wins. Choose a Price from option to replace it.">hand-set price</div>}
      </td>
      <td>
        <div className="row" style={{ gap: 4, flexWrap: 'nowrap' }}>
          <input className="cell" style={{ width: 80 }} type="number" min="0" step="0.01" disabled={!from || from === 'shopify'} value={from === 'shopify' ? '' : val}
            placeholder={from === 'custom' ? 'price' : from && from !== 'shopify' ? '%' : ''}
            onChange={(e) => setVal(e.target.value)} onBlur={() => commitFrom(from, val)} onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()} />
          <span className="small muted">{unit}</span>
        </div>
      </td>
      <td className="num" style={{ whiteSpace: 'nowrap' }}>
        {bulk ? <span className="small muted">—</span> : <>
          <b>{usd(t?.list_price)}</b>
          {t?.offer_price != null && <div className="small" style={{ color: '#b91c1c' }}>sale {usd(t.offer_price)} <b>−{off(t.list_price, t.offer_price)}%</b></div>}
          {p?.promo && <div className="small" style={{ color: '#7c3aed' }}>promotion running</div>}
          {p?.unlisted && <div className="small muted" title="Unlisted on Target: the price is still updated when you change it here, the size stays unlisted">unlisted</div>}
          {now && <div className={`small ${differs ? 'warn' : 'muted'}`} title={p?.onTarget ? `Read from Target ${new Date(p.onTarget.at).toLocaleString()}` : 'Last price the hub sent to Target'}>
            {differs ? 'Target now ' : 'on Target ✓ '}{usd(now.list_price)}{now.offer_price ? ` · sale ${usd(now.offer_price)} −${off(now.list_price, now.offer_price)}%` : ''}</div>}
          {p?.issues?.length ? <div className="small bad" title={p.issues.join('\n')}>check price</div> : null}
        </>}
      </td>
      <td>
        <div className="row" style={{ gap: 4, flexWrap: 'nowrap' }}>
          <select className="cell" style={{ width: 118 }} value={dType} title="% off or Sale $ = your sale price on Target · Stop sale = no sale price at all, also when Shopify has one"
            onChange={(e) => { const x = e.target.value as any; setDType(x); if (x === 'none' || x === 'nosale') { setDVal(''); commitDisc(x, ''); } else if (Number(dVal) > 0) commitDisc(x, dVal); }}>
            <option value="none">{bulk ? 'Discount…' : 'No discount'}</option><option value="percent">% off</option><option value="fixed">Sale $</option><option value="nosale">Stop sale</option>
          </select>
          <input className="cell" style={{ width: 70 }} type="number" min="0" step="0.01" disabled={dType === 'none' || dType === 'nosale'} value={dType === 'none' || dType === 'nosale' ? '' : dVal}
            placeholder={dType === 'percent' ? '%' : dType === 'fixed' ? '$' : ''}
            onChange={(e) => setDVal(e.target.value)} onBlur={() => commitDisc(dType, dVal)} onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()} />
        </div>
      </td>
    </>
  );
}

/** Upload a price sheet: drag & drop → preview of every change → Apply. */
export function PriceSheetUpload({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [busy, setBusy] = useState<'' | 'read' | 'apply'>('');
  const [err, setErr] = useState('');
  const [prev, setPrev] = useState<any>(null);
  const [done, setDone] = useState<any>(null);
  const [drag, setDrag] = useState(false);
  const [withUnlisted, setWithUnlisted] = useState(true);
  const fileRef = useRef<HTMLInputElement>(null);
  const read = async (f: File) => {
    setErr(''); setBusy('read');
    try { const fd = new FormData(); fd.append('file', f); setPrev(await api('/api/pricing/sheet/preview', { form: fd })); }
    catch (e: any) { setErr(e?.message ?? String(e)); } finally { setBusy(''); }
  };
  const apply = async () => {
    setErr(''); setBusy('apply');
    try { setDone(await post('/api/pricing/sheet/apply', { changes: prev.changes, includeUnlisted: withUnlisted })); onDone(); }
    catch (e: any) { setErr(e?.message ?? String(e)); } finally { setBusy(''); }
  };
  return (
    <Modal title="Upload price sheet" onClose={onClose}>
      <div className="stack">
        {!prev && (
          <>
            <div className="small muted">Excel (.xlsx) with a <b>SKU</b>, <b>TCIN</b> or <b>UPC</b> column, plus any of: <b>Price from</b> + <b>Value</b>, <b>Percent off</b>, <b>Discount price</b>. A row with <b>no</b> Percent off / Discount price means <b>no discount</b> (a discount set in the hub is removed). Not sure how to fill it? <a href="/api/pricing/sheet/sample">Download the sample sheet</a> (examples + which columns are required). Or download the price sheet, change the yellow columns, upload it here. You'll see every change before anything is saved.</div>
            <div onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
              onDrop={(e) => { e.preventDefault(); setDrag(false); const f = e.dataTransfer.files?.[0]; if (f) read(f); }}
              onClick={() => fileRef.current?.click()}
              style={{ border: `2px dashed ${drag ? '#4f46e5' : '#cbd5e1'}`, background: drag ? '#eef2ff' : '#f8fafc', borderRadius: 12, padding: 36, textAlign: 'center', cursor: 'pointer' }}>
              {busy === 'read' ? <><span className="spin" /> Reading the sheet…</> : <><b>Drop the Excel file here</b><div className="small muted">or click to choose it</div></>}
            </div>
            <input ref={fileRef} type="file" accept=".xlsx" style={{ display: 'none' }} onChange={(e) => e.target.files?.[0] && read(e.target.files[0])} />
          </>
        )}
        {prev && !done && (
          <>
            <div className="grid3">
              <div className="stat"><div className="label">Rows read</div><div className="value">{prev.rows}</div></div>
              <div className="stat"><div className="label">SKUs to change</div><div className="value">{prev.changes.length}</div></div>
              <div className="stat"><div className="label">Not found</div><div className="value">{prev.notFound.length}</div></div>
            </div>
            {prev.notFound.length > 0 && <div className="small warn">Not found in the hub: {prev.notFound.slice(0, 30).join(', ')}{prev.notFound.length > 30 ? '…' : ''}</div>}
            {prev.problems.length > 0 && <div className="small warn">{prev.problems.slice(0, 15).map((p: string, i: number) => <div key={i}>{p}</div>)}{prev.problems.length > 15 ? `…and ${prev.problems.length - 15} more` : ''}</div>}
            {prev.changes.length > 0 ? (
              <div className="table-wrap" style={{ maxHeight: 340, overflow: 'auto' }}>
                <table><thead><tr><th>SKU</th><th>Change</th><th>Target price now</th><th>After</th></tr></thead>
                  <tbody>{prev.changes.map((c: any) => (
                    <tr key={c.variantId}>
                      <td className="mono small">{c.sku}</td>
                      <td className="small">{[c.from && (FROM_OPTS.find((o) => o[0] === c.from)?.[1] + (c.value != null ? ` ${c.from === 'custom' ? usd(c.value) : `${c.value}%`}` : '')), c.discount && (c.discount === 'none' ? 'remove discount' : c.discount.type === 'percent' ? `${c.discount.value}% off` : `sale ${usd(c.discount.value)}`)].filter(Boolean).join(' · ')}</td>
                      <td className="small">{c.before}</td><td className="small"><b>{c.after}</b></td>
                    </tr>))}</tbody></table>
              </div>
            ) : <div className="small">Nothing to change: the sheet matches what the hub already has.</div>}
            <label className="row" style={{ gap: 8, alignItems: 'center' }}>
              <input type="checkbox" checked={withUnlisted} onChange={(e) => setWithUnlisted(e.target.checked)} />
              <span className="small"><b>Also update unlisted sizes on Target</b> · their new price is sent, they stay unlisted (so every size of a product shows the same price when you list it again)</span>
            </label>
            <div className="row between">
              <Btn onClick={() => setPrev(null)}>Choose another file</Btn>
              <Btn kind="primary" disabled={!prev.changes.length} busy={busy === 'apply'} onClick={apply}>Apply {prev.changes.length} change(s)</Btn>
            </div>
          </>
        )}
        {done && (
          <>
            <div>Saved for <b>{done.updated}</b> SKU(s). {done.priceSyncOn ? <><b>{done.queued}</b> price update(s) are going to Target now{done.unlistedSent ? <>, including <b>{done.unlistedSent}</b> unlisted size(s) that stay unlisted</> : ''}.</> : 'Price sync is OFF in Settings, so nothing was sent to Target yet.'}</div>
            <div className="small muted">Shopify prices were not changed.</div>
            <div className="row between"><span /><Btn kind="primary" onClick={onClose}>Done</Btn></div>
          </>
        )}
        {err && <div className="bad small">{err}</div>}
      </div>
    </Modal>
  );
}
