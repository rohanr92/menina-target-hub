import { useEffect, useRef, useState } from 'react';
import { api, get, post, put } from '../lib/api';
import ImageStudio, { type StudioResult } from './ImageStudio';
import UploadProgress, { type UploadItem } from './UploadProgress';
import { ago } from '../lib/format';
import { Btn, Card, Loading, useAction, useLoad } from './ui';

type Drag = { urls: string[]; from: string | null; index: number };

const short = (u: string) => decodeURIComponent(u.split('/').pop()?.split('?')[0] ?? u);
const Thumb = ({ url, size = 92, badge, onRemove, selected, ...rest }: { url: string; size?: number; badge?: string; onRemove?: () => void; selected?: boolean } & React.HTMLAttributes<HTMLDivElement>) => (
  <div {...rest} title={short(url)} style={{ position: 'relative', width: size, height: size, borderRadius: 8, overflow: 'hidden', border: selected ? '3px solid #4f46e5' : '1px solid var(--line, #e5e7eb)', background: '#fff', cursor: rest.draggable ? 'grab' : 'default', flex: '0 0 auto' }}>
    <img src={url} alt="" loading="lazy" style={{ width: '100%', height: '100%', objectFit: 'contain' }} />
    {badge && <span style={{ position: 'absolute', left: 4, top: 4, background: '#111827', color: '#fff', fontSize: 10, padding: '1px 5px', borderRadius: 4 }}>{badge}</span>}
    {selected && <span style={{ position: 'absolute', right: 4, bottom: 4, width: 20, height: 20, borderRadius: 10, background: '#4f46e5', color: '#fff', fontSize: 12, textAlign: 'center', lineHeight: '20px' }}>✓</span>}
    {onRemove && <button onClick={(e) => { e.stopPropagation(); onRemove(); }} title="Remove" style={{ position: 'absolute', right: 3, top: 3, width: 20, height: 20, borderRadius: 10, border: 0, background: 'rgba(0,0,0,.6)', color: '#fff', cursor: 'pointer', lineHeight: '18px' }}>×</button>}
  </div>
);

