import { useEffect, useState } from 'react';
import { get } from '../lib/api';

/** Runs a background job started by `start()` (which returns { job }) and polls it until it is finished. */
export function useJob() {
  const [job, setJob] = useState<any>(null);
  const runJob = async (start: () => Promise<any>, label: string) => {
    let j = (await start())?.job;
    if (!j) throw new Error('The hub did not start the job');
    setJob({ ...j, label });
    try {
      while (!j.finished) {
        await new Promise((r) => setTimeout(r, 1000));
        const n = await get(`/api/jobs/${j.id}`);
        if (!n) throw new Error('The send was interrupted (the hub restarted). Check the status, then send again.');
        j = n;
        setJob({ ...j, label });
      }
    } finally { setJob(null); }
    if (j.error) throw new Error(j.error);
    return j.result;
  };
  return { job, runJob };
}

/** Floating progress card: spinner, items done, bar, elapsed and estimated time left. */
export function JobProgress({ job }: { job: any }) {
  const [, force] = useState(0);
  useEffect(() => { const t = setInterval(() => force((x) => x + 1), 1000); return () => clearInterval(t); }, []);
  if (!job) return null;
  const p = job.progress ?? { done: 0, total: 0 };
  const elapsed = Math.max(0, (Date.now() - (job.startedAt ?? Date.now())) / 1000);
  // before the first item finishes: about 1.5 seconds per SKU (Target allows 2 calls per second)
  const per = p.done ? elapsed / p.done : 1.5;
  const left = p.total ? Math.max(0, Math.round(per * (p.total - p.done))) : null;
  const pct = p.total ? Math.min(100, Math.round((p.done / p.total) * 100)) : 0;
  const fmt = (s: number) => (s >= 60 ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s` : `${Math.round(s)}s`);
  return (
    <div style={{ position: 'fixed', right: 20, bottom: 20, zIndex: 1000, width: 360, background: '#fff', border: '1px solid #e5e7eb', borderRadius: 12, boxShadow: '0 10px 30px rgba(0,0,0,.15)', padding: 14 }}>
      <div className="row" style={{ gap: 10, alignItems: 'center' }}>
        <span className="spin" />
        <b>{job.label ?? 'Working…'}</b>
      </div>
      <div className="small muted" style={{ marginTop: 6 }}>
        {p.total ? `${p.done} / ${p.total} SKUs` : 'preparing…'} · {fmt(elapsed)} elapsed{left != null ? ` · about ${fmt(left)} left` : ''}
      </div>
      <div style={{ height: 8, background: '#e5e7eb', borderRadius: 999, marginTop: 8, overflow: 'hidden' }}>
        <div style={{ width: `${pct}%`, height: '100%', background: '#4f46e5', transition: 'width .4s' }} />
      </div>
      {p.last && <div className="small muted" style={{ marginTop: 6 }}>Last done: {p.last}</div>}
    </div>
  );
}
