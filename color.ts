// color.ts — deciding the cheapest lossless colour type for an image.
//
// A 1280x720 RGBA screenshot is 3.7 MB of samples. The same pixels can
// usually be stored in far fewer bytes per pixel:
//
//   * grey pictures (every pixel has R == G == B) need one byte per
//     pixel, not four — colour type 0, or type 4 when alpha varies.
//   * pictures with at most 256 distinct colours need one index byte
//     per pixel plus a small palette — colour type 3.
//   * fully opaque pictures drop the alpha channel — colour type 2.
//   * pictures whose only non-opaque pixels are fully transparent,
//     all sharing one colour, drop alpha too and name that colour in
//     tRNS — colour type 2 with tRNS (or type 0 with tRNS for grey).
//
// One subtlety the numbers insist on: a grey picture must go grey,
// never palette. A palette index per grey pixel compresses worse than
// the grey value itself, because the palette order scrambles the
// smooth gradients that filters and deflate exploit.
//
// Every conversion here is exact: the reduced samples decode back to
// the same RGBA values, including the colour channels of fully
// transparent pixels.

export interface SampleSet {
  /** Samples in the reduced format, row-major, no filter bytes. */
  samples: Uint8Array;
  /** Filter byte stride: bytes per pixel of `samples`. */
  bpp: number;
  /** PNG colour type: 0, 2, 3, 4 or 6. */
  colorType: number;
  /** Palette bytes (RGB triples), colour type 3 only. */
  palette: Uint8Array | null;
  /** tRNS payload, or null when the image needs none. */
  trns: Uint8Array | null;
  /** Short human-readable description, for logging. */
  desc: string;
}

interface ImageStats {
  total: number;
  grey: boolean;
  allOpaque: boolean;
  /** Every alpha is 0 or 255 (no partial transparency). */
  alpha01: boolean;
  /** The single colour of all fully transparent pixels, or -1. */
  transparentRgb: number;
  /** All fully transparent pixels share one colour. */
  transparentRgbOk: boolean;
  /** The single grey value of all fully transparent pixels, or -1. */
  transparentGrey: number;
  /** All fully transparent pixels share one grey value. */
  transparentGreyOk: boolean;
  /** Distinct RGBA colours, capped: 257 means "more than 256". */
  uniqueCount: number;
  /** First-seen order of each distinct colour, keyed by packed RGBA. */
  colorIndex: Map<number, number>;
  /** Distinct colours in first-seen order, packed as (R,G,B,A). */
  colorsInOrder: number[];
}

/** Pack one pixel's channels into a single number key. */
function packColor(r: number, g: number, b: number, a: number): number {
  return ((r * 256 + g) * 256 + b) * 256 + a;
}

/** One pass over the pixels, collecting everything the reduction needs. */
function analyze(rgba: Uint8Array): ImageStats {
  const total = rgba.length / 4;
  const colorIndex = new Map<number, number>();
  const colorsInOrder: number[] = [];
  let grey = true;
  let allOpaque = true;
  let alpha01 = true;
  let transparentRgb = -1;
  let transparentRgbOk = true;
  let transparentGrey = -1;
  let transparentGreyOk = true;
  // Once 257 distinct colours have been seen, the image cannot be a
  // palette image; stop paying for the map lookup on later pixels.
  // The grey / opacity statistics still need the full scan, so only
  // the colour tracking switches off.
  let stillCountingColors = true;

  for (let i = 0; i < total; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) {
      allOpaque = false;
      if (a !== 0) {
        alpha01 = false;
      } else {
        const rgb = (r << 16) | (g << 8) | b;
        if (transparentRgb === -1) transparentRgb = rgb;
        else if (transparentRgb !== rgb) transparentRgbOk = false;
        if (transparentGrey === -1) transparentGrey = r;
        else if (transparentGrey !== r) transparentGreyOk = false;
      }
    }
    if (stillCountingColors) {
      const key = packColor(r, g, b, a);
      if (!colorIndex.has(key)) {
        colorIndex.set(key, colorsInOrder.length);
        colorsInOrder.push(key);
        if (colorsInOrder.length > 256) stillCountingColors = false;
      }
    }
  }
  return {
    total,
    grey,
    allOpaque,
    alpha01,
    transparentRgb,
    transparentRgbOk,
    transparentGrey,
    transparentGreyOk,
    uniqueCount: colorsInOrder.length,
    colorIndex,
    colorsInOrder,
  };
}