/** Arrange Shopify images per color by drag & drop and send ONLY the images to Target. */
export default function ImagesEditor({ productId }: { productId: string }) {
  const d = useLoad(() => get(`/api/products/${productId}/images`), [productId]);
  const { busy, run } = useAction();
  const [plan, setPlan] = useState<Record<string, string[]>>({});
  const [drag, setDrag] = useState<Drag | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [result, setResult] = useState<any>(null);
  const [sel, setSel] = useState<string[]>([]); // selected pool images, in click order
  const [pick, setPick] = useState<Record<string, string[]>>({}); // images picked in a color's order (to edit)
  const [studio, setStudio] = useState<{ color: string; urls: string[] } | null>(null);
  const [uploading, setUploading] = useState<{ color: string; items: UploadItem[] } | null>(null);
  const [sending, setSending] = useState<{ label: string; job: any } | null>(null); // background send to Target, polled for the progress bar
  const fileFor = useRef<string>('');
  const fileInput = useRef<HTMLInputElement>(null);
  const planRef = useRef(plan); planRef.current = plan;

  useEffect(() => {
    if (!d.data) return;
    const p: Record<string, string[]> = {};
    for (const c of d.data.colors) p[c.color] = c.plan ?? [];
    setPlan(p); setDirty(false);
  }, [d.data]);

  if (!d.data) return <Card><Loading /></Card>;
  const { pool, colors, colorOption } = d.data;

  const change = (fn: (p: Record<string, string[]>) => Record<string, string[]>) => { setPlan((p) => fn({ ...p })); setDirty(true); };
  const dropInto = (color: string, at: number) => {
    if (!drag) return;
    change((p) => {
      let list = [...(p[color] ?? [])];
      let pos = at;
      if (drag.from === color) { list.splice(drag.index, 1); if (drag.index < at) pos--; }
      else if (drag.from) p[drag.from] = (p[drag.from] ?? []).filter((_, i) => i !== drag.index);
      // images already in this color move to the drop spot instead of being added twice
      for (const u of drag.urls) { const i = list.indexOf(u); if (i >= 0) { list.splice(i, 1); if (i < pos) pos--; } }
      pos = Math.max(0, Math.min(pos, list.length));
      list = [...list.slice(0, pos), ...drag.urls, ...list.slice(pos)];
      p[color] = list;
      return p;
    });
    if (!drag.from) setSel([]);
    setDrag(null); setOver(null);
  };
  const addSelected = (color: string) => change((p) => ({ ...p, [color]: [...(p[color] ?? []).filter((u) => !sel.includes(u)), ...sel] }));
  const toggle = (u: string) => setSel((x) => (x.includes(u) ? x.filter((y) => y !== u) : [...x, u]));
  const togglePick = (color: string, u: string) => setPick((x) => { const l = x[color] ?? []; return { ...x, [color]: l.includes(u) ? l.filter((y) => y !== u) : [...l, u] }; });
  // put new Shopify images into a color's order (an edited image takes the place of its original) and save
  const applyNew = async (color: string, res: StudioResult[]) => {
    const next = { ...planRef.current };
    let list = [...(next[color] ?? [])];
    for (const r of res) {
      const i = r.from ? list.indexOf(r.from) : -1;
      if (i >= 0) list[i] = r.to; else list.push(r.to);
    }
    list = [...new Set(list)];
    next[color] = list;
    setPlan(next); setPick((x) => ({ ...x, [color]: [] }));
    await put(`/api/products/${productId}/images`, { plan: next });
    setDirty(false);
    d.reload(); // the new images also appear in the image pool
  };
  const addFiles = (color: string, files: FileList | null) => {
    const items = [...(files ?? [])].filter((f) => f.type.startsWith('image/')).map((f) => ({ name: f.name, blob: f as Blob }));
    if (items.length) setUploading({ color, items });
  };
  const addUrl = (color: string) => {
    const url = prompt('Image address (https://…) to save in Shopify Files and add to this color:');
    if (!url) return;
    run('add', async () => {
      const r = await post(`/api/products/${productId}/images/from-url`, { url, color });
      await applyNew(color, [{ from: null, to: r.url }]);
      return r;
    }, 'Image saved in Shopify Files and added to the order');
  };
  // read Target's current images (one color or all) and refresh "Now on Target"; nothing is sent
  const getFromTarget = (color?: string) => {
    if (dirty && !confirm('Your image order has unsaved changes. Save it first (Save image plan), or continue and lose them?')) return;
    return getFromTargetNow(color);
  };
  const getFromTargetNow = (color?: string) => run('tget', async () => {
    const r = await post(`/api/products/${productId}/images/refresh-target`, color ? { colors: [color] } : {});
    d.reload();
    if (r.failed?.length) throw new Error(`${r.refreshed} loaded · ${r.failed.length} failed: ${r.failed.slice(0, 3).join('; ')}`);
    return r;
  }, (r: any) => `Loaded ${r.refreshed} item(s) from Target`);
  const save = () => run('save', () => put(`/api/products/${productId}/images`, { plan }), 'Image plan saved').then(() => { setDirty(false); d.reload(); });
  const send = (only?: string) => run('send', async () => {
    if (dirty) await put(`/api/products/${productId}/images`, { plan });
    if (!confirm(`Send ONLY the images to Target${only ? ` for ${only}` : ' for every color'}? All other fields stay exactly as they are on Target.`)) return undefined as any;
    // the hub sends in the background; poll its progress so the page shows a bar + time left (no long hanging request)
    const label = only ? `Sending images for ${only}` : 'Sending images (all colors)';
    let job: any = (await post(`/api/products/${productId}/images/push`, only ? { colors: [only] } : {})).job;
    setSending({ label, job });
    while (!job?.finished) {
      await new Promise((res) => setTimeout(res, 1000));
      job = await get(`/api/products/${productId}/images/push-status`);
      if (!job) { setSending(null); throw new Error('The send was interrupted (the hub restarted). Check “get from Target”, then send again.'); }
      setSending({ label, job });
    }
    setSending(null);
    if (job.error) throw new Error(job.error);
    const r = job.result;
    setResult(r);
    if (!r.ok) throw new Error(`${r.failed} item(s) failed, see below`);
    return r;
  }, (r: any) => (r ? `Images sent for ${r.sent} item(s). Target will review the new version.` : 'Not sent')).then(() => { setDirty(false); d.reload(); });

  return (
    <div className="stack">
      <input ref={fileInput} type="file" accept="image/jpeg,image/png,image/webp,image/gif" multiple style={{ display: 'none' }}
        onChange={(e) => { addFiles(fileFor.current, e.target.files); e.target.value = ''; }} />
      {sending && <SendProgress label={sending.label} job={sending.job} />}
      {uploading && <UploadProgress url={`/api/products/${productId}/images/upload?color=${encodeURIComponent(uploading.color)}`} items={uploading.items}
        onClose={() => setUploading(null)}
        onDone={(rs) => { const ok = rs.filter((r) => r.ok && r.url).map((r) => ({ from: null, to: r.url! })); if (ok.length) applyNew(uploading.color, ok); }} />}
      {studio && <ImageStudio productId={productId} color={studio.color} urls={studio.urls} onClose={() => setStudio(null)}
        onFinished={(r) => applyNew(studio.color, r)} />}
      <Card title={`Images (${pool.length})`} actions={<>
        <span className="small muted">Click to select several, then drag them (or use “Add selected”)</span>
        {sel.length > 0 && <Btn size="sm" kind="ghost" onClick={() => setSel([])}>Unselect ({sel.length})</Btn>}
        <Btn size="sm" kind="ghost" onClick={() => setSel(pool)}>Select all</Btn>
        <Btn size="sm" kind="ghost" busy={d.loading} onClick={d.reload}>Reload from Shopify</Btn>
        <Btn size="sm" kind="ghost" busy={busy === 'tget'} title="Read every color's images from Target now and update “Now on Target”. Sends nothing to Target."
          onClick={() => getFromTarget()}>Get images from Target</Btn></>}>
        {d.data.reloadError && <div className="small warn" style={{ marginBottom: 6 }}>Could not reload from Shopify: {d.data.reloadError}</div>}
        <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
          {pool.map((u: string) => <Thumb key={u} url={u} selected={sel.includes(u)} badge={sel.includes(u) ? String(sel.indexOf(u) + 1) : (d.data.hubImages ?? []).includes(u) ? 'Edited' : undefined} draggable
            onClick={() => toggle(u)}
            onDragStart={() => setDrag({ urls: sel.includes(u) ? sel : [u], from: null, index: -1 })}
            onDragEnd={() => { setDrag(null); setOver(null); }} />)}
          {!pool.length && <span className="muted small">This product has no images in Shopify.</span>}
        </div>
      </Card>

      {colors.map((c: any) => {
        const list = plan[c.color] ?? [];
        return (
          <Card key={c.color} title={<>{c.color === '_all' ? 'All items' : <>{colorOption}: {c.color}</>} <span className="small muted">· {c.skus.length} SKU(s) · <b style={{ color: '#15803d' }}>{c.willGet ?? c.linkedCount} get images</b>{c.unlistedCount ? <> <span className="muted" title="Unlisted sizes get the images too and are unlisted again as soon as Target approves the update.">(incl. {c.unlistedCount} unlisted, stay unlisted)</span></> : ''}{c.skippedSkus?.length ? <> · <span style={{ color: '#b45309' }} title={c.skippedSkus.join('\n')}>{c.skippedSkus.length} skipped (Send OFF)</span></> : ''}</span></>}
            actions={<>
              <Btn size="sm" disabled={!list.length} title="Edit the picked images (or all of them) in the Image Studio; the result is saved in Shopify Files"
                onClick={() => setStudio({ color: c.color, urls: (pick[c.color] ?? []).filter((u) => list.includes(u)).length ? (pick[c.color] ?? []).filter((u) => list.includes(u)) : list })}>
                ✎ Edit {(pick[c.color] ?? []).filter((u) => list.includes(u)).length ? `selected (${(pick[c.color] ?? []).filter((u) => list.includes(u)).length})` : 'images'}</Btn>
              <Btn size="sm" busy={busy === 'add'} title="Upload images from your computer to Shopify Files and add them to this color" onClick={() => { fileFor.current = c.color; fileInput.current?.click(); }}>＋ Upload</Btn>
              <Btn size="sm" kind="ghost" busy={busy === 'add'} onClick={() => addUrl(c.color)}>＋ From URL</Btn>
              <Btn size="sm" disabled={!sel.length} onClick={() => { addSelected(c.color); setSel([]); }}>Add selected{sel.length ? ` (${sel.length})` : ''}</Btn>
              <Btn size="sm" kind="ghost" onClick={() => change((p) => ({ ...p, [c.color]: c.suggested }))}>Suggest</Btn>
              <Btn size="sm" kind="ghost" disabled={!list.length} onClick={() => change((p) => ({ ...p, [c.color]: [] }))}>Clear</Btn>
              <Btn size="sm" disabled={!list.length || !(c.willGet ?? c.linkedCount)} busy={busy === 'send'} onClick={() => send(c.color)}>Send this color</Btn>
            </>}>
            <div className="small muted" style={{ marginBottom: 6 }}>New order (1st = main image). Drag to reorder, × to remove, click to pick images to edit.{(pick[c.color] ?? []).length > 0 && <> · <a href="#" onClick={(e) => { e.preventDefault(); setPick((x) => ({ ...x, [c.color]: [] })); }}>unpick all</a></>}</div>
            <div
              className="row"
              onDragOver={(e) => { e.preventDefault(); setOver(c.color); }}
              onDragLeave={() => setOver(null)}
              onDrop={(e) => { e.preventDefault(); dropInto(c.color, list.length); }}
              style={{ flexWrap: 'wrap', gap: 8, minHeight: 104, padding: 6, borderRadius: 10, border: `2px dashed ${over === c.color ? '#4f46e5' : '#d1d5db'}`, background: over === c.color ? '#eef2ff' : 'transparent' }}>
              {list.map((u, i) => (
                <Thumb key={u + i} url={u} badge={i === 0 ? 'Main' : String(i + 1)} draggable selected={(pick[c.color] ?? []).includes(u)}
                  onClick={() => togglePick(c.color, u)}
                  onDragStart={(e) => { e.stopPropagation(); setDrag({ urls: [u], from: c.color, index: i }); }}
                  onDragEnd={() => { setDrag(null); setOver(null); }}
                  onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); setOver(c.color); }}
                  onDrop={(e) => { e.preventDefault(); e.stopPropagation(); dropInto(c.color, i); }}
                  onRemove={() => change((p) => ({ ...p, [c.color]: list.filter((_, j) => j !== i) }))} />
              ))}
              {!list.length && <span className="muted small" style={{ alignSelf: 'center' }}>Drop images here, or click “Suggest”.</span>}
            </div>
            <div className="small muted" style={{ margin: '10px 0 6px' }}>Now on Target · listed sizes ({c.liveCount ?? 0}) {c.onTargetFetchedAt ? `(loaded ${ago(c.onTargetFetchedAt)})` : ''}
              {c.linkedCount > 0 && <> · <a href="#" title="Read this color's images from Target now. Sends nothing to Target." onClick={(e) => { e.preventDefault(); getFromTarget(c.color); }}>{busy === 'tget' ? 'loading…' : '↻ get from Target'}</a></>}</div>
            <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
              {c.onTarget.map((u: string, i: number) => <Thumb key={u + i} url={u} size={64} badge={i === 0 ? 'Main' : undefined} />)}
              {!c.onTarget.length && <span className="muted small">{c.liveCount ? '—' : 'No listed sizes on Target for this color.'}</span>}
            </div>
            {c.unlistedCount > 0 && <>
              <div className="small" style={{ margin: '10px 0 6px', color: '#b45309' }} title={(c.unlistedSkus ?? []).join(', ')}>
                Unlisted on Target ({c.unlistedCount} size{c.unlistedCount > 1 ? 's' : ''}) · not live · they get the same images when you send, then are unlisted again after Target's review
              </div>
              <div className="row" style={{ flexWrap: 'wrap', gap: 6, opacity: 0.55 }}>
                {(c.onTargetUnlisted ?? []).map((u: string, i: number) => <Thumb key={u + i} url={u} size={56} badge={i === 0 ? 'Main' : undefined} />)}
                {!(c.onTargetUnlisted ?? []).length && <span className="muted small">—</span>}
              </div>
            </>}
          </Card>
        );
      })}

      <div className="row">
        <Btn busy={busy === 'save'} disabled={!dirty} onClick={save}>Save image plan</Btn>
        <Btn kind="primary" busy={busy === 'send'} onClick={() => send()}>Send images to Target (all colors)</Btn>
        <span className="small muted">Only the image fields change. Title, attributes and everything else stay as they are on Target.</span>
      </div>
      {result && (
        <Card title="Last send">
          <table className="table small"><tbody>
            {result.results.map((r: any, i: number) => <tr key={i}><td className="mono">{r.sku}</td><td>{r.color}</td><td className={r.action === 'failed' ? 'bad' : r.action === 'skipped' ? 'muted' : 'ok'}>{r.action}{r.count ? ` (${r.count})` : ''}</td><td className="muted">{r.reason ?? ''}</td></tr>)}
          </tbody></table>
        </Card>
      )}
    </div>
  );
}

