/**
 * Split a product's Shopify photos by color, the way they are arranged in Shopify:
 * each color's variant photo starts that color's block, and the photos after it (up to the next color's
 * variant photo) belong to that color. Size charts / size guides are shared: added once, last, to every color.
 * Photos before the first color block are shared too (shown after the color's own photos).
 *
 * Used when a product has NO image order saved in the Images tab. Before this, every color got ALL photos
 * of the product (e.g. Isa Black showed the tan photos too).
 */
const key = (u: string) => String(u).split('?')[0];
export const isSizeChart = (u: string) => /size[\s_-]*(chart|guide)|sizechart|sizeguide/i.test(decodeURIComponent(key(u).split('/').pop() ?? ''));

export type ColorSplit = { byColor: Record<string, string[]>; ok: boolean; reason?: string };

export function splitImagesByColor(images: string[], variants: { color: string; imageUrl?: string | null }[]): ColorSplit {
  const pool = [...new Map(images.filter(Boolean).map((u) => [key(u), u])).values()];
  const colors = [...new Set(variants.map((v) => v.color).filter(Boolean))];
  if (colors.length < 2) return { byColor: {}, ok: false, reason: 'one color only' };
  // first photo of each color (from its variants)
  const startOf = new Map<string, number>();
  for (const c of colors) {
    const img = variants.find((v) => v.color === c && v.imageUrl)?.imageUrl;
    const i = img ? pool.findIndex((u) => key(u) === key(img)) : -1;
    if (i >= 0) startOf.set(c, i);
  }
  const missing = colors.filter((c) => !startOf.has(c));
  if (missing.length) return { byColor: {}, ok: false, reason: `no variant photo in Shopify for ${missing.join(', ')}` };
  const starts = [...startOf.entries()].sort((a, b) => a[1] - b[1]);
  if (new Set(starts.map((s) => s[1])).size !== starts.length) return { byColor: {}, ok: false, reason: 'two colors use the same variant photo in Shopify' };
  const charts = pool.filter(isSizeChart);
  const lead = pool.slice(0, starts[0][1]).filter((u) => !isSizeChart(u));
  const byColor: Record<string, string[]> = {};
  starts.forEach(([c, s], k) => {
    const end = k + 1 < starts.length ? starts[k + 1][1] : pool.length;
    const own = pool.slice(s, end).filter((u) => !isSizeChart(u));
    byColor[c] = [...own, ...lead, ...charts];
  });
  return { byColor, ok: true };
}
