# png-squeeze-01 — Squeeze screenshots into the smallest PNG

[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/emafajriana/png-squeeze-01-run-20261127-entry/rank.svg)](https://make.fun/leaderboard/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/emafajriana/png-squeeze-01-run-20261127-entry/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Lossless PNG compressor for the [png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127) bounty on make.fun: one program answers all 8 screenshots of a set in a single run, writing the same image again as a PNG in as few bytes as possible — every pixel's RGBA exact, including fully transparent pixels' colours.

## How it works

`main.ts` (Node 22, stdlib only) screens every lossless form of each image and keeps the smallest:

- **Forms**: palette (≤256 colours) in three orders — by count, by luminance, by greedy nearest-neighbour walk through RGB space; grey / grey+alpha when every pixel is grey; RGB / RGBA otherwise; a single fully-transparent value keyed by `tRNS` instead of an alpha channel where possible.
- **Filters**: every row unfiltered, or one fixed filter, or each row its own — chosen by the minimum-sum heuristic, the fewest-distinct-pairs heuristic, or per-row brute force scored by real deflate cost (each trial compressed after the preceding 32 KiB as dictionary).
- **Encoding**: each candidate is weighed by its zlib stream at level 6; the best is re-compressed at level 9 (best of default / filtered strategy, memLevel 8/9). Then a custom DEFLATE encoder ("zopfli-lite") re-encodes the winner: a two-pass lazy LZ77 parse for code lengths, followed by a bounded optimal-parse DP (zopfli-style — every length tried with its own best distance, so a shorter match at a close distance can beat a longer one far away; long runs of identical bytes take a distance-1 shortcut). The custom stream is kept only when smaller than zlib level 9. All three encoders are deterministic and stdlib-only.

Deterministic: fixed work per image, no clock, no environment reads, no network. Never removes the grader-owned `/output` directory; only creates `/output/<id>/` and writes `image.png` inside it.

## Practice score

Measured on the kit's practice set with the kit's own scorer (8 × 1280×720 screenshots):

| | score |
|---|---|
| house baseline (fixed-paeth) | 420,399 |
| scale (666.67/instance by construction) | 666,667 |
| this entry, lazy two-pass only (v2) | 707,142 |
| **this entry (v3, + DP optimal-parse deflate)** | **718,338** |
| reference (~760–790/instance, per RULES.txt) | ~760,000–790,000 |

Per-instance points (kit's own checker, all exact): i001 718.37, i002 726.11, i003 706.92, i004 726.46, i005 742.25, i006 710.39, i007 701.87, i008 714.33. Runtime on the practice set is ~44 s wall (limit 60 s), two runs byte-identical.

## Run locally

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=../kitdl/png-squeeze-01-run-20261127-kit/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```
