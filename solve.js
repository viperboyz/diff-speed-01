// solve.js — a faster drop-in for makefun-diff 1.0.0.
//
// Returns exactly makefun-diff's answer for every input, byte for byte, but
// several times faster. The speed comes from three changes, none of which
// touches the result:
//   1. Lines are interned to small integers (one shared map per run call),
//      so every comparison inside the search is an integer compare.
//   2. Myers's search runs on typed arrays with a V-table and a backtrack,
//      instead of jsdiff's linked path objects (one allocation per cell).
//      The exploration order (d ascending, k ascending) and the tie-break
//      (deletion when a deletion and an insertion reach the same point) are
//      makefun-diff's own, so the script found is the same script.
//   3. The patch is written a whole run at a time from slices of the
//      original texts, instead of one string per line.
//
// The rule, as makefun-diff 1.0.0 states it in its header: lines are cut
// after every "\n" (a "\r" is part of its line) and a last line with no "\n"
// is a line too; the common prefix is kept, then the common suffix of what
// is left; between them Myers's greedy search, deletion on a tie, no edge
// diagonal pruned, every snake followed to its end; the first path to reach
// both ends is the script. A hunk shows up to 3 kept lines before and after
// each change run, and two runs at most 6 kept lines apart share a hunk.
// A line with no newline is written with one and followed by a line "%".
// Identical texts are the first line alone.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** A V-table entry no path reaches. */
const NONE = -2;

/**
 * A text's lines, interned: each distinct line content gets one id in the
 * shared map, and a line's id is (contentId << 1) | hasNewline, so a line
 * with a "\n" and the same words without one are different lines, as the
 * rule requires. Returns the ids in order and the start offset of every
 * line (plus the text's length as the end of the last line), so the patch
 * can be written from slices of the original text.
 */
function intern(text, map) {
  const parts = text.split('\n');
  const endsWithNL = text.endsWith('\n');
  const n = text.length === 0 ? 0 : endsWithNL ? parts.length - 1 : parts.length;
  const ids = new Int32Array(n);
  const starts = new Int32Array(n + 1);
  let off = 0;
  for (let i = 0; i < n; i++) {
    const content = parts[i];
    let cid = map.get(content);
    if (cid === undefined) {
      cid = map.size;
      map.set(content, cid);
    }
    ids[i] = (cid << 1) | (i < n - 1 || endsWithNL ? 1 : 0);
    starts[i] = off;
    off += content.length + 1;
  }
  starts[n] = text.length;
  return { ids, starts, n };
}

// ---------------------------------------------------------------- Myers's search

/**
 * The edit script of a into b as runs [{ kind, count }] in order, where
 * kind is KEEP, DELETE or INSERT. a and b are the interned ids of the
 * middle region (after the common prefix and suffix were taken off).
 *
 * The V-table: Vs[d] is an Int32Array holding, for each diagonal k from -d
 * to d in steps of 2, the furthest x reached on k after d edits and its
 * snake, or NONE when no path reaches k. Diagonal k of row d sits at index
 * k + d + 2, and the two slots at each end hold NONE, so the deletion's
 * diagonal (k - 1) and the insertion's (k + 1) of the previous row are
 * always in range and read as NONE at the edges — no per-cell bounds test.
 * The backtrack walks from the end, re-applying makefun-diff's choice at
 * each step (the deletion when both candidates reach the same x), so the
 * script it rebuilds is the one the forward search found first.
 */
