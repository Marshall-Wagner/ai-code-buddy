import { deflateSync, inflateSync } from 'zlib';

/**
 * Just enough PNG to shrink screenshots: decodes 8-bit, non-interlaced images (gray, RGB, palette, with or
 * without alpha) and writes RGB. Screenshots from the browser, adb and Windows are all of that kind; anything
 * else is passed through as it is.
 */

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface Rgb {
  width: number;
  height: number;
  /** width * height * 3 bytes. */
  data: Uint8Array;
}

/** The size of a PNG from its header, without decoding it. */
export function pngSize(buf: Buffer): { width: number; height: number } | undefined {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(SIGNATURE) || buf.toString('latin1', 12, 16) !== 'IHDR') return undefined;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** Decodes a PNG to RGB (transparent parts on white); undefined for kinds it does not handle. */
export function decodePng(buf: Buffer): Rgb | undefined {
  if (!pngSize(buf)) return undefined;
  let width = 0;
  let height = 0;
  let depth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Buffer | undefined;
  let alphaTable: Buffer | undefined;
  const idat: Buffer[] = [];
  for (let at = 8; at + 8 <= buf.length; ) {
    const len = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    const body = buf.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      depth = body[8];
      colorType = body[9];
      interlace = body[12];
    } else if (type === 'PLTE') palette = body;
    else if (type === 'tRNS') alphaTable = body;
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[colorType];
  if (!channels || depth !== 8 || interlace !== 0 || !width || !height || (colorType === 3 && !palette)) return undefined;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat));
  } catch {
    return undefined;
  }
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) return undefined;
  const px = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = y * stride;
    const up = out - stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? px[out + x - channels] : 0;
      const b = y > 0 ? px[up + x] : 0;
      const c = x >= channels && y > 0 ? px[up + x - channels] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) v += paeth(a, b, c);
      px[out + x] = v & 255;
    }
  }
  const data = new Uint8Array(width * height * 3);
  for (let i = 0, o = 0; i < width * height; i++, o += 3) {
    let r: number;
    let g: number;
    let b: number;
    let alpha = 255;
    const p = i * channels;
    if (colorType === 0 || colorType === 4) {
      r = g = b = px[p];
      if (colorType === 4) alpha = px[p + 1];
    } else if (colorType === 3) {
      const idx = px[p];
      r = palette![idx * 3] ?? 0;
      g = palette![idx * 3 + 1] ?? 0;
      b = palette![idx * 3 + 2] ?? 0;
      if (alphaTable && idx < alphaTable.length) alpha = alphaTable[idx];
    } else {
      r = px[p];
      g = px[p + 1];
      b = px[p + 2];
      if (colorType === 6) alpha = px[p + 3];
    }
    if (alpha < 255) {
      // On white, like a page background.
      r = Math.round((r * alpha + 255 * (255 - alpha)) / 255);
      g = Math.round((g * alpha + 255 * (255 - alpha)) / 255);
      b = Math.round((b * alpha + 255 * (255 - alpha)) / 255);
    }
    data[o] = r;
    data[o + 1] = g;
    data[o + 2] = b;
  }
  return { width, height, data };
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Shrinks so that the longer side is at most `maxSide` (averaging the pixels each new pixel covers). */
export function scaleRgb(img: Rgb, maxSide: number): Rgb {
  const scale = maxSide / Math.max(img.width, img.height);
  if (scale >= 1) return img;
  const width = Math.max(1, Math.round(img.width * scale));
  const height = Math.max(1, Math.round(img.height * scale));
  const data = new Uint8Array(width * height * 3);
  for (let ty = 0; ty < height; ty++) {
    const y0 = Math.floor((ty * img.height) / height);
    const y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * img.height) / height));
    for (let tx = 0; tx < width; tx++) {
      const x0 = Math.floor((tx * img.width) / width);
      const x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * img.width) / width));
      let r = 0;
      let g = 0;
      let b = 0;
      for (let y = y0; y < y1; y++) {
        let p = (y * img.width + x0) * 3;
        for (let x = x0; x < x1; x++, p += 3) {
          r += img.data[p];
          g += img.data[p + 1];
          b += img.data[p + 2];
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      const o = (ty * width + tx) * 3;
      data[o] = Math.round(r / n);
      data[o + 1] = Math.round(g / n);
      data[o + 2] = Math.round(b / n);
    }
  }
  return { width, height, data };
}

/** Writes an RGB PNG (each row with the filter that suits it best). */
export function encodePng(img: Rgb): Buffer {
  const stride = img.width * 3;
  const raw = Buffer.alloc((stride + 1) * img.height);
  const candidates = [0, 1, 2, 4].map(() => Buffer.alloc(stride));
  for (let y = 0; y < img.height; y++) {
    const row = img.data.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? img.data.subarray((y - 1) * stride, y * stride) : undefined;
    let best = 0;
    let bestSum = Infinity;
    [0, 1, 2, 4].forEach((filter, k) => {
      const out = candidates[k];
      let sum = 0;
      for (let x = 0; x < stride; x++) {
        const a = x >= 3 ? row[x - 3] : 0;
        const b = prev ? prev[x] : 0;
        const c = prev && x >= 3 ? prev[x - 3] : 0;
        const v = (row[x] - (filter === 1 ? a : filter === 2 ? b : filter === 4 ? paeth(a, b, c) : 0)) & 255;
        out[x] = v;
        sum += v < 128 ? v : 256 - v;
      }
      if (sum < bestSum) {
        bestSum = sum;
        best = k;
      }
    });
    raw[y * (stride + 1)] = [0, 1, 2, 4][best];
    candidates[best].copy(raw, y * (stride + 1) + 1);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(img.width, 0);
  header.writeUInt32BE(img.height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // RGB
  return Buffer.concat([SIGNATURE, chunk('IHDR', header), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

function chunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, crc]);
}

let crcTable: Uint32Array | undefined;

function crc32(buf: Buffer): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (const byte of buf) c = crcTable[(c ^ byte) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A screenshot as images for the model (at most `maxSide` pixels long) and for the chat (a small thumbnail). */
export function screenshotImages(png: Buffer, name: string, maxSide = 1280, thumbSide = 360): { name: string; dataUrl: string; thumb: string } {
  const decoded = decodePng(png);
  if (!decoded) {
    // A kind of PNG this does not decode: sent as it is.
    const url = `data:image/png;base64,${png.toString('base64')}`;
    return { name, dataUrl: url, thumb: url };
  }
  const forModel = scaleRgb(decoded, maxSide);
  const big = forModel === decoded && png.length < 1_500_000 ? png : encodePng(forModel);
  const thumb = encodePng(scaleRgb(forModel, thumbSide));
  return { name, dataUrl: `data:image/png;base64,${big.toString('base64')}`, thumb: `data:image/png;base64,${thumb.toString('base64')}` };
}
