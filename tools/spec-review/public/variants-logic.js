/* decision-mill — pure helpers for the `variants` content type (versions of the
   same thing side by side): tokenize each text, align it with every other
   version by longest common subsequence, and mark the tokens that fewer than half
   of the other versions support. No DOM here, so the same file is a plain browser
   script (global `VariantsLogic`) and importable by the tests. */
"use strict";
(() => {

// Scripts written without spaces: one token per character, so "a different
// word" can be pinned down instead of flagging a whole sentence.
const SPACELESS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const PIECE = /([\p{L}\p{N}\p{M}]+(?:['’][\p{L}]+)?)|([^\p{L}\p{N}\p{M}]+)/gu;

const norm = (s) => String(s).normalize("NFKC").toLowerCase();

// Split a text into pieces that concatenate back to the original. Word pieces
// carry `key` (the compared form); the rest (spaces, punctuation) have none.
function tokenize(text) {
  const out = [];
  for (const m of String(text ?? "").matchAll(PIECE)) {
    if (!m[1]) { out.push({ text: m[2], key: null }); continue; }
    if (SPACELESS.test(m[1])) {
      for (const ch of m[1]) out.push({ text: ch, key: norm(ch) });
    } else out.push({ text: m[1], key: norm(m[1]) });
  }
  return out;
}

// Longest common subsequence of two key arrays; returns the matched index pairs.
// Common prefix/suffix are trimmed first; a middle larger than MAX_CELLS anchors
// on unique shared tokens (patience LIS) and aligns any remaining oversized gap
// with a bounded forward lookahead so large nearly-identical transcripts keep
// their shared interior aligned without O(n·m) memory or tab freezes.
const MAX_CELLS = 4_000_000;
const GREEDY_WINDOW = 256;

function uniqueAnchors(a, a0, a1, b, b0, b1) {
  const posA = new Map();
  for (let i = a0; i < a1; i++) posA.set(a[i], posA.has(a[i]) ? -1 : i);
  const posB = new Map();
  for (let j = b0; j < b1; j++) posB.set(b[j], posB.has(b[j]) ? -1 : j);
  const cand = [];
  for (let i = a0; i < a1; i++) {
    if (posA.get(a[i]) !== i) continue;
    const j = posB.get(a[i]);
    if (j != null && j >= 0) cand.push([i, j]);
  }
  if (!cand.length) return [];
  // Longest increasing subsequence on j (patience sorting).
  const tails = [];
  const prev = new Int32Array(cand.length).fill(-1);
  for (let k = 0; k < cand.length; k++) {
    const j = cand[k][1];
    let lo = 0, hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cand[tails[mid]][1] < j) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[k] = tails[lo - 1];
    tails[lo] = k;
  }
  const out = [];
  for (let cur = tails[tails.length - 1]; cur >= 0; cur = prev[cur]) out.push(cand[cur]);
  out.reverse();
  return out;
}

function greedyAlign(a, a0, a1, b, b0, b1, pairs) {
  let i = a0, j = b0;
  while (i < a1 && j < b1) {
    if (a[i] === b[j]) { pairs.push([i++, j++]); continue; }
    let bestI = -1, bestJ = -1, bestDist = Infinity;
    const maxDi = Math.min(GREEDY_WINDOW, a1 - i);
    const maxDj = Math.min(GREEDY_WINDOW, b1 - j);
    for (let di = 0; di < maxDi && di < bestDist; di++) {
      for (let dj = 0; dj < maxDj && di + dj < bestDist; dj++) {
        if (a[i + di] === b[j + dj]) { bestI = i + di; bestJ = j + dj; bestDist = di + dj; break; }
      }
    }
    if (bestI >= 0) { pairs.push([bestI, bestJ]); i = bestI + 1; j = bestJ + 1; }
    else { i += maxDi; j += maxDj; }
  }
}

function alignRange(a, a0, a1, b, b0, b1, pairs) {
  let pre = 0;
  while (a0 + pre < a1 && b0 + pre < b1 && a[a0 + pre] === b[b0 + pre]) pre++;
  let suf = 0;
  while (a1 - suf > a0 + pre && b1 - suf > b0 + pre && a[a1 - 1 - suf] === b[b1 - 1 - suf]) suf++;
  for (let k = 0; k < pre; k++) pairs.push([a0 + k, b0 + k]);
  const ma0 = a0 + pre, ma1 = a1 - suf, mb0 = b0 + pre, mb1 = b1 - suf;
  const n = ma1 - ma0, m = mb1 - mb0;
  if (n > 0 && m > 0) {
    if (n * m <= MAX_CELLS) {
      const w = m + 1;
      const dp = new Uint32Array((n + 1) * w);
      for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
        dp[i * w + j] = a[ma0 + i] === b[mb0 + j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      let i = 0, j = 0;
      while (i < n && j < m) {
        if (a[ma0 + i] === b[mb0 + j]) { pairs.push([ma0 + i, mb0 + j]); i++; j++; }
        else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) i++;
        else j++;
      }
    } else {
      const anchors = uniqueAnchors(a, ma0, ma1, b, mb0, mb1);
      if (anchors.length) {
        let curA = ma0, curB = mb0;
        for (const [ai, bi] of anchors) {
          if (ai > curA && bi > curB) alignRange(a, curA, ai, b, curB, bi, pairs);
          pairs.push([ai, bi]);
          curA = ai + 1; curB = bi + 1;
        }
        if (curA < ma1 && curB < mb1) alignRange(a, curA, ma1, b, curB, mb1, pairs);
      } else {
        greedyAlign(a, ma0, ma1, b, mb0, mb1, pairs);
      }
    }
  }
  for (let k = suf - 1; k >= 0; k--) pairs.push([a1 - 1 - k, b1 - 1 - k]);
}

function lcsPairs(a, b) {
  if (!a.length || !b.length) return [];
  const pairs = [];
  alignRange(a, 0, a.length, b, 0, b.length, pairs);
  return pairs;
}

// For each variant: its pieces, each word piece flagged `odd` when fewer than
// half of the other variants (rounded up: with one other, that one) say it at
// that point; plus `same`, the ids of variants with exactly the same words.
// A one-word-per-version disagreement therefore shows on the minority only.
function analyze(variants) {
  const toks = variants.map((v) => tokenize(v.text));
  const keys = toks.map((t) => t.filter((p) => p.key != null).map((p) => p.key));
  const support = keys.map((k) => new Array(k.length).fill(0));
  for (let i = 0; i < variants.length; i++) for (let j = i + 1; j < variants.length; j++) {
    for (const [x, y] of lcsPairs(keys[i], keys[j])) { support[i][x]++; support[j][y]++; }
  }
  const others = variants.length - 1;
  return variants.map((v, i) => {
    let k = 0;
    const pieces = toks[i].map((p) => {
      if (p.key == null) return { text: p.text, odd: false };
      const s = support[i][k++];
      return { text: p.text, odd: others > 0 && s * 2 < others };
    });
    const same = variants.filter((_, j) => j !== i && keys[j].length === keys[i].length && keys[j].every((w, x) => w === keys[i][x])).map((x) => x.id);
    return { id: v.id, pieces, words: keys[i].length, odd: pieces.filter((p) => p.odd).length, same };
  });
}

// Merge adjacent pieces of the same kind so a marked phrase is one <mark>.
function runs(pieces) {
  const out = [];
  for (const p of pieces) {
    const last = out[out.length - 1];
    if (last && last.odd === p.odd) last.text += p.text;
    else out.push({ text: p.text, odd: p.odd });
  }
  // A lone space or punctuation between two marked runs belongs to the mark.
  for (let i = 1; i < out.length - 1; i++) {
    if (!out[i].odd && out[i - 1].odd && out[i + 1].odd && !/[\p{L}\p{N}]/u.test(out[i].text)) out[i].odd = true;
  }
  const merged = [];
  for (const r of out) {
    const last = merged[merged.length - 1];
    if (last && last.odd === r.odd) last.text += r.text; else merged.push({ ...r });
  }
  return merged;
}

const api = { tokenize, analyze, runs };
globalThis.VariantsLogic = api;
})();