function editRuns(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0) return m === 0 ? [] : [{ kind: INSERT, count: m }];
  if (m === 0) return [{ kind: DELETE, count: n }];

  const Vs = [];
  // d = 0: the snake from the first lines.
  const row0 = new Int32Array(5);
  row0[0] = NONE;
  row0[1] = NONE;
  row0[3] = NONE;
  row0[4] = NONE;
  let x = 0;
  while (x < n && x < m && a[x] === b[x]) x++;
  row0[2] = x;
  Vs.push(row0);
  if (x >= n && x >= m) return [{ kind: KEEP, count: n }];

  let D = -1;
  for (let d = 1; d <= n + m; d++) {
    const row = new Int32Array(2 * d + 5);
    row[0] = NONE;
    row[1] = NONE;
    row[2 * d + 3] = NONE;
    row[2 * d + 4] = NONE;
    const prev = Vs[d - 1];
    // Diagonal k of this row is at index k + d + 2; the deletion comes
    // from k - 1 of the previous row (index ki - 2) and the insertion from
    // k + 1 (index ki), with the end slots reading NONE.
    for (let ki = 2, k = -d; ki <= 2 * d + 2; ki += 2, k += 2) {
      const xDel = prev[ki - 2];
      const xIns = prev[ki];
      // A deletion consumes old line xDel (it must exist); an insertion
      // consumes new line xIns - k - 1 (it must exist). NONE reads as a
      // candidate that loses: xDel + 1 is -1, xIns is -2, both below any
      // real reach, so no separate "unreachable" test is needed.
      const byDel = xDel < n ? xDel + 1 : NONE;
      const byIns = xIns - k <= m ? xIns : NONE;
      if (byDel < 0 && byIns < 0) {
        row[ki] = NONE;
        continue;
      }
      // The candidate further into the old text wins; the deletion wins
      // when both reach the same point.
      x = byDel >= byIns ? byDel : byIns;
      const y0 = x - k;
      const rem = n - x < m - y0 ? n - x : m - y0;
      const xEnd = x + rem;
      let y = y0;
      while (x < xEnd && a[x] === b[y]) {
        x++;
        y++;
      }
      row[ki] = x;
      if (x === n && y === m) {
        Vs.push(row);
        D = d;
        break;
      }
    }
    if (D !== -1) break;
    Vs.push(row);
  }
  if (D === -1) throw new Error('solve: the search ended without reaching both ends');

  // Backtrack from (n, m) at depth D, collecting segments in reverse.
  const rev = [];
  x = n;
  let y = m;
  for (let d = D; d >= 1; d--) {
    const k = x - y;
    const prev = Vs[d - 1];
    // Diagonal k - 1 of the previous row is at index k + d, k + 1 at k + d + 2.
    const idx = k + d;
    const xDel = prev[idx];
    const xIns = prev[idx + 2];
    const canDel = xDel >= 0 && xDel < n;
    const canIns = xIns >= 0 && xIns - k <= m;
    const byDel = canDel ? xDel + 1 : NONE;
    const byIns = canIns ? xIns : NONE;
    let del;
    let x0;
    if (byDel >= byIns) {
      del = true;
      x0 = xDel + 1;
    } else {
      del = false;
      x0 = xIns;
    }
    const y0 = x0 - k;
    const snake = x - x0;
    if (snake > 0) rev.push({ kind: KEEP, count: snake });
    if (del) {
      rev.push({ kind: DELETE, count: 1 });
      x = xDel;
      y = y0;
    } else {
      rev.push({ kind: INSERT, count: 1 });
      x = x0;
      y = y0 - 1;
    }
  }
  if (x > 0) rev.push({ kind: KEEP, count: x });

  rev.reverse();
  const runs = [];
  for (const s of rev) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === s.kind) last.count += s.count;
    else runs.push({ kind: s.kind, count: s.count });
  }
  return runs;
}

// ---------------------------------------------------------------- the patch

/**
 * One run of lines as the patch writes it: the op before every line, a
 * newline, and "%" on a line of its own when the run's last line had none.
 * The run covers text[starts[i] .. starts[j]]; only its last line can lack
 * a newline, and only when it is the text's last line.
 */
function writtenRun(out, op, text, starts, i, j) {
  const body = text.slice(starts[i], starts[j]);
  if (body.length === 0) return;
  if (body.charCodeAt(body.length - 1) === 10) {
    out.push(op + body.slice(0, -1).replace(/\n/g, '\n' + op) + '\n');
  } else {
    out.push(op + body.replace(/\n/g, '\n' + op) + '\n%\n');
  }
}

/** make.fun's own patch of input.old into input.new. */
function diffPatch(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('solve: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;
  const map = new Map();
  const a = intern(oldText, map);
  const b = intern(newText, map);
  const n = a.n;
  const m = b.n;
  const aIds = a.ids;
  const bIds = b.ids;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(aIds.subarray(prefix, n - suffix), bIds.subarray(prefix, m - suffix)));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      if (at < c.o) {
        writtenRun(out, '=', oldText, a.starts, at, c.o);
        at = c.o;
      }
      if (c.dels > 0) writtenRun(out, '-', oldText, a.starts, c.o, c.o + c.dels);
      if (c.ins > 0) writtenRun(out, '+', newText, b.starts, c.p, c.p + c.ins);
      at = c.o + c.dels;
    }
    if (at < oldEnd) writtenRun(out, '=', oldText, a.starts, at, oldEnd);
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  return diffPatch(input);
}
