// filter.ts — PNG row filtering and per-row filter choice.
//
// A PNG filter turns each row of samples into a row of residuals that
// deflate can squeeze harder. Which filter wins depends on the picture:
// flat areas love Sub or Paeth, smooth gradients love Up, noisy photos
// often love no filter at all (long runs of raw bytes compress better
// than residuals). So instead of guessing once, this module can build
// the whole image under several strategies and let the real zlib output
// decide which one is smallest.
//
// Strategies:
//   0..4    — the same PNG filter on every row.
//   minsum  — per row, the filter whose residuals have the smallest sum
//             of absolute (signed) byte values.
//   minent  — per row, the filter whose residuals have the lowest
//             estimated first-order entropy, in bits.

export type FilterStrategy = 0 | 1 | 2 | 3 | 4 | 'minsum' | 'minent';

export const ALL_STRATEGIES: FilterStrategy[] = [0, 1, 2, 3, 4, 'minsum', 'minent'];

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
 * Filter one row. `cur` is the row's raw samples, `prev` the previous
 * row's raw samples (null on the first row), `bpp` the filter byte
 * stride. The filtered bytes (same length as `cur`) land in `out`.
 */
export function filterRow(
  type: number,
  cur: Uint8Array,
  prev: Uint8Array | null,
  bpp: number,
  out: Uint8Array,
): void {
  const n = cur.length;
  switch (type) {
    case 0: // None: residuals are the samples themselves.
      out.set(cur);
      return;
    case 1: // Sub: difference from the sample bpp bytes to the left.
      for (let i = 0; i < n; i++) {
        const left = i >= bpp ? cur[i - bpp] : 0;
        out[i] = (cur[i] - left) & 0xff;
      }
      return;
    case 2: // Up: difference from the sample directly above.
      if (prev === null) {
        out.set(cur);
      } else {
        for (let i = 0; i < n; i++) out[i] = (cur[i] - prev[i]) & 0xff;
      }
      return;
    case 3: // Average: difference from the mean of left and above.
      for (let i = 0; i < n; i++) {
        const left = i >= bpp ? cur[i - bpp] : 0;
        const up = prev !== null ? prev[i] : 0;
        out[i] = (cur[i] - ((left + up) >> 1)) & 0xff;
      }
      return;
    case 4: // Paeth: difference from the Paeth predictor.
      for (let i = 0; i < n; i++) {
        const left = i >= bpp ? cur[i - bpp] : 0;
        const up = prev !== null ? prev[i] : 0;
        const upLeft = i >= bpp && prev !== null ? prev[i - bpp] : 0;
        out[i] = (cur[i] - paethPredictor(left, up, upLeft)) & 0xff;
      }
      return;
    default:
      throw new Error('unknown PNG filter type ' + type);
  }
}

/** Sum of absolute values of the bytes read as signed (-128..127). */
function signedAbsSum(row: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    sum += v < 128 ? v : 256 - v;
  }
  return sum;
}

// log2 table for the entropy estimate: log2Of[k] = log2(k) for k >= 1.
const LOG2_TABLE = new Float64Array(8192);
for (let i = 1; i < LOG2_TABLE.length; i++) LOG2_TABLE[i] = Math.log2(i);

/**
 * Estimated entropy of a filtered row, in bits: `rowTerm` (n * log2(n)
 * for the row length, computed once per row by the caller) minus the
 * sum over byte values of count * log2(count). Smaller means the row's
 * bytes are more predictable, which is what a Huffman coder rewards.
 * The row term is shared by every candidate filter of the same row,
 * so comparing the raw totals is enough to rank filters within a row.
 */
function entropyBits(row: Uint8Array, histogram: Uint32Array, rowTerm: number): number {
  histogram.fill(0);
  for (let i = 0; i < row.length; i++) histogram[row[i]]++;
  let sum = 0;
  for (let v = 0; v < 256; v++) {
    const count = histogram[v];
    if (count !== 0) sum += count * LOG2_TABLE[count];
  }
  return rowTerm - sum;
}

/**
 * Filter a whole image's samples under one strategy and return the
 * filtered stream: for every row, one filter-type byte followed by the
 * row's filtered bytes. `bpp` is the filter byte stride for the sample
 * format (1 for grey/palette, 2 for grey+alpha, 3 for RGB, 4 for RGBA).
 */
export function filterImage(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  strategy: FilterStrategy,
): Uint8Array {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  const trials: Uint8Array[] = [];
  const histogram = new Uint32Array(256);
  if (strategy === 'minsum' || strategy === 'minent') {
    for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride));
  }

  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const rowOut = out.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));

    if (typeof strategy === 'number') {
      out[y * (stride + 1)] = strategy;
      filterRow(strategy, cur, prev, bpp, rowOut);
      continue;
    }

    // Adaptive strategies: filter the row five ways, keep the best.
    let bestType = 0;
    if (strategy === 'minsum') {
      let bestScore = Infinity;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trials[t]);
        const score = signedAbsSum(trials[t]);
        if (score < bestScore) {
          bestScore = score;
          bestType = t;
        }
      }
    } else {
      // One row term for all five candidates: n * log2(n) depends only
      // on the row length, so compute it once instead of five times.
      const rowTerm = stride * LOG2_TABLE[stride];
      let bestScore = Infinity;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trials[t]);
        const score = entropyBits(trials[t], histogram, rowTerm);
        if (score < bestScore) {
          bestScore = score;
          bestType = t;
        }
      }
    }
    out[y * (stride + 1)] = bestType;
    rowOut.set(trials[bestType]);
  }
  return out;
}
