import {createHash} from 'node:crypto';

export const SIZES = {'512x512': 4, '1024x1024': 10, '1792x1024': 15} as const;
export type Size = keyof typeof SIZES;

export type GeneratedImage = {image_id: string; prompt: string; size: Size; mime_type: 'image/svg+xml'; seed: number; data_url: string};

export function renderImage(prompt: string, size: Size): GeneratedImage {
  const hash = createHash('sha256').update(`${size}\n${prompt}`).digest();
  const [width, height] = size.split('x').map(Number) as [number, number];
  const hue = (i: number) => Math.round((hash[i]! / 255) * 360);
  const circles = Array.from({length: 6}, (_, i) => {
    const b = hash.subarray(4 + i * 4, 8 + i * 4);
    return `<circle cx="${Math.round((b[0]! / 255) * width)}" cy="${Math.round((b[1]! / 255) * height)}" r="${Math.round(((b[2]! / 255) * Math.min(width, height)) / 3) + 20}" fill="hsl(${hue(5 + i)},70%,60%)" fill-opacity="0.55"/>`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue(0)},60%,35%)"/><stop offset="1" stop-color="hsl(${hue(1)},60%,75%)"/></linearGradient></defs><rect width="${width}" height="${height}" fill="url(#g)"/>${circles}</svg>`;
  return {
    image_id: `img_${hash.toString('hex').slice(0, 16)}`,
    prompt,
    size,
    mime_type: 'image/svg+xml',
    seed: hash.readUInt32BE(0),
    data_url: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`,
  };
}
