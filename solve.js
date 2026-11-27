// A fast drop-in for makefun-diff 1.0.0: the same patch, byte for byte, from the same
// Myers search with the same tie-breaks — but the search runs on line ids in typed
// arrays instead of on path objects, so it allocates nothing at all while it runs.
// Nothing is cached from one case to the next: every call builds its own tables.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** How many lines a text holds: cut after every '\n'; a last line without one counts too. */
function countLines(text) {
  if (text.length === 0) return 0;
  let n = 0;
  let i = -1;
  while ((i = text.indexOf('\n', i + 1)) !== -1) n++;
  return text.endsWith('\n') ? n : n + 1;
}

/** The line count of a text already split on '\n'. */
function splitCount(parts) {
  if (parts.length === 1 && parts[0] === '') return 0;
  return parts[parts.length - 1] === '' ? parts.length - 1 : parts.length;
}

/**
 * The runs of the edit script of the middle slice, as [kind, count] in order, where
 * kind is KEEP, DELETE or INSERT. The middle is the lines of idA/idB between a0/a1
 * and b0/b1 (n = a1 - a0 old lines, m = b1 - b0 new ones). This is the reference's
 * greedy Myers search, restated on furthest-x arrays: for d edits and diagonal
 * k = x - y, the furthest old-lines-consumed a path of d edits reaches is one past
 * the (d - 1)-point on k - 1 (a deletion) or the (d - 1)-point on k + 1 (an
 * insertion), whichever lies further into the old text, the deletion when both
 * reach one point; a step past either text's end is no candidate, no edge diagonal
 * is pruned, and every step is followed as far as equal lines run. The first path
 * to reach both ends is the script. Vs[d] keeps every d's furthest-x row so the
 * path can be walked back with exactly the same choices.
 */
function middleRuns(idA, idB, a0, a1, b0, b1) {
  const n = a1 - a0;
  const m = b1 - b0;
  // d = 0: the opening snake, from (0, 0) over every equal line in both.
  const first = new Uint32Array(3);
  let x = 0;
  let y = 0;
  while (x < n && y < m && idA[a0 + x] === idB[b0 + y]) {
    x++;
    y++;
  }
  first[1] = x + 1;
  // Vs[d] holds d's furthest-x row as Uint32Array, one past the furthest x
  // (0 meaning no path reached that diagonal), so no row needs filling.
  const Vs = [first];
  let D = -1;
  if (x === n && y === m) {
    D = 0;
  } else {
    outer: for (let d = 1; d <= n + m; d++) {
      const vd = new Uint32Array(2 * d + 3);
      const pv = Vs[d - 1];
      const pvLen = 2 * d - 1;
      // jDel, jIns and jCur walk the rows two at a time with k, so no index
      // is recomputed inside the loop.
      let jDel = -1;
      let jIns = 1;
      let jCur = 1;
      for (let k = -d; k <= d; k += 2) {
        const xm1 = jDel >= 0 ? pv[jDel] - 1 : -1;
        const xp1 = jIns <= pvLen ? pv[jIns] - 1 : -1;
        // The step's furthest point into the old text: one past the
        // deletion source, or the insertion source as it stands; the
        // deletion wins a tie, since the insertion only replaces it when
        // strictly further.
        x = -1;
        if (xm1 >= 0 && xm1 < n) {
          const t = xm1 + 1;
          if (t > x) x = t;
        }
        if (xp1 >= 0 && xp1 - k - 1 < m) {
          if (xp1 > x) x = xp1;
        }
        if (x >= 0) {
          y = x - k;
          while (x < n && y < m && idA[a0 + x] === idB[b0 + y]) {
            x++;
            y++;
          }
          vd[jCur] = x + 1;
          if (x === n && y === m) {
            D = d;
            Vs.push(vd);
            break outer;
          }
        }
        jDel += 2;
        jIns += 2;
        jCur += 2;
      }
      Vs.push(vd);
    }
  }
  if (D < 0) throw new Error('diff: the search ended without reaching both ends');
  // Walk the path back: at (d, k, x) the step before the snake was the candidate
  // further into the old text, the deletion on a tie, exactly as the search chose.
  const rev = [];
  x = n;
  let k = n - m;
  for (let d = D; d > 0; d--) {
    const pv = Vs[d - 1];
    // Rows store one past the furthest x, so a stored 0 is no path.
    const xm1 = k + d - 1 >= 1 ? pv[k + d - 1] - 1 : -1;
    const xp1 = k + d + 1 <= 2 * d - 1 ? pv[k + d + 1] - 1 : -1;
    let preDel = -1;
    let preIns = -1;
    if (xm1 >= 0 && xm1 < n) preDel = xm1 + 1;
    if (xp1 >= 0 && xp1 - k - 1 < m) preIns = xp1;
    if (preDel >= preIns) {
      if (x - preDel > 0) rev.push([KEEP, x - preDel]);
      rev.push([DELETE, 1]);
      x = xm1;
      k -= 1;
    } else {
      if (x - preIns > 0) rev.push([KEEP, x - preIns]);
      rev.push([INSERT, 1]);
      x = xp1;
      k += 1;
    }
  }
  if (x > 0) rev.push([KEEP, x]);
  // Reverse into forward order, joining runs of one kind.
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const r = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === r[0]) last[1] += r[1];
    else runs.push([r[0], r[1]]);
  }
  return runs;
}

