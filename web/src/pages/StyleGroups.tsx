import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { del, get, post, put } from '../lib/api';
import { Btn, Card, ErrorBox, Field, Loading, Modal, PageHead, Status, useAction, useLoad } from '../components/ui';

type Member = { id: string; title: string; image: string | null; color: string; skus: number; onTarget?: number | boolean };
type Draft = { id?: number; name: string; parentSku: string; leadProductId: string; colors: Record<string, string>; description: string; bullets: string[]; members: Member[] };

const thumb = (src: string | null) => (src ? <img className="mini-thumb" src={src} alt="" onError={(e) => { (e.currentTarget as HTMLImageElement).style.visibility = 'hidden'; }} /> : <div className="mini-thumb" />);

/** Create / edit a style group: the products (one per color), the color of each, the parent, shared content. */
function GroupEditor({ initial, onClose, onSaved }: { initial: Draft; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState<Draft>(initial);
  const [q, setQ] = useState('');
  const [found, setFound] = useState<any[]>([]);
  const { busy, run } = useAction();
  const set = (k: keyof Draft, v: any) => setF((x) => ({ ...x, [k]: v }));
  const ids = f.members.map((m) => m.id);
  const remake = () => run('remake', async () => {
    const d = await post('/api/style-groups/draft', { productIds: ids, leadProductId: f.leadProductId });
    setF((x) => ({ ...x, description: d.description, bullets: d.bullets, colors: { ...d.colors, ...Object.fromEntries(Object.entries(x.colors).filter(([, c]) => c)) } }));
    return d;
  }, 'Description and bullets made again from all colors');
  const search = async () => { const r = await get(`/api/products?q=${encodeURIComponent(q)}`); setFound((r.items ?? []).filter((p: any) => !ids.includes(p.id))); };
  const add = (p: any) => { setF((x) => ({ ...x, members: [...x.members, { id: p.id, title: p.title, image: p.image, color: '', skus: p.variants }] })); setFound((l) => l.filter((y) => y.id !== p.id)); };
  const remove = (id: string) => setF((x) => ({ ...x, members: x.members.filter((m) => m.id !== id), leadProductId: x.leadProductId === id ? (x.members.find((m) => m.id !== id)?.id ?? '') : x.leadProductId }));
  const [skuCheck, setSkuCheck] = useState<any>(null);
  const checkSku = async (makeNew = false) => {
    const r = await post('/api/style-groups/parent-sku', { sku: makeNew ? '' : f.parentSku, id: f.id, productIds: ids, leadProductId: f.leadProductId, name: f.name }).catch(() => null);
    if (!r) return;
    if (makeNew) { set('parentSku', r.suggestion); setSkuCheck({ sku: r.suggestion, free: true }); } else if (r.sku) setSkuCheck(r);
  };
  const save = () => run('save', async () => {
    const body = { name: f.name, parentSku: f.parentSku, leadProductId: f.leadProductId, productIds: ids, colors: f.colors, description: f.description, bullets: f.bullets };
    const r = f.id ? await put(`/api/style-groups/${f.id}`, body) : await post('/api/style-groups', body);
    onSaved(); onClose();
    return r;
  }, (r: any) => `Saved · ${r.members} product(s) in this style`);
  return (
    <Modal wide title={f.id ? `Edit style · ${f.name}` : 'New style group'} onClose={onClose}>
      <div className="grid2">
        <div className="stack">
          <Field label="Style name (parent title, without the color)"><input value={f.name} onChange={(e) => set('name', e.target.value)} /></Field>
          <Field label="Parent SKU" hint="Every style needs its own parent SKU. It is checked against your other styles, all SKUs and Target before saving and before sending. Leave empty to make one automatically.">
            <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
              <input style={{ flex: 1 }} value={f.parentSku} placeholder="Automatic" onChange={(e) => { set('parentSku', e.target.value); setSkuCheck(null); }} onBlur={() => checkSku()} />
              <Btn size="sm" onClick={() => checkSku(true)}>Make a free one</Btn>
            </div>
            {skuCheck && (skuCheck.clash ? <div className="small bad">{skuCheck.clash}</div> : skuCheck.free ? <div className="small ok">✓ {skuCheck.sku} is free</div> : null)}
          </Field>
          <Field label={`Colors in this style (${f.members.length})`} hint="The lead product gives the shared details (item type, your content edits). Each color keeps its own photos, SKUs, barcodes and sizes.">
            <div className="stack">
              {f.members.map((m) => (
                <div key={m.id} className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'nowrap' }}>
                  {thumb(m.image)}
                  <div style={{ flex: 1, minWidth: 0 }}><div style={{ fontWeight: 600, fontSize: 13 }}>{m.title}</div><div className="small muted">{m.skus} size(s){m.onTarget ? ' · on Target' : ''}</div></div>
                  <input style={{ width: 120 }} placeholder="Color" value={f.colors[m.id] ?? ''} onChange={(e) => set('colors', { ...f.colors, [m.id]: e.target.value })} />
                  <label className="small row" style={{ gap: 3 }}><input type="radio" checked={f.leadProductId === m.id} onChange={() => set('leadProductId', m.id)} />lead</label>
                  <button className="btn sm ghost" title="Take out of this style" onClick={() => remove(m.id)}>✕</button>
                </div>
              ))}
            </div>
          </Field>
          <div className="row" style={{ gap: 6 }}>
            <input style={{ flex: 1 }} placeholder="Add another color: search product or SKU…" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && search()} />
            <Btn size="sm" disabled={!q} onClick={search}>Search</Btn>
          </div>
          {found.slice(0, 8).map((p) => (
            <div key={p.id} className="row between small" style={{ borderTop: '1px solid var(--line)', padding: '5px 0' }}>
              <span>{p.title}{p.styleGroupId ? <span className="muted"> · in another style</span> : null}</span>
              <button className="btn sm" disabled={!!p.styleGroupId} onClick={() => add(p)}>+ Add</button>
            </div>
          ))}
        </div>
        <div className="stack">
          <Field label="Description for the whole style" hint="Made from what all colors share; color-only sentences are left out. Edit freely.">
            <textarea rows={7} value={f.description} onChange={(e) => set('description', e.target.value)} />
          </Field>
          <Field label="Bullets for the whole style (one per line)">
            <textarea rows={6} value={f.bullets.join('\n')} onChange={(e) => set('bullets', e.target.value.split('\n'))} />
          </Field>
          <div><Btn size="sm" busy={busy === 'remake'} disabled={f.members.length < 2} onClick={remake}>✨ Make again from all colors</Btn></div>
          <div className="small muted">Everything else (materials, heel, toe, package…) is auto-mapped exactly as before, per size. Later changes for the whole style: open the lead product › Content & overrides.</div>
        </div>
      </div>
      <div className="row" style={{ marginTop: 14, gap: 8 }}>
        <Btn kind="primary" busy={busy === 'save'} disabled={!f.name || f.members.length < 2 || !f.leadProductId} onClick={save}>Save style</Btn>
        <Btn onClick={onClose}>Cancel</Btn>
      </div>
    </Modal>
  );
}

