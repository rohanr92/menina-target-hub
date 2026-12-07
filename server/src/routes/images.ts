import type { FastifyInstance } from 'fastify';
import { imageEditor, pushImages, refreshFromTarget, saveImagePlan } from '../services/images.js';
import { addProductImageFromUrl, proxyImage, uploadProductImages, type UploadFile } from '../services/shopifyMedia.js';

export default async function (app: FastifyInstance) {
  app.get('/api/products/:id/images', async (req) => imageEditor((req.params as any).id));
  app.put('/api/products/:id/images', async (req) => saveImagePlan((req.params as any).id, ((req.body ?? {}) as any).plan));
  /** Read the images Target has now (all colors, or ?colors), so "Now on Target" is up to date. Sends nothing. */
  app.post('/api/products/:id/images/refresh-target', async (req) => refreshFromTarget((req.params as any).id, ((req.body ?? {}) as any)));
  app.post('/api/products/:id/images/push', async (req) => pushImages((req.params as any).id, ((req.body ?? {}) as any)));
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