/** One line as the patch writes it: its op, the line, a newline, and '%' on a line of its own when it had none. */
function written(op, parts, i) {
  const part = parts[i];
  return i < parts.length - 1 ? op + part + '\n' : op + part + '\n%\n';
}

/** makefun-diff 1.0.0's answer for one case's input: its patch of { old, new }. */
export function run(input) {
  const oldText = input.old;
  const newText = input.new;
  if (oldText === newText) {
    const n = countLines(oldText);
    return `${FORMAT} old=${n} new=${n} hunks=0 deleted=0 inserted=0\n`;
  }
  const partsA = oldText.split('\n');
  const partsB = newText.split('\n');
  const nA = splitCount(partsA);
  const nB = splitCount(partsB);
  // Line ids: two lines are equal exactly when their text and their newline match,
  // so an id is the interned text times two plus one when the line ends in '\n'
  // (only a text's last line can lack one). Ids make every comparison an integer one.
  const intern = new Map();
  let nextId = 0;
  const idA = new Int32Array(nA);
  for (let i = 0; i < nA; i++) {
    const part = partsA[i];
    let base = intern.get(part);
    if (base === undefined) {
      base = nextId++;
      intern.set(part, base);
    }
    idA[i] = base * 2 + (i < partsA.length - 1 ? 1 : 0);
  }
  const idB = new Int32Array(nB);
  for (let i = 0; i < nB; i++) {
    const part = partsB[i];
    let base = intern.get(part);
    if (base === undefined) {
      base = nextId++;
      intern.set(part, base);
    }
    idB[i] = base * 2 + (i < partsB.length - 1 ? 1 : 0);
  }
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < nA && prefix < nB && idA[prefix] === idB[prefix]) prefix++;
  let suffix = 0;
  while (suffix < nA - prefix && suffix < nB - prefix && idA[nA - 1 - suffix] === idB[nB - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  runs.push(...middleRuns(idA, idB, prefix, nA - suffix, prefix, nB - suffix));
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two kept lines.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r[0] === KEEP) {
      o += r[1];
      p += r[1];
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r[0] === DELETE) {
      c.dels += r[1];
      o += r[1];
      deleted += r[1];
    } else {
      c.ins += r[1];
      p += r[1];
      inserted += r[1];
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h === undefined ? undefined : h[h.length - 1];
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${nA} new=${nB} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, nA - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', partsA, at));
      for (let i = 0; i < c.dels; i++) out.push(written('-', partsA, c.o + i));
      for (let i = 0; i < c.ins; i++) out.push(written('+', partsB, c.p + i));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', partsA, at));
  }
  return out.join('');
}
