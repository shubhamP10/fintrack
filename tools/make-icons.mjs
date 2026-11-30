// Generates the PNG app icons (rising bars on blue) with Node's built-in zlib — no dependencies.
// Usage: node tools/make-icons.mjs
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const outDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'icons');
mkdirSync(outDir, { recursive: true });

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};

// Inside a rounded rectangle (coordinates in a 512 grid)?
const inRRect = (x, y, rx, ry, w, h, r) => {
  if (x < rx || y < ry || x > rx + w || y > ry + h) return false;
  const cx = Math.min(Math.max(x, rx + r), rx + w - r);
  const cy = Math.min(Math.max(y, ry + r), ry + h - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
};

function icon(size, maskable) {
  const S = 4; // supersampling for smooth edges
  const scale = 512 / size;
  const inset = maskable ? 0.18 : 0; // keep artwork in the maskable safe zone
  const bars = [[120, 292, 64, 100], [224, 220, 64, 172], [328, 132, 64, 260]];
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let py = 0; py < size; py++) {
    raw[py * (size * 4 + 1)] = 0;
    for (let px = 0; px < size; px++) {
      let bg = 0, fg = 0;
      for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
        const x = (px + (sx + 0.5) / S) * scale;
        const y = (py + (sy + 0.5) / S) * scale;
        const inBg = maskable || inRRect(x, y, 0, 0, 512, 512, 112);
        if (!inBg) continue;
        bg++;
        const ax = 256 + (x - 256) / (1 - inset);
        const ay = 256 + (y - 256) / (1 - inset);
        if (bars.some(([bx, by, bw, bh]) => inRRect(ax, ay, bx, by, bw, bh, 14))) fg++;
      }
      const n = S * S;
      const a = bg / n, f = bg ? fg / bg : 0;
      const o = py * (size * 4 + 1) + 1 + px * 4;
      raw[o] = Math.round(0x2a + (255 - 0x2a) * f);
      raw[o + 1] = Math.round(0x78 + (255 - 0x78) * f);
      raw[o + 2] = Math.round(0xd6 + (255 - 0xd6) * f);
      raw[o + 3] = Math.round(255 * a);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

writeFileSync(join(outDir, 'icon-192.png'), icon(192, false));
writeFileSync(join(outDir, 'icon-512.png'), icon(512, false));
writeFileSync(join(outDir, 'maskable-512.png'), icon(512, true));
console.log('Icons written to', outDir);
