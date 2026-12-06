import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { Btn, Field, Modal } from './ui';

/** One finished image: `from` = the image it replaces (its URL), or null for an image added in the studio. */
export type StudioResult = { from: string | null; to: string };

const PRESETS: { label: string; hint: string; w: number; h: number; photo?: boolean }[] = [
  { label: 'Same as photo', hint: 'No resizing or padding', w: 0, h: 0, photo: true },
  { label: '800 × 1000', hint: '4:5 · DTC / Nordstrom', w: 800, h: 1000 },
  { label: '1200 × 1500', hint: '4:5 · High-res', w: 1200, h: 1500 },
  { label: '2640 × 4000', hint: 'Menina hi-res', w: 2640, h: 4000 },
  { label: '1000 × 1000', hint: '1:1 · Square', w: 1000, h: 1000 },
  { label: '1080 × 1440', hint: '3:4 · Shopify', w: 1080, h: 1440 },
];
const short = (u: string) => decodeURIComponent(u.split('/').pop()?.split('?')[0] ?? u);
const SIZE_KEY = 'hub.studio.size';

/**
 * 1) pick the canvas size, 2) edit in the Image Studio (full screen), 3) "Done" uploads each edited image to Shopify Files (the product's own photos in Shopify are not changed).
 * Nothing goes to Target here: the new images are put in the image order, and you send them with "Send this color".
 */
