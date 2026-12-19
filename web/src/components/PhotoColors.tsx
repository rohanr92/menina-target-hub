// "Photo colors" check: finds products whose Target photos are mixed between colors (e.g. Isa Black showing the
// tan photos) and sends each color only its own Shopify photos. Only photos change on Target; unlisted sizes stay unlisted.
import React, { useEffect, useState } from 'react';
import { get, post } from '../lib/api';
import { Btn, Modal } from './ui';

export function PhotoColors({ onClose, runJob }: { onClose: () => void; runJob: (start: () => Promise<any>, label: string) => Promise<any> }) {
  const [list, setList] = useState<any[] | null>(null);
  const [err, setErr] = useState('');
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<any>(null);
  const load = () => { setList(null); setErr(''); get('/api/images/color-audit').then((r) => { setList(r.products); setSel(new Set(r.products.filter((p: any) => p.status === 'mixed').map((p: any) => p.productId))); }).catch((e) => setErr(e.message)); };
  useEffect(load, []);
  const mixed = (list ?? []).filter((p) => p.status === 'mixed');
  const other = (list ?? []).filter((p) => p.status !== 'mixed');
  const chosen = mixed.filter((p) => sel.has(p.productId));
  const sizes = chosen.reduce((a, p) => a + (p.sizes ?? 0), 0);
  const fix = async () => {
    setBusy(true); setErr('');
    try { setDone(await runJob(() => post('/api/images/color-fix', { productIds: chosen.map((p) => p.productId) }), `Fixing photo colors · ${chosen.length} products`)); }
    catch (e: any) { setErr(e?.message ?? String(e)); } finally { setBusy(false); setConfirm(false); }
  };
  const toggle = (id: string) => { const n = new Set(sel); n.has(id) ? n.delete(id) : n.add(id); setSel(n); };
  return (
    <Modal title="Photo colors on Target" onClose={onClose}>
      <div className="stack">
        <div className="small muted">Products with 2+ colors where a color shows <b>another color's photos</b> on Target. Fixing sends each color only its own Shopify photos (from that color's variant photo up to the next color's, plus the size chart). Only the photos change; unlisted sizes stay unlisted. Products you arranged by hand in the Images tab are not touched.</div>
        {err && <div className="small warn">{err}</div>}
        {!list && !err && <div><span className="spin" /> Checking every product…</div>}
        {done && (
          <div className="small">Done: <b>{done.sent}</b> sizes got their own photos{done.failed ? <> · <span className="warn">{done.failed} failed</span></> : ''}.
            {done.results.filter((r: any) => r.problems.length).slice(0, 10).map((r: any) => <div key={r.productId} className="warn">{r.problems.slice(0, 3).join(' · ')}</div>)}
            <div><Btn onClick={load}>Check again</Btn></div>
          </div>
        )}
        {list && !done && (
          <>
            {!mixed.length && <div><b>No mixed photos found.</b></div>}
            {mixed.length > 0 && (
              <table className="table">
                <thead><tr><th><input type="checkbox" checked={chosen.length === mixed.length} onChange={(e) => setSel(new Set(e.target.checked ? mixed.map((p) => p.productId) : []))} /></th><th>Product</th><th>Wrong photos on</th><th>Sizes</th><th></th></tr></thead>
                <tbody>{mixed.map((p) => (
                  <tr key={p.productId}>
                    <td><input type="checkbox" checked={sel.has(p.productId)} onChange={() => toggle(p.productId)} /></td>
                    <td>{p.title}<div className="small muted">{p.colors.join(', ')}</div></td>
                    <td className="small">{p.wrong.map((w: any) => <div key={w.color}><b>{w.color}</b>: {w.otherPhotos} photo{w.otherPhotos > 1 ? 's' : ''} of another color</div>)}</td>
                    <td>{p.sizes}</td>
                    <td><a href={`/products/${p.productId}?tab=images`} target="_blank" rel="noreferrer">Look</a></td>
                  </tr>))}</tbody>
              </table>
            )}
            {other.length > 0 && (
              <details><summary className="small">{other.length} product(s) not checked</summary>
                {other.map((p) => <div key={p.productId} className="small"><a href={`/products/${p.productId}?tab=images`} target="_blank" rel="noreferrer">{p.title}</a> — {p.reason}</div>)}
              </details>
            )}
            {mixed.length > 0 && !confirm && <div><Btn disabled={!chosen.length} onClick={() => setConfirm(true)}>Fix photos for {chosen.length} product(s)…</Btn></div>}
            {confirm && (
              <div className="card" style={{ padding: 12, background: '#fffbeb' }}>
                This sends new photos to Target for <b>{chosen.length} products ({sizes} sizes)</b>. Example: <b>{chosen[0]?.title} {chosen[0]?.wrong[0]?.color}</b> will show only its {chosen[0]?.wrong[0]?.color} photos + size chart. Nothing else changes.
                <div className="row" style={{ gap: 8, marginTop: 8 }}><Btn busy={busy} onClick={fix}>Yes, send the photos</Btn><Btn onClick={() => setConfirm(false)}>Cancel</Btn></div>
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