/** What goes to Target for this style, then send it. */
function PreviewModal({ group, onClose, onDone }: { group: any; onClose: () => void; onDone: () => void }) {
  const d = useLoad(() => get(`/api/style-groups/${group.id}/preview`), [group.id]);
  const { busy, run } = useAction();
  const [res, setRes] = useState<any>(null);
  const errors = (d.data?.issues ?? []).filter((i: any) => i.level === 'error');
  const send = (force = false) => run('send', async () => { const r = await post(`/api/style-groups/${group.id}/push`, { force }); setRes(r); onDone(); return r; },
    (r: any) => (r.blocked ? `Not sent: ${r.issues.filter((i: any) => i.level === 'error').length} error(s)` : r.ok ? `Sent · ${r.results.length} item(s)` : `Problem: ${r.error}`));
  return (
    <Modal wide title={`Send “${group.name}” to Target`} onClose={onClose}>
      {d.loading ? <Loading /> : d.error ? <ErrorBox error={d.error} /> : (
        <>
          <div className="small" style={{ marginBottom: 8 }}>Parent <b className="mono">{d.data.parent?.sku}</b> · {d.data.parent?.title} · theme <b>{d.data.parent?.theme}</b> · {d.data.children.length} children</div>
          <div className="table-wrap" style={{ maxHeight: 300, overflow: 'auto' }}><table>
            <thead><tr><th /><th>SKU</th><th>Color</th><th>Size</th><th>Title on Target</th></tr></thead>
            <tbody>{d.data.children.map((c: any) => <tr key={c.sku}><td>{thumb(c.image || null)}</td><td className="mono small">{c.sku}</td><td>{c.color}</td><td>{c.size}</td><td className="small">{c.title}</td></tr>)}</tbody>
          </table></div>
          {errors.length > 0 && <div className="small bad" style={{ marginTop: 8 }}>{errors.length} error(s): {errors.slice(0, 4).map((i: any) => `${i.scope}: ${i.message}`).join(' · ')}{errors.length > 4 ? ' …' : ''} — fix them in Bulk mapping or the lead product.</div>}
          <div className="row" style={{ marginTop: 12, gap: 8 }}>
            <Btn kind="primary" busy={busy === 'send'} disabled={errors.length > 0} onClick={() => send(false)}>Send to Target</Btn>
            {errors.length > 0 && <Btn busy={busy === 'send'} onClick={() => confirm('Send anyway, with the errors? Target may reject some items.') && send(true)}>Send anyway</Btn>}
            <Link className="btn" to={`/products/${group.leadProductId}`}>Open lead product</Link>
          </div>
          {res?.results?.length > 0 && <div className="table-wrap" style={{ marginTop: 10, maxHeight: 200, overflow: 'auto' }}><table><tbody>
            {res.results.map((r: any, i: number) => <tr key={i}><td className="mono small">{r.sku}</td><td className={`small ${/fail/.test(r.action) ? 'bad' : ''}`}>{r.action}</td><td className="small muted">{r.reason ?? r.tcin ?? ''}</td></tr>)}
          </tbody></table></div>}
        </>
      )}
    </Modal>
  );
}

