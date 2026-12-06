import { useEffect, useMemo, useState } from 'react';
import { ApiError } from '../lib/api';
import { Btn, Modal } from './ui';

export type UploadItem = { name: string; blob: Blob };
export type UploadOutcome = { name: string; ok: boolean; url?: string; error?: string };
type Phase = 'send' | 'shopify' | 'done';

/** POST a form with upload progress (fetch cannot report it). */
function postWithProgress(url: string, form: FormData, onSent: (frac: number) => void): Promise<any> {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', url);
    x.withCredentials = true;
    x.upload.onprogress = (e) => { if (e.lengthComputable) onSent(e.loaded / e.total); };
    x.upload.onload = () => onSent(1);
    x.onload = () => {
      let data: any = null;
      try { data = JSON.parse(x.responseText); } catch { /* not json */ }
      if (x.status >= 200 && x.status < 300) resolve(data);
      else reject(new ApiError(data?.error ?? `Upload failed (${x.status})`, x.status, data?.details));
    };
    x.onerror = () => reject(new Error('Network error while uploading'));
    x.send(form);
  });
}

const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/**
 * Uploads the images to Shopify Files through the hub and shows what is happening:
 * a progress bar (real while sending, estimated while Shopify processes), elapsed time, time left, and each image's state.
 */
export default function UploadProgress({ url, items, onDone, onClose }: {
  url: string; items: UploadItem[]; onDone: (r: UploadOutcome[]) => void; onClose: () => void;
}) {
  const [phase, setPhase] = useState<Phase>('send');
  const [sent, setSent] = useState(0);
  const [results, setResults] = useState<UploadOutcome[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const [started] = useState(Date.now());
  const [shopifyStart, setShopifyStart] = useState<number | null>(null);
  const previews = useMemo(() => items.map((i) => URL.createObjectURL(i.blob)), [items]);
  useEffect(() => () => previews.forEach((u) => URL.revokeObjectURL(u)), [previews]);

  const mb = items.reduce((n, i) => n + i.blob.size, 0) / 1048576;
  // Shopify needs a few seconds to process images (they are processed at the same time)
  const shopifyEst = 4 + 1.2 * items.length + 0.4 * mb;

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 250);
    const form = new FormData();
    for (const i of items) form.append('file', new File([i.blob], i.name, { type: i.blob.type || 'image/jpeg' }));
    postWithProgress(url, form, (f) => { setSent(f); if (f >= 1) { setPhase('shopify'); setShopifyStart((s) => s ?? Date.now()); } })
      .then((res) => {
        const rs: UploadOutcome[] = (res?.results ?? []).map((r: any, k: number) => ({ name: r.name ?? items[k]?.name, ok: !!r.ok && !!r.url, url: r.url, error: r.error }));
        setResults(rs); setPhase('done'); onDone(rs);
      })
      .catch((e) => { setError(e.message ?? String(e)); setPhase('done'); })
      .finally(() => clearInterval(t));
    return () => clearInterval(t);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const elapsed = (now - started) / 1000;
  const inShopify = shopifyStart ? (now - shopifyStart) / 1000 : 0;
  // bar: sending = 0–45 %, Shopify = 45–97 % (estimated, slows down near the end), done = 100 %
  const pct = phase === 'done' ? 100
    : phase === 'send' ? Math.round(sent * 45)
    : Math.round(45 + 52 * (1 - Math.exp(-inShopify / Math.max(2, shopifyEst / 2))));
  const left = phase === 'send'
    ? (sent > 0.02 ? (elapsed / sent) * (1 - sent) : null) ?? null
    : phase === 'shopify' ? Math.max(1, shopifyEst - inShopify) : 0;
  const okCount = results?.filter((r) => r.ok).length ?? 0;
  const finished = phase === 'done';

  return (
    <Modal title={finished ? (error ? 'Upload failed' : `Uploaded ${okCount} of ${items.length} image(s)`) : `Uploading ${items.length} image(s) to Shopify Files`} onClose={() => finished && onClose()}>
      <div className="stack">
        <div className="row" style={{ gap: 10, alignItems: 'center' }}>
          {!finished && <span className="spin" />}
          <b>{phase === 'send' ? `Sending to the hub… ${Math.round(sent * 100)}%` : phase === 'shopify' ? 'Shopify is processing the images…' : error ? 'Something went wrong' : 'Done'}</b>
          <span className="small muted" style={{ marginLeft: 'auto' }}>
            {mmss(elapsed)} elapsed{!finished && left != null ? ` · about ${Math.ceil(left)}s left` : ''} · {mb.toFixed(1)} MB
          </span>
        </div>
        <div style={{ height: 8, borderRadius: 999, background: '#e5e7eb', overflow: 'hidden' }}>
          <div style={{ width: `${pct}%`, height: '100%', background: error ? '#dc2626' : finished ? '#16a34a' : '#4f46e5', transition: 'width .3s ease' }} />
        </div>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          {items.map((it, k) => {
            const r = results?.[k];
            const state = error ? 'failed' : r ? (r.ok ? 'done' : 'failed') : 'busy';
            return (
              <div key={k} title={r?.error ?? it.name} style={{ width: 84 }}>
                <div style={{ position: 'relative', width: 84, height: 84, borderRadius: 8, overflow: 'hidden', border: '1px solid #e5e7eb', background: '#fff' }}>
                  <img src={previews[k]} alt="" style={{ width: '100%', height: '100%', objectFit: 'contain', opacity: state === 'busy' ? 0.55 : 1 }} />
                  <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    {state === 'busy' && <span className="spin" />}
                    {state === 'done' && <span style={{ width: 24, height: 24, borderRadius: 12, background: '#16a34a', color: '#fff', textAlign: 'center', lineHeight: '24px' }}>✓</span>}
                    {state === 'failed' && <span style={{ width: 24, height: 24, borderRadius: 12, background: '#dc2626', color: '#fff', textAlign: 'center', lineHeight: '24px' }}>!</span>}
                  </div>
                </div>
                <div className="small muted" style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{it.name}</div>
              </div>
            );
          })}
        </div>
        {error && <div className="small bad">{error}</div>}
        {results?.filter((r) => !r.ok).map((r, k) => <div key={k} className="small bad">{r.name}: {r.error}</div>)}
        <div className="small muted">Images are saved in Shopify Files (Content › Files), not on the product, and put into this color’s image order. Then press “Send this color” to send them to Target.</div>
        <div><Btn kind="primary" disabled={!finished} onClick={onClose}>{finished ? 'Close' : 'Uploading… please keep this page open'}</Btn></div>
      </div>
    </Modal>
  );
}
