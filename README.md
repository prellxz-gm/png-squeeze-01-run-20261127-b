[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/prellxz-gm/png-squeeze-01-run-20261127-b/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/prellxz-gm/png-squeeze-01-run-20261127-b/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# png-squeeze-01 — variant B ("compression-first")

A lossless PNG re-encoder for 1280×720 RGBA screenshots. It screens colour-type
forms (palette by count and by luminance, grey / grey+alpha, RGB / RGBA, with a
tRNS key when one fits) and filter choices per form (fixed 0/1/2/4, minimum-sum,
fewest-distinct-pairs, brute force with a 32 KiB dictionary) at zlib level 6,
then re-encodes the winner with an own optimal-parsing LZ77 deflate — dynamic
programming over the filtered byte stream (hash chains, 32 KiB window, max match
258, deep chain: 512 for streams ≤1 MiB, 256 above), per-block dynamic Huffman
chosen against fixed/stored by exact bit cost — and keeps the smaller of that
and the best level-9 zlib stream (default / filtered / Huffman-only strategies).

Node 22, stdlib only (`node:fs`, `node:path`, `node:zlib`). Deterministic:
no clock, no environment, no randomness in the encode path.

## Run

```sh
MAKEFUN_INPUT_DIR=<set>/input MAKEFUN_OUTPUT_DIR=<out> node main.ts
```

Reads `/input/<id>/image.png` for each instance, writes
`/output/<id>/image.png` (only IHDR, PLTE, tRNS, IDAT, IEND chunks; bit depth
8; not interlaced).

## Measured (local, this VM)

| set | score | wall |
| --- | --- | --- |
| practice | 718,871 | ~41 s |
| OOS 1 | 728,532 | ~52 s |
| OOS 2 | 719,453 | ~55 s |
| OOS 3 | 715,089 | ~57 s |
| OOS 4 | 727,171 | ~46 s |
| OOS 5 | 720,502 | ~48 s |

House baseline (fixed-paeth) on practice: 420,399. Variant A on practice:
705,394. All outputs pixel-exact and byte-identical across two runs.
