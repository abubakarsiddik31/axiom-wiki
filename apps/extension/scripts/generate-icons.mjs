// Generates the toolbar and store icons: a dark tile with the Axiom diamond.
// No dependencies; run `pnpm --filter @axiom-wiki/extension icons` to rebuild.
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../icons')
fs.mkdirSync(out, { recursive: true })

const BG = [9, 9, 11]
const EDGE = [39, 39, 42]
const CYAN = [6, 182, 212]
const SAMPLES = 4

/** Coverage (0..1) of the shapes at a point in unit space, as premultiplied-free RGBA parts. */
function shade(x, y) {
  // Rounded tile, as a signed distance: negative inside, with a thin edge line.
  const r = 0.22
  const qx = Math.abs(x - 0.5) - (0.5 - r)
  const qy = Math.abs(y - 0.5) - (0.5 - r)
  const sdf = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r
  if (sdf > 0) return null
  const border = sdf > -0.03

  // Diamond outline plus a small solid core.
  const l1 = Math.abs(x - 0.5) + Math.abs(y - 0.5)
  const a = 0.34
  const edge = (a - l1) / Math.SQRT2
  const stroke = edge >= 0 && edge <= 0.07
  const core = l1 <= 0.09
  if (stroke || core) return CYAN
  return border ? EDGE : BG
}

function render(size) {
  const pixels = Buffer.alloc(size * size * 4)
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let r = 0
      let g = 0
      let b = 0
      let hit = 0
      for (let sy = 0; sy < SAMPLES; sy += 1) {
        for (let sx = 0; sx < SAMPLES; sx += 1) {
          const color = shade((px + (sx + 0.5) / SAMPLES) / size, (py + (sy + 0.5) / SAMPLES) / size)
          if (!color) continue
          r += color[0]
          g += color[1]
          b += color[2]
          hit += 1
        }
      }
      const i = (py * size + px) * 4
      if (hit > 0) {
        pixels[i] = Math.round(r / hit)
        pixels[i + 1] = Math.round(g / hit)
        pixels[i + 2] = Math.round(b / hit)
        pixels[i + 3] = Math.round((hit / (SAMPLES * SAMPLES)) * 255)
      }
    }
  }
  return pixels
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

function crc32(buffer) {
  let c = 0xffffffff
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}

function png(size, rgba) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header[8] = 8 // bit depth
  header[9] = 6 // RGBA
  const rows = Buffer.alloc((size * 4 + 1) * size)
  for (let y = 0; y < size; y += 1) {
    rows[y * (size * 4 + 1)] = 0
    rgba.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

for (const size of [16, 32, 48, 128]) {
  fs.writeFileSync(path.join(out, `icon-${size}.png`), png(size, render(size)))
}
console.log('Wrote icons to', out)
