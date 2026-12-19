import type { FastifyInstance } from 'fastify';
import { auditImageColors, fixImageColors, imageEditor, pushImages, refreshFromTarget, saveImagePlan, type PushProgress } from '../services/images.js';
import { addProductImageFromUrl, proxyImage, uploadProductImages, type UploadFile } from '../services/shopifyMedia.js';

type PushJob = { startedAt: number; finishedAt?: number; progress: PushProgress; finished: boolean; result?: any; error?: string };
const pushJobs = new Map<string, PushJob>();

export default async function (app: FastifyInstance) {
  app.get('/api/products/:id/images', async (req) => imageEditor((req.params as any).id));
  /** Products whose Target photos are mixed between colors (read-only). */
  app.get('/api/images/color-audit', async () => auditImageColors());
  /** Send each color only its own photos for the chosen products; background job with progress + time left. */
  app.post('/api/images/color-fix', async (req) => {
    const ids: string[] = (((req.body ?? {}) as any).productIds ?? []).map(String);
    if (!ids.length) throw Object.assign(new Error('Choose at least one product'), { statusCode: 400 });
    const { startJob } = await import('../services/jobs.js');
    return { job: startJob('image-colors', 'Fixing photo colors on Target', (progress) => fixImageColors(ids, progress)) };
  });
  app.put('/api/products/:id/images', async (req) => saveImagePlan((req.params as any).id, ((req.body ?? {}) as any).plan));
  /** Read the images Target has now (all colors, or ?colors), so "Now on Target" is up to date. Sends nothing. */
  app.post('/api/products/:id/images/refresh-target', async (req) => refreshFromTarget((req.params as any).id, ((req.body ?? {}) as any)));
  // Sending runs in the background; the page polls /push-status for the progress bar (no browser timeouts / 502).
  app.post('/api/products/:id/images/push', async (req) => {
    const id = (req.params as any).id; const body = ((req.body ?? {}) as any);
    const running = pushJobs.get(id);
    if (running && !running.finished) return { started: false, running: true, job: running };
    const job: PushJob = { startedAt: Date.now(), progress: { total: 0, done: 0, sent: 0, failed: 0 }, finished: false };
    pushJobs.set(id, job);
    pushImages(id, body, (p) => { job.progress = p; })
      .then(async (r) => {
        job.result = r;
        // re-read the sizes that got images so the hub's stored values match Target
        const { db, schema } = await import('../db/index.js'); const { inArray } = await import('drizzle-orm');
        const skus = (r.results ?? []).filter((x: any) => /sent/.test(x.action)).map((x: any) => x.sku).filter(Boolean);
        if (skus.length) { const vs = await db.select({ id: schema.variants.id }).from(schema.variants).where(inArray(schema.variants.sku, skus)); (await import('../services/targetSync.js')).syncAfterSend(vs.map((v) => v.id)); }
      })
      .catch((e) => { job.error = e?.message ?? String(e); })
      .finally(() => { job.finished = true; job.finishedAt = Date.now(); });
    return { started: true, job };
  });
  app.get('/api/products/:id/images/push-status', async (req) => pushJobs.get((req.params as any).id) ?? null);
  /** Upload image files (several at once, sent to Shopify in parallel) to the product in Shopify. ?color= picks the color's product in a style group. */
  app.post('/api/products/:id/images/upload', async (req) => {
    const files: UploadFile[] = [];
    for await (const part of req.files()) files.push({ filename: part.filename || 'image.jpg', mimeType: part.mimetype, data: await part.toBuffer() });
    if (!files.length) throw Object.assign(new Error('No image file'), { statusCode: 400 });
    const q = req.query as any;
    return uploadProductImages((req.params as any).id, files, { color: q.color ? String(q.color) : undefined });
  });
  /** Add an image to the product in Shopify from a web address. */
  app.post('/api/products/:id/images/from-url', async (req) => {
    const b = (req.body ?? {}) as any;
    return addProductImageFromUrl((req.params as any).id, { color: b.color ? String(b.color) : undefined, url: String(b.url ?? '') });
  });
  /** Shopify/Target image through the hub, so the Image Studio canvas can edit and export it. */
  app.get('/api/images/proxy', async (req, reply) => {
    const { type, buf } = await proxyImage(String((req.query as any).url ?? ''));
    reply.header('content-type', type).header('cache-control', 'private, max-age=600');
    return reply.send(buf);
  });
}
