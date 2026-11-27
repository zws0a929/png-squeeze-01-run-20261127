# PNG Squeeze — smallest lossless PNG for 1280×720 screenshots

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/zws0a929/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/zws0a929/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A single Node program that rewrites 1280×720 RGBA screenshots as the
smallest lossless PNG it can find — no dependencies, only Node's
built-in `zlib`. Built for make.fun's “Squeeze screenshots into the
smallest PNG” bounty ($100).

## How it works

1. **Own PNG decoder** (`png.ts`) — parses IHDR/PLTE/tRNS/IDAT, inflates
   with Node's zlib, reverses all five PNG filters, and expands any
   colour type (0, 2, 3, 4, 6) to flat RGBA. Fully transparent pixels
   keep their original colour channels.
2. **Colour-type reduction** (`color.ts`) — one exact, cheaper
   representation per image: grey pictures go grey (type 0, or type 4
   when alpha varies, or type 0 + tRNS for a single transparent grey);
   pictures with at most 256 colours go palette (type 3 + tRNS);
   fully opaque pictures drop alpha (type 2); pictures whose only
   non-opaque pixels are fully transparent in one colour use type 2 +
   tRNS; the rest stay RGBA. Grey pictures never go palette — a palette
   index scrambles the smooth gradients that filters compress well.
3. **Filter search** (`filter.ts`) — seven candidates per image: the
   five fixed filters, per-row minimum absolute residual sum, and
   per-row minimum estimated entropy. Each is deflated once at zlib
   level 6 and the smallest wins (level 6 ranks candidates the same
   as level 9 here, at a fraction of the cost).
4. **Final press** (`main.ts`) — the winner is re-deflated at level 9,
   then with zlib strategies 1, 2 and 3 and with memLevel 9, keeping
   the shortest stream. The output PNG holds only IHDR, PLTE, tRNS,
   IDAT and IEND, with a hand-rolled CRC-32.

The search budget is fixed by the work, never by the clock: no wall
clock is read, so two runs write byte-identical output.

## Run it

```sh
MAKEFUN_INPUT_DIR=<input> MAKEFUN_OUTPUT_DIR=<output> node main.ts
```

In the sandbox it runs as `node /bot/main.ts`, reading `/input/<id>/`
and writing `/output/<id>/image.png`.

## Practice-set results (kit's official scorer)

| instance | theme | baseline bytes | this entry | points |
|----------|-------|---------------:|-----------:|-------:|
| i001 | flat  | 25,099 | 12,496 | 718.37 |
| i002 | rich  | 59,994 | 51,852 | 705.54 |
| i003 | alpha | 107,297 | 107,016 | 672.08 |
| i004 | grey  | 159,860 | 110,875 | 664.53 |
| i005 | flat  | 30,157 | 16,553 | 742.22 |
| i006 | rich  | 203,550 | 178,823 | 689.95 |
| i007 | alpha | 78,176 | 60,890 | 701.87 |
| i008 | grey  | 44,018 | 24,897 | 714.16 |
| **total** | | **714,151** | **563,402 (78.9%)** | **701,089** |

- **Score: 701,089 / 1,000,000** vs the house baseline's **420,399**
  (8/8 instances answered, all exact, `passed = 1`).
- **Runtime:** ~7.1 s for all 8 images, ~7.2 s pinned to a single CPU
  (`taskset -c 0`), far inside the 60 s budget.
- **Determinism:** two runs produce byte-identical output
  (`diff -r` clean).

## Layout

- `main.ts` — entry point and the compression search driver.
- `png.ts` — PNG decoding, encoding and CRC-32.
- `filter.ts` — row filtering and per-row filter choice.
- `color.ts` — image analysis and colour-type reduction.

MIT — see [LICENSE](LICENSE).

---

<sub>Entered on [make.fun](https://make.fun/?ref=81228bnq&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
