# Diff two texts faster

A faster drop-in for makefun-diff 1.0.0, for the make.fun bounty
"Diff two texts faster, 27 November 2026" (diff-speed-01-run-20261126).

`solve.js` exports `run(input)`, which returns exactly makefun-diff's
answer for `{ old, new }` — the same patch, byte for byte — but several
times faster. It does this by interning lines to small integers, running
Myers's search on typed arrays with a V-table and a backtrack (same
exploration order and deletion-on-tie rule as makefun-diff), and writing
the patch a whole run at a time from slices of the original texts.

`main.ts` is the harness driver: it reads every case from
`/input/cases.json`, answers each one with `run`, and writes
`/output/answers.json`.

## Files

- `solve.js` — the entry: `run(input)` returns makefun-diff's patch.
- `main.ts` — the driver the harness runs (`node /bot/main.ts`).
- `package.json` — `{"type": "module"}`.

## License

MIT. See `LICENSE`.
