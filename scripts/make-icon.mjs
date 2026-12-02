// Generates the app / tray icons (no external tools, no network):
//   build/icon.ico (16..256, used by electron-builder for the exe & installer)
//   build/icon.png (256)
//   build/tray.png (16) + build/tray@2x.png (32)  -> copied to out/main by build-main.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import { deflateSync, crc32 } from 'node:zlib';

const ACCENT = [0x6b, 0x3f, 0xa0];

function png(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// shape in unit coordinates (0..1): returns [r,g,b,a] or null
function sample(u, v) {
  const inRound = (x0, y0, x1, y1, r) => {
    if (u < x0 || u > x1 || v < y0 || v > y1) return false;
    const cx = Math.min(Math.max(u, x0 + r), x1 - r);
    const cy = Math.min(Math.max(v, y0 + r), y1 - r);
    return (u - cx) ** 2 + (v - cy) ** 2 <= r * r;
  };
  // white page with folded corner, on an accent rounded square
  const inPage = inRound(0.24, 0.17, 0.76, 0.83, 0.05) && !(u > 0.62 && v < 0.17 + (u - 0.62));
  if (inPage) {
    // text lines
    for (const ly of [0.36, 0.48, 0.6, 0.72]) {
      const x1 = ly === 0.72 ? 0.56 : 0.66;
      if (v > ly - 0.028 && v < ly + 0.028 && u > 0.33 && u < x1) return [...ACCENT, 255];
    }
    return [255, 255, 255, 255];
  }
  if (u > 0.62 && u < 0.76 && v > 0.17 && v < 0.31 && v < 0.17 + (u - 0.62) + 0.0001) return [0xd8, 0xc8, 0xec, 255];
  if (inRound(0.04, 0.04, 0.96, 0.96, 0.2)) return [...ACCENT, 255];
  return null;
}

function render(size) {
  const ss = 6;
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let j = 0; j < ss; j++)
        for (let i = 0; i < ss; i++) {
          const c = sample((x + (i + 0.5) / ss) / size, (y + (j + 0.5) / ss) / size);
          if (c) {
            r += c[0] * c[3];
            g += c[1] * c[3];
            b += c[2] * c[3];
            a += c[3];
          }
        }
      const o = (y * size + x) * 4;
      if (a) {
        buf[o] = Math.round(r / a);
        buf[o + 1] = Math.round(g / a);
        buf[o + 2] = Math.round(b / a);
      }
      buf[o + 3] = Math.round(a / (ss * ss));
    }
  return png(size, size, buf);
}

function ico(images) {
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  let off = head.length;
  images.forEach(({ size, data }, i) => {
    const e = 6 + 16 * i;
    head[e] = size >= 256 ? 0 : size;
    head[e + 1] = size >= 256 ? 0 : size;
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(data.length, e + 8);
    head.writeUInt32LE(off, e + 12);
    off += data.length;
  });
  return Buffer.concat([head, ...images.map((i) => i.data)]);
}

mkdirSync('build', { recursive: true });
const sizes = [16, 24, 32, 48, 64, 128, 256];
const imgs = sizes.map((size) => ({ size, data: render(size) }));
writeFileSync('build/icon.ico', ico(imgs));
writeFileSync('build/icon.png', imgs.at(-1).data);
writeFileSync('build/tray.png', imgs[0].data);
writeFileSync('build/tray@2x.png', imgs[2].data);
console.log('icons written to build/');