/** Progress of a background "send images to Target": spinner, sizes done, bar, elapsed and estimated time left. */
function SendProgress({ label, job }: { label: string; job: any }) {
  const [, force] = useState(0);
  useEffect(() => { const t = setInterval(() => force((x) => x + 1), 1000); return () => clearInterval(t); }, []);
  const p = job?.progress ?? { total: 0, done: 0, sent: 0, failed: 0 };
  const elapsed = Math.max(0, (Date.now() - (job?.startedAt ?? Date.now())) / 1000);
  // before the first size finishes: about 1 second per size (2 Target calls each at 2/second, 4 sizes in parallel)
  const perItem = p.done ? elapsed / p.done : 1;
  const left = p.total ? Math.max(0, Math.round(perItem * (p.total - p.done))) : null;
  const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
  const fmt = (sec: number) => (sec >= 60 ? `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s` : `${Math.round(sec)}s`);
  return (
    <Card>
      <div className="row" style={{ gap: 10, alignItems: 'center' }}>
        <span className="spin" />
        <b>{label}</b>
        <span className="small muted">{p.total ? `${p.done} / ${p.total} sizes` : 'preparing…'}{p.failed ? ` · ${p.failed} failed` : ''}</span>
        <span className="small muted" style={{ marginLeft: 'auto' }}>{fmt(elapsed)} elapsed{left != null ? ` · about ${fmt(left)} left` : ''}</span>
      </div>
      <div style={{ height: 8, background: '#e5e7eb', borderRadius: 999, marginTop: 10, overflow: 'hidden' }}>
        <div style={{ width: `${pct}%`, height: '100%', background: '#4f46e5', transition: 'width .4s' }} />
      </div>
      {p.current && <div className="small muted" style={{ marginTop: 6 }}>Last done: {p.current}</div>}
    </Card>
  );
}
