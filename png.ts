// png.ts — a small, dependency-free PNG reader and writer.
//
// Only the pieces this compressor needs: bit depth 8, non-interlaced
// images, colour types 0, 2, 3, 4 and 6. Decoding expands any of those
// into a flat RGBA buffer; encoding assembles IHDR / PLTE / tRNS /
// IDAT / IEND chunks around a caller-supplied zlib stream.
//
// The zlib payload itself comes from Node's built-in zlib; everything
// else here (chunk framing, CRC-32, filter reversal, colour expansion)
// is implemented from the PNG specification directly.

import { inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// CRC-32 (IEEE 802.3, polynomial 0xEDB88320), built once on first use.
// ---------------------------------------------------------------------------

let crcTable: Uint32Array | null = null;

function crcTableOf(): Uint32Array {
  if (crcTable !== null) return crcTable;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  crcTable = table;
  return table;
}

/** CRC-32 of `data`, as an unsigned 32-bit integer. */
export function crc32(data: Uint8Array): number {
  const table = crcTableOf();
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = table[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// Chunk helpers
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function chunkType(bytes: Uint8Array, at: number): string {
  return String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
}

function readU32BE(bytes: Uint8Array, at: number): number {
  return (
    ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0
  );
}

function writeU32BE(into: Uint8Array, at: number, value: number): void {
  into[at] = (value >>> 24) & 0xff;
  into[at + 1] = (value >>> 16) & 0xff;
  into[at + 2] = (value >>> 8) & 0xff;
  into[at + 3] = value & 0xff;
}

/** Serialise one chunk (type + payload) with its length and CRC. */
function chunkBytes(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  writeU32BE(out, 0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crcInput = new Uint8Array(4 + data.length);
  for (let i = 0; i < 4; i++) crcInput[i] = type.charCodeAt(i);
  crcInput.set(data, 4);
  writeU32BE(out, 8 + data.length, crc32(crcInput));
  return out;
}

// ---------------------------------------------------------------------------
// Filter reversal
// ---------------------------------------------------------------------------

function paethPredictor(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft;
  const pa = Math.abs(estimate - left);
  const pb = Math.abs(estimate - up);
  const pc = Math.abs(estimate - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return up;
  return upLeft;
}

/**
 * Undo one row of PNG filtering. `row` holds the filtered bytes (without
 * its leading filter-type byte); `prev` is the previous row's raw bytes,
 * or null for the first row. `bpp` is the filter byte stride: the number
 * of bytes per pixel in the sample buffer (1, 2, 3 or 4 at bit depth 8).
 * The result is written into `out`.
 */
function unfilterRow(
  filterType: number,
  row: Uint8Array,
  prev: Uint8Array | null,
  bpp: number,
  out: Uint8Array,
): void {
  const n = row.length;
  switch (filterType) {
    case 0: // None
      out.set(row);
      return;
    case 1: // Sub
      for (let i = 0; i < n; i++) {
        const left = i >= bpp ? out[i - bpp] : 0;
        out[i] = (row[i] + left) & 0xff;
      }
      return;
    case 2: // Up
      for (let i = 0; i < n; i++) {
        const up = prev !== null ? prev[i] : 0;
        out[i] = (row[i] + up) & 0xff;
      }
      return;
    case 3: // Average
      for (let i = 0; i < n; i++) {
        const left = i >= bpp ? out[i - bpp] : 0;
        const up = prev !== null ? prev[i] : 0;
        out[i] = (row[i] + ((left + up) >> 1)) & 0xff;
      }
      return;
    case 4: // Paeth
      for (let i = 0; i < n; i++) {
        const left = i >= bpp ? out[i - bpp] : 0;
        const up = prev !== null ? prev[i] : 0;
        const upLeft = i >= bpp && prev !== null ? prev[i - bpp] : 0;
        out[i] = (row[i] + paethPredictor(left, up, upLeft)) & 0xff;
      }
      return;
    default:
      throw new Error('unknown PNG filter type ' + filterType);
  }
}

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------

export interface DecodedImage {
  width: number;
  height: number;
  /** Flat RGBA bytes, width * height * 4 long, row-major. */
  rgba: Uint8Array;
}

function channelsOf(colorType: number): number {
  switch (colorType) {
    case 0:
      return 1;
    case 2:
      return 3;
    case 3:
      return 1;
    case 4:
      return 2;
    case 6:
      return 4;
    default:
      throw new Error('unsupported PNG colour type ' + colorType);
  }
}

/**
 * Decode a bit-depth-8, non-interlaced PNG into RGBA. Fully transparent
 * pixels keep their original colour channels: the decoder never discards
 * them, and the encoder never has to guess them back.
 */
export function decodePng(bytes: Uint8Array): DecodedImage {
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error('not a PNG file');
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  let idatLength = 0;

  let at = 8;
  while (at + 8 <= bytes.length) {
    const length = readU32BE(bytes, at);
    const type = chunkType(bytes, at + 4);
    const dataAt = at + 8;
    if (dataAt + length + 4 > bytes.length) throw new Error('truncated PNG chunk ' + type);
    const data = bytes.subarray(dataAt, dataAt + length);
    // A wrong CRC means the file is corrupt, not merely unusual: fail
    // here rather than decoding garbage downstream.
    const crcInput = new Uint8Array(4 + length);
    for (let i = 0; i < 4; i++) crcInput[i] = bytes[at + 4 + i];
    crcInput.set(data, 4);
    if (crc32(crcInput) !== readU32BE(bytes, dataAt + length)) {
      throw new Error('bad CRC in PNG chunk ' + type);
    }
    if (type === 'IHDR') {
      width = readU32BE(data, 0);
      height = readU32BE(data, 4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
      idatLength += length;
    } else if (type === 'IEND') {
      break;
    }
    at = dataAt + length + 4;
  }
  if (width === 0 || height === 0) throw new Error('PNG has no IHDR');
  if (bitDepth !== 8) throw new Error('only 8-bit PNG input is supported');
  if (interlace !== 0) throw new Error('interlaced PNG input is not supported');

  const idat = new Uint8Array(idatLength);
  let filled = 0;
  for (const part of idatParts) {
    idat.set(part, filled);
    filled += part.length;
  }
  const raw = inflateSync(idat);

  const channels = channelsOf(colorType);
  const bpp = channels; // at bit depth 8, one byte per channel
  const stride = width * channels;
  const samples = new Uint8Array(width * height * channels);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filterType = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    unfilterRow(filterType, row, y === 0 ? null : prev, bpp, cur);
    samples.set(cur, y * stride);
    prev.set(cur);
  }

  // Expand the samples into RGBA, honouring tRNS exactly.
  const rgba = new Uint8Array(width * height * 4);
  const total = width * height;
  if (colorType === 6) {
    rgba.set(samples);
  } else if (colorType === 2) {
    let transparent: number | null = null;
    if (trns !== null && trns.length >= 6) {
      transparent = ((trns[1] << 16) | (trns[3] << 8) | trns[5]) >>> 0;
    }
    for (let i = 0; i < total; i++) {
      const r = samples[i * 3];
      const g = samples[i * 3 + 1];
      const b = samples[i * 3 + 2];
      rgba[i * 4] = r;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = b;
      rgba[i * 4 + 3] =
        transparent !== null && ((r << 16) | (g << 8) | b) === transparent ? 0 : 255;
    }
  } else if (colorType === 0) {
    let transparent: number | null = null;
    if (trns !== null && trns.length >= 2) {
      transparent = ((trns[0] << 8) | trns[1]) >>> 0;
    }
    for (let i = 0; i < total; i++) {
      const g = samples[i];
      rgba[i * 4] = g;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = g;
      rgba[i * 4 + 3] = transparent !== null && g === transparent ? 0 : 255;
    }
  } else if (colorType === 4) {
    for (let i = 0; i < total; i++) {
      const g = samples[i * 2];
      rgba[i * 4] = g;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = g;
      rgba[i * 4 + 3] = samples[i * 2 + 1];
    }
  } else if (colorType === 3) {
    if (palette === null) throw new Error('palette PNG without PLTE');
    for (let i = 0; i < total; i++) {
      const index = samples[i];
      rgba[i * 4] = palette[index * 3];
      rgba[i * 4 + 1] = palette[index * 3 + 1];
      rgba[i * 4 + 2] = palette[index * 3 + 2];
      rgba[i * 4 + 3] = trns !== null && index < trns.length ? trns[index] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------------

/**
 * Assemble a complete PNG file: signature, IHDR, optional PLTE and tRNS,
 * a single IDAT holding `zlibStream`, and IEND. Only chunks the checker
 * accepts are ever emitted, always in this order.
 */
export function encodePng(
  width: number,
  height: number,
  colorType: number,
  palette: Uint8Array | null,
  trns: Uint8Array | null,
  zlibStream: Uint8Array,
): Uint8Array {
  const ihdr = new Uint8Array(13);
  writeU32BE(ihdr, 0, width);
  writeU32BE(ihdr, 4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression method
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // no interlace

  const parts: Uint8Array[] = [PNG_SIGNATURE, chunkBytes('IHDR', ihdr)];
  if (palette !== null) parts.push(chunkBytes('PLTE', palette));
  if (trns !== null) parts.push(chunkBytes('tRNS', trns));
  parts.push(chunkBytes('IDAT', zlibStream));
  parts.push(chunkBytes('IEND', new Uint8Array(0)));

  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