export default function StyleGroups() {
  const [params, setParams] = useSearchParams();
  const nav = useNavigate();
  const groups = useLoad(() => get('/api/style-groups'), []);
  const sugg = useLoad(() => get('/api/style-groups/suggestions'), []);
  const { busy, run } = useAction();
  const [edit, setEdit] = useState<Draft | null>(null);
  const [preview, setPreview] = useState<any>(null);
  const reload = () => { groups.reload(); sugg.reload(); };
  const openDraft = (productIds: string[], leadProductId?: string) => run('draft', async () => {
    const d = await post('/api/style-groups/draft', { productIds, leadProductId });
    setEdit({ name: d.name, parentSku: d.parentSku, leadProductId: d.leadProductId, colors: d.colors, description: d.description, bullets: d.bullets, members: d.members });
    return d;
  }, 'Check the style, then Save');
  // from Products › selected › "Group as one style"
  useEffect(() => {
    const ids = params.get('new');
    if (ids) { openDraft(ids.split(',')); setParams({}, { replace: true }); }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const list: any[] = groups.data ?? [];
  return (
    <div className="page">
      <PageHead title="Style groups" sub="Shopify products that are the same style in different colors, sent to Target as ONE family: one parent and every color + size as its children. Stock, prices and orders keep working per SKU.">
        <Btn onClick={() => nav('/products')}>Pick products…</Btn>
      </PageHead>

      <Card title={`Suggested styles (${(sugg.data ?? []).length})`} actions={<span className="small muted">Same brand and same name without the color. Nothing is grouped until you save.</span>}>
        {sugg.loading && !sugg.data ? <Loading /> : sugg.error ? <ErrorBox error={sugg.error} /> : (sugg.data ?? []).length === 0 ? <div className="empty small">No suggestions — every look-alike is already grouped.</div> : (
          (sugg.data as any[]).map((s, i) => (
            <div key={i} className="row between" style={{ padding: '8px 0', borderTop: '1px solid var(--line)', gap: 10 }}>
              <div style={{ minWidth: 0 }}>
                <b>{s.name}</b> <span className="small muted mono">· parent {s.parentSku}</span>
                <div className="row" style={{ gap: 6, marginTop: 4 }}>{s.members.map((m: any) => <span key={m.id} className="row small" style={{ gap: 4, padding: '2px 8px', borderRadius: 999, background: '#f1f5f9' }}>{thumb(m.image)}{m.color || m.title}{m.onTarget ? ' · on Target' : ''}</span>)}</div>
              </div>
              <Btn size="sm" busy={busy === 'draft'} onClick={() => openDraft(s.members.map((m: any) => m.id), s.leadProductId)}>Create style</Btn>
            </div>
          ))
        )}
      </Card>

      <div style={{ height: 16 }} />
      <Card pad={false} title={`Your styles (${list.length})`}>
        {groups.loading && !groups.data ? <Loading /> : groups.error ? <ErrorBox error={groups.error} /> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Style</th><th>Colors</th><th className="num">Sizes on Target</th><th>Parent</th><th /></tr></thead>
            <tbody>
              {list.length === 0 && <tr><td colSpan={5} className="empty">No styles yet. Create one from a suggestion, or select products on the Products page › “Group as one style”.</td></tr>}
              {list.map((g) => (
                <tr key={g.id}>
                  <td><b>{g.name}</b><div className="small muted mono">{g.parentSku}</div>{g.parentSkuClash && <div className="small bad">⚠ {g.parentSkuClash} — Edit and change it before sending</div>}{g.lastPushError && <div className="small bad">{String(g.lastPushError).slice(0, 90)}</div>}</td>
                  <td><div className="row" style={{ gap: 6 }}>{g.members.map((m: any) => <Link key={m.id} to={`/products/${m.id}`} className="row small" style={{ gap: 4, padding: '2px 8px', borderRadius: 999, background: m.id === g.leadProductId ? '#eef2ff' : '#f1f5f9' }} title={m.title}>{thumb(m.image)}{m.color || m.title}{m.id === g.leadProductId ? ' · lead' : ''}</Link>)}</div></td>
                  <td className="num">{g.sizesOnTarget} / {g.sizes}</td>
                  <td className="small">{g.parentOnTarget ? <><Status value="SENT" /> {g.parentTcin ? <span className="mono">TCIN {g.parentTcin}</span> : null}</> : <span className="muted">not sent</span>}</td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <Btn size="sm" kind="primary" onClick={() => setPreview(g)}>Preview & send</Btn>{' '}
                    <Btn size="sm" onClick={() => setEdit({ id: g.id, name: g.name, parentSku: g.parentSku, leadProductId: g.leadProductId, colors: g.colors, description: g.description ?? '', bullets: g.bullets ?? [], members: g.members })}>Edit</Btn>{' '}
                    <button className="btn sm ghost" onClick={() => confirm(`Ungroup “${g.name}”? The products go back to being separate (only possible before the colors are on Target together).`) && run('del' + g.id, () => del(`/api/style-groups/${g.id}`), 'Ungrouped').then(reload)}>Ungroup</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </Card>

      {edit && <GroupEditor initial={edit} onClose={() => setEdit(null)} onSaved={reload} />}
      {preview && <PreviewModal group={preview} onClose={() => setPreview(null)} onDone={reload} />}
    </div>
  );
}