/** Grey samples: one byte per pixel, the red channel (== green == blue). */
function greySamples(rgba: Uint8Array, total: number): Uint8Array {
  const out = new Uint8Array(total);
  for (let i = 0; i < total; i++) out[i] = rgba[i * 4];
  return out;
}

/** Grey+alpha samples: two bytes per pixel, grey then alpha. */
function greyAlphaSamples(rgba: Uint8Array, total: number): Uint8Array {
  const out = new Uint8Array(total * 2);
  for (let i = 0; i < total; i++) {
    out[i * 2] = rgba[i * 4];
    out[i * 2 + 1] = rgba[i * 4 + 3];
  }
  return out;
}

/** RGB samples: three bytes per pixel, alpha dropped. */
function rgbSamples(rgba: Uint8Array, total: number): Uint8Array {
  const out = new Uint8Array(total * 3);
  for (let i = 0; i < total; i++) {
    out[i * 3] = rgba[i * 4];
    out[i * 3 + 1] = rgba[i * 4 + 1];
    out[i * 3 + 2] = rgba[i * 4 + 2];
  }
  return out;
}

/**
 * Palette samples: one index byte per pixel, with the palette in
 * first-seen order and a tRNS payload trimmed to the last entry whose
 * alpha is not 255 (trailing fully-opaque entries need no tRNS bytes).
 */
function paletteSet(rgba: Uint8Array, stats: ImageStats): SampleSet {
  const count = stats.colorsInOrder.length;
  const palette = new Uint8Array(count * 3);
  const alphas = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const key = stats.colorsInOrder[i];
    palette[i * 3] = (key / 16777216) & 255;
    palette[i * 3 + 1] = (key / 65536) & 255;
    palette[i * 3 + 2] = (key / 256) & 255;
    alphas[i] = key & 255;
  }
  const samples = new Uint8Array(stats.total);
  for (let i = 0; i < stats.total; i++) {
    const key = packColor(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2], rgba[i * 4 + 3]);
    samples[i] = stats.colorIndex.get(key) as number;
  }
  let trns: Uint8Array | null = null;
  let last = count - 1;
  while (last >= 0 && alphas[last] === 255) last--;
  if (last >= 0) trns = alphas.subarray(0, last + 1);
  return {
    samples,
    bpp: 1,
    colorType: 3,
    palette,
    trns,
    desc: 'palette(' + count + (trns !== null ? '+tRNS' : '') + ')',
  };
}

/**
 * Pick the reduced representation for one image. Exactly one candidate
 * is returned: the reductions nest cleanly (grey first, then palette,
 * then opaque / single-transparent-colour), and trying more than one
 * per image costs search time for bytes it never wins back.
 */
export function reduceColors(rgba: Uint8Array): SampleSet {
  const stats = analyze(rgba);
  const total = stats.total;

  if (stats.grey) {
    if (stats.allOpaque) {
      return {
        samples: greySamples(rgba, total),
        bpp: 1,
        colorType: 0,
        palette: null,
        trns: null,
        desc: 'grey',
      };
    }
    if (stats.alpha01 && stats.transparentGreyOk) {
      // tRNS for grey is the 16-bit grey value, big-endian.
      const trns = new Uint8Array([0, stats.transparentGrey]);
      return {
        samples: greySamples(rgba, total),
        bpp: 1,
        colorType: 0,
        palette: null,
        trns,
        desc: 'grey+tRNS',
      };
    }
    return {
      samples: greyAlphaSamples(rgba, total),
      bpp: 2,
      colorType: 4,
      palette: null,
      trns: null,
      desc: 'grey+alpha',
    };
  }

  if (stats.uniqueCount <= 256) {
    return paletteSet(rgba, stats);
  }

  if (stats.allOpaque) {
    return {
      samples: rgbSamples(rgba, total),
      bpp: 3,
      colorType: 2,
      palette: null,
      trns: null,
      desc: 'rgb',
    };
  }

  if (stats.alpha01 && stats.transparentRgbOk) {
    // tRNS for RGB is three 16-bit channel values, big-endian.
    const rgb = stats.transparentRgb;
    const trns = new Uint8Array([
      0,
      (rgb >> 16) & 255,
      0,
      (rgb >> 8) & 255,
      0,
      rgb & 255,
    ]);
    return {
      samples: rgbSamples(rgba, total),
      bpp: 3,
      colorType: 2,
      palette: null,
      trns,
      desc: 'rgb+tRNS',
    };
  }

  return {
    samples: rgba,
    bpp: 4,
    colorType: 6,
    palette: null,
    trns: null,
    desc: 'rgba',
  };
}
