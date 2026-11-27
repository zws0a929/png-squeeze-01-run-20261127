// main.ts — squeeze 1280x720 RGBA screenshots into the smallest PNG.
//
// Usage (locally; the sandbox mounts /input and /output instead):
//   MAKEFUN_INPUT_DIR=<dir> MAKEFUN_OUTPUT_DIR=<dir> node main.ts
//
// For every instance directory under the input dir, this reads
// image.png, decodes it to RGBA, and writes the smallest lossless PNG
// it can find into the matching output directory.
//
// How the smallest PNG is found, per image:
//   1. Colour reduction (color.ts): grey, palette, RGB or RGBA, with
//      tRNS where a single transparent colour can carry the alpha.
//   2. Filter search (filter.ts): all seven strategies — the five fixed
//      filters, per-row minimum absolute sum, per-row minimum entropy —
//      each filtered stream deflated once at zlib level 6. The smallest
//      level-6 result wins; level 6 ranks candidates the same as level 9
//      on these images, at a fraction of the cost.
//   3. Final press: the winning stream is re-deflated at level 9, and
//      then with zlib strategies 1, 2 and 3 and with memLevel 9, keeping
//      whichever stream is shortest.
//
// The search budget is fixed by the work, never by the clock: the same
// input always takes the same steps and writes the same bytes, so two
// runs are byte-identical. No wall clock is read anywhere.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { decodePng, encodePng } from './png.ts';
import { ALL_STRATEGIES, filterImage } from './filter.ts';
import type { FilterStrategy } from './filter.ts';
import { reduceColors } from './color.ts';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/** Squeeze one decoded image and return the finished PNG bytes. */
function compressImage(
  rgba: Uint8Array,
  width: number,
  height: number,
): { png: Uint8Array; desc: string } {
  const reduced = reduceColors(rgba);

  // Stage 1: rank every filter strategy by its level-6 deflate size.
  let bestRaw: Uint8Array | null = null;
  let bestSize = Infinity;
  let bestStrategy: FilterStrategy = 0;
  for (const strategy of ALL_STRATEGIES) {
    const raw = filterImage(reduced.samples, width, height, reduced.bpp, strategy);
    const trial = deflateSync(raw, { level: 6 });
    if (trial.length < bestSize) {
      bestSize = trial.length;
      bestRaw = raw;
      bestStrategy = strategy;
    }
  }
  const winner = bestRaw as Uint8Array;

  // Stage 2: press the winner harder at level 9, trying zlib's own
  // strategy knob and the deepest memory level, keeping the shortest.
  let bestPress = deflateSync(winner, { level: 9 });
  for (const zlibStrategy of [1, 2, 3]) {
    const attempt = deflateSync(winner, { level: 9, strategy: zlibStrategy });
    if (attempt.length < bestPress.length) bestPress = attempt;
  }
  const deepAttempt = deflateSync(winner, { level: 9, memLevel: 9 });
  if (deepAttempt.length < bestPress.length) bestPress = deepAttempt;

  const png = encodePng(
    width,
    height,
    reduced.colorType,
    reduced.palette,
    reduced.trns,
    bestPress,
  );
  return { png, desc: reduced.desc + '/f=' + String(bestStrategy) };
}

function run(): void {
  const ids = readdirSync(INPUT_DIR).sort();
  for (const id of ids) {
    const inputPath = join(INPUT_DIR, id, 'image.png');
    const input = new Uint8Array(readFileSync(inputPath));
    const image = decodePng(input);
    const { png, desc } = compressImage(image.rgba, image.width, image.height);
    const outDir = join(OUTPUT_DIR, id);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'image.png'), png);
    console.log(id + ' ' + desc + ' ' + png.length + ' bytes');
  }
}

run();
