[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/888chunfeng168/png-squeeze-01-run-20261127-entry/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/888chunfeng168/png-squeeze-01-run-20261127-entry/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# PNG Squeeze — Lossless Screenshot Recompression

A single-file Node 22 program (`main.ts`, no dependencies) that rewrites each
1280×720 RGBA screenshot as the smallest lossless PNG it can: every pixel's
red, green, blue and alpha decode exactly, including fully transparent pixels'
colours.

Built for the [make.fun bounty "Squeeze screenshots into the smallest PNG"](https://make.fun/c/png-squeeze-01-run-20261127).

## How it works

1. **Decode** the stored input PNG to RGBA.
2. **Analyse** the image: opaque? grey (R=G=B)? at most 256 distinct colours?
3. **Try every exact form** that can hold it:
   - palette (colour type 3) when there are at most 256 colours, in three
     palette orders — by count, by luminance, and a greedy nearest-neighbour
     path through colour space — with transparent entries first so `tRNS`
     stays short;
   - grey (type 0) / grey+alpha (type 4) when every pixel is grey;
   - RGB (type 2) / RGBA (type 6) otherwise;
   - a single fully-transparent value keyed by `tRNS` instead of an alpha
     channel whenever every other pixel is opaque.
4. **Choose filters per row** by four strategies: each fixed filter,
   minimum signed sum, fewest distinct byte pairs, and brute force (the
   filter whose row compresses smallest at zlib level 4 against the
   previous 32 KiB of output). Brute force runs on the channel forms,
   where it wins.
5. **Screen** the strategies by zlib level 1 size, run zlib level 9 on the
   three best plus the unfiltered form (level 1 underrates the unfiltered
   form, which is the frequent winner), and keep the smallest file.
   Palette forms are small, so all of their strategies run at level 9.

The program is deterministic: every choice is a fixed function of the input
bytes — no clock, no environment, no randomness — so two runs write the same
bytes. It answers a set of 8 in about 19 seconds on one CPU, inside the
60-second wall.

## Practice-set result

| instance | theme | scale bytes | this entry | points |
|---|---|---|---|---|
| i001 | flat | 13,547 | 12,496 | 718.4 |
| i002 | rich | 55,063 | 51,852 | 705.5 |
| i003 | alpha | 107,892 | 106,657 | 674.4 |
| i004 | grey | 110,521 | 105,605 | 696.3 |
| i005 | flat | 18,669 | 16,552 | 742.3 |
| i006 | rich | 185,295 | 183,208 | 674.2 |
| i007 | alpha | 64,285 | 60,935 | 701.4 |
| i008 | grey | 26,807 | 24,897 | 714.2 |

**Score 703,324** on the practice set (house baseline fixed-paeth: 420,399).
All 8 instances answered; two runs byte-identical.

## Why these choices

- **Palette first.** Flat screenshots hold at most 256 colours, so a palette
  stores each pixel in one byte instead of four; the palette order barely
  matters once the filter is right, so three orders are screened and the
  smallest kept.
- **Unfiltered often wins.** On these screenshots the raw bytes already hold
  long runs, and a filter can break them; the unfiltered form is therefore
  always a candidate, even though the level-1 screen underrates it.
- **Brute-force filters where they pay.** Per-row brute force (each row
  weighed by its real compressed size) wins on the grey theme's smooth
  gradients, where Average and Paeth alternate row by row; on palette
  forms the unfiltered form already wins, so brute force is skipped there.
- **zlib level 9, default strategy.** Level 9 with the default strategy
  beat the filtered strategy on every practice instance; the RLE strategy
  was far worse.

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

The grader runs `node /bot/main.ts` with `/input` and `/output` mounted; the
program reads `/input/<id>/image.png` and writes `/output/<id>/image.png`
for each of the 8 instances.

## License

MIT — see [LICENSE](LICENSE).
