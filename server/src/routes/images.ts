import type { FastifyInstance } from 'fastify';
import { imageEditor, pushImages, saveImagePlan } from '../services/images.js';
import { addProductImageFromUrl, proxyImage, uploadProductImage } from '../services/shopifyMedia.js';

export default async function (app: FastifyInstance) {
  app.get('/api/products/:id/images', async (req) => imageEditor((req.params as any).id));
  app.put('/api/products/:id/images', async (req) => saveImagePlan((req.params as any).id, ((req.body ?? {}) as any).plan));
  app.post('/api/products/:id/images/push', async (req) => pushImages((req.params as any).id, ((req.body ?? {}) as any)));
  /** Upload one image file (edited in the Image Studio or picked from the computer) to the product in Shopify. ?color= picks the color's product in a style group. */
  app.post('/api/products/:id/images/upload', async (req) => {
    const file = await req.file();
    if (!file) throw Object.assign(new Error('No image file'), { statusCode: 400 });
    const data = await file.toBuffer();
    const q = req.query as any;
    return uploadProductImage((req.params as any).id, { color: q.color ? String(q.color) : undefined, filename: file.filename || 'image.jpg', mimeType: file.mimetype, data });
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