export default function ImageStudio({ productId, color, urls, onClose, onFinished }: {
  productId: string; color: string; urls: string[]; onClose: () => void; onFinished: (r: StudioResult[]) => void;
}) {
  const saved = (() => { try { return JSON.parse(localStorage.getItem(SIZE_KEY) ?? 'null'); } catch { return null; } })();
  const [step, setStep] = useState<'size' | 'edit' | 'upload'>('size');
  const [size, setSize] = useState<{ w: number; h: number; photo: boolean }>(saved ?? { w: 800, h: 1000, photo: false });
  const [format, setFormat] = useState<'jpeg' | 'png'>(saved?.format ?? 'jpeg');
  const [log, setLog] = useState<{ name: string; state: string; error?: string }[]>([]);
  const frame = useRef<HTMLIFrameElement>(null);

  // messages from the studio
  useEffect(() => {
    if (step !== 'edit') return;
    const onMsg = async (ev: MessageEvent) => {
      if (ev.origin !== location.origin || ev.source !== frame.current?.contentWindow || !ev.data?.type) return;
      if (ev.data.type === 'studio:ready') {
        frame.current!.contentWindow!.postMessage({
          type: 'hub:load', w: size.w || 800, h: size.h || 1000, photo: size.photo, format, quality: 95,
          items: urls.map((u) => ({ key: u, name: short(u), src: `/api/images/proxy?url=${encodeURIComponent(u)}` })),
        }, location.origin);
      } else if (ev.data.type === 'studio:cancel') {
        if (confirm('Close the editor without saving your edits?')) onClose();
      } else if (ev.data.type === 'studio:done') {
        upload(ev.data.results as any[]);
      }
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, [step]); // eslint-disable-line react-hooks/exhaustive-deps

  const upload = async (results: { key: string | null; name?: string; blob?: Blob; unchanged?: boolean }[]) => {
    setStep('upload');
    const todo = results.filter((r) => !r.unchanged && r.blob);
    const rows = todo.map((r) => ({ name: r.name ?? 'image', state: 'waiting' }));
    setLog(rows);
    const out: StudioResult[] = [];
    if (todo.length) {
      // every image goes up in ONE request; the hub sends them to Shopify in parallel
      setLog((l) => l.map((x) => ({ ...x, state: 'uploading to Shopify Files…' })));
      try {
        const form = new FormData();
        for (const r of todo) form.append('file', new File([r.blob!], r.name ?? 'image.jpg', { type: r.blob!.type || 'image/jpeg' }));
        const res = await api<any>(`/api/products/${productId}/images/upload?color=${encodeURIComponent(color)}`, { method: 'POST', form });
        const rs: any[] = res.results ?? [];
        rs.forEach((x, i) => { if (x.ok && x.url) out.push({ from: todo[i].key, to: x.url }); });
        setLog((l) => l.map((x, i) => (rs[i]?.ok ? { ...x, state: 'done' } : { ...x, state: 'failed', error: rs[i]?.error ?? 'not uploaded' })));
      } catch (e: any) {
        setLog((l) => l.map((x) => ({ ...x, state: 'failed', error: e.message ?? String(e) })));
      }
    }
    if (out.length) onFinished(out);
    if (!todo.length) { onClose(); return; }
  };

  const start = () => {
    try { localStorage.setItem(SIZE_KEY, JSON.stringify({ ...size, format })); } catch { /* ignore */ }
    setStep('edit');
  };

  if (step === 'size') {
    const on = (p: typeof PRESETS[number]) => (p.photo ? size.photo : !size.photo && size.w === p.w && size.h === p.h);
    return (
      <Modal title={`Edit ${urls.length} image(s) · ${color === '_all' ? 'all items' : color}`} onClose={onClose}>
        <div className="stack">
          <div className="small muted">Choose the canvas size every image will get. The edited images are saved in Shopify Files (your product photos in Shopify are not changed) and replace the originals in this image order. Nothing is sent to Target until you press “Send”.</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 8 }}>
            {PRESETS.map((p) => (
              <button key={p.label} type="button" className="btn" onClick={() => setSize(p.photo ? { ...size, photo: true } : { w: p.w, h: p.h, photo: false })}
                style={{ flexDirection: 'column', alignItems: 'flex-start', padding: 10, height: 'auto', border: on(p) ? '2px solid #4f46e5' : undefined, background: on(p) ? '#eef2ff' : undefined }}>
                <b>{p.label}</b><span className="small muted">{p.hint}</span>
              </button>
            ))}
          </div>
          {!size.photo && (
            <div className="row" style={{ gap: 8 }}>
              <Field label="Width (px)"><input type="number" min={100} max={8000} value={size.w} onChange={(e) => setSize({ ...size, w: Number(e.target.value) || 0 })} /></Field>
              <Field label="Height (px)"><input type="number" min={100} max={8000} value={size.h} onChange={(e) => setSize({ ...size, h: Number(e.target.value) || 0 })} /></Field>
            </div>
          )}
          <Field label="Save as" hint="JPEG keeps the file small (Shopify and Target both accept it). PNG keeps every pixel but is much larger.">
            <select value={format} onChange={(e) => setFormat(e.target.value as any)}>
              <option value="jpeg">JPEG · quality 95 (recommended)</option>
              <option value="png">PNG · lossless</option>
            </select>
          </Field>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            {urls.map((u) => <img key={u} src={u} alt="" style={{ width: 56, height: 56, objectFit: 'contain', border: '1px solid #e5e7eb', borderRadius: 6, background: '#fff' }} />)}
          </div>
          <div className="row"><Btn kind="primary" disabled={!size.photo && (size.w < 100 || size.h < 100)} onClick={start}>Open the editor</Btn><Btn kind="ghost" onClick={onClose}>Cancel</Btn></div>
        </div>
      </Modal>
    );
  }

  if (step === 'upload') {
    const finished = log.every((l) => l.state === 'done' || l.state === 'failed');
    return (
      <Modal title="Uploading to Shopify Files" onClose={() => finished && onClose()}>
        <table className="table small"><tbody>
          {log.map((l, i) => <tr key={i}><td>{l.name}</td><td className={l.state === 'failed' ? 'bad' : l.state === 'done' ? 'ok' : 'muted'}>{l.state}{l.error ? ` · ${l.error}` : ''}</td></tr>)}
        </tbody></table>
        <div className="small muted" style={{ margin: '8px 0' }}>Uploaded images are saved in Shopify Files (Content › Files), not on the product, and put into this color’s image order. Then press “Send this color” to send them to Target.</div>
        <Btn kind="primary" disabled={!finished} onClick={onClose}>{finished ? 'Close' : 'Uploading…'}</Btn>
      </Modal>
    );
  }

  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 1000, background: '#fff', display: 'flex', flexDirection: 'column' }}>
      <iframe ref={frame} title="Image Studio" src="/image-studio.html?hub=1" style={{ border: 0, flex: 1, width: '100%' }} />
    </div>
  );
}
