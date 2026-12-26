import test from "node:test";
import assert from "node:assert/strict";
import { computeResults, thresholdCurve, truthMap } from "../lib/results.js";
import { wilson } from "../lib/stats.js";
import { normalizeTask } from "../lib/task.js";
import { foldRows } from "../lib/labelstore.js";

const { task } = normalizeTask({
  labels: [{ id: "keep" }, { id: "noise" }, { id: "unsure" }],
  models: [
    { id: "ranker", score_path: "hidden.r.p", verdict_path: "hidden.r.v", threshold: 0.5, positive_label: "noise" },
    { id: "lite", verdict_path: "hidden.l.v" },
  ],
}, "t");
// 6 items: scores and verdicts chosen so the expected numbers are easy by hand.
const items = [
  { id: "a", stratum: "lo", hidden: { r: { p: 0.1, v: "keep" }, l: { v: "keep" } } },
  { id: "b", stratum: "lo", hidden: { r: { p: 0.2, v: "keep" }, l: { v: "noise" } } },
  { id: "c", stratum: "hi", hidden: { r: { p: 0.7, v: "noise" }, l: { v: "noise" } } },
  { id: "d", stratum: "hi", hidden: { r: { p: 0.9, v: "noise" }, l: { v: "noise" } } },
  { id: "e", stratum: "hi", hidden: { r: { p: 0.6, v: "noise" }, l: {} } },
  { id: "f", stratum: "lo", hidden: { r: { p: 0.3, v: "keep" }, l: { v: "keep" } } },
];
const lab = (rows) => ({ reviewers: Object.fromEntries(Object.entries(rows).map(([n, r]) => [n, { states: foldRows(r) }])) });
const h = (id, label, at = "2026-01-01") => ({ item_id: id, label, source: "human", at });
const s = (id, label) => ({ item_id: id, label, source: "model-standin", at: "2026-01-02" });

const labels = lab({
  me: [h("a", "keep"), h("b", "keep"), h("c", "noise"), h("d", "keep"), h("e", "unsure"), h("f", "noise"), h("f", null), h("f", "keep")],
  bot: [s("a", "keep"), s("b", "noise"), s("c", "noise"), s("d", "noise"), s("e", "noise"), s("f", "keep")],
});

test("agreement, confusion, unsure excluded", () => {
  const r = computeResults({ task, items, labels, reviewer: "me" });
  assert.equal(r.counts.humanLabeled, 6);
  assert.equal(r.counts.humanAbstained, 1);
  const ranker = r.models.find((m) => m.id === "ranker");
  // truth: a keep, b keep, c noise, d keep, f keep (e unsure). ranker: keep keep noise noise keep
  assert.equal(ranker.compared, 5);
  assert.equal(ranker.agree, 4);
  assert.deepEqual(ranker.confusion, { keep: { keep: 3, noise: 1 }, noise: { noise: 1 } });
  assert.deepEqual(ranker.disagreements.map((d) => d.item_id), ["d"]);
  assert.deepEqual(ranker.perStratum, { lo: { compared: 3, agree: 3 }, hi: { compared: 2, agree: 1 } });
  const lite = r.models.find((m) => m.id === "lite");
  assert.equal(lite.compared, 5);
  assert.equal(lite.agree, 3); // b and d wrong
  assert.equal(lite.missing, 0, "e has no lite verdict but e is unsure, so it never counts");
});

test("stand-ins are graded against human labels only", () => {
  const r = computeResults({ task, items, labels, reviewer: "me", fill: true });
  const bot = r.models.find((m) => m.id === "bot");
  assert.equal(bot.kind, "standin");
  assert.equal(bot.compared, 5);
  assert.equal(bot.agree, 3);
  assert.equal(bot.labeled, 6);
});

test("fill uses stand-in labels only where no human label exists", () => {
  const partial = lab({ me: [h("a", "noise")], bot: [s("a", "keep"), s("b", "noise")] });
  const t = truthMap({ task, labels: partial, reviewer: "me", fill: true });
  assert.equal(t.get("a").label, "noise", "human outranks stand-in");
  assert.equal(t.get("a").filled, false);
  assert.equal(t.get("b").label, "noise");
  assert.equal(t.get("b").filled, true);
  const r = computeResults({ task, items, labels: partial, reviewer: "me", fill: true });
  assert.equal(r.counts.humanLabeled, 1);
  assert.equal(r.counts.filled, 1);
});

test("threshold curve: bins, sweep, safest threshold", () => {
  const r = computeResults({ task, items, labels, reviewer: "me" });
  const cv = r.models.find((m) => m.id === "ranker").curve;
  assert.equal(cv.positive_label, "noise");
  assert.equal(cv.n, 5);
  assert.equal(cv.positives, 1);
  const bin7 = cv.bins.find((b) => b.lo <= 0.7 && 0.7 < b.hi);
  assert.equal(bin7.n, 1); assert.equal(bin7.positive, 1);
  const at = (th) => cv.sweep.find((x) => Math.abs(x.threshold - th) < 1e-9);
  assert.deepEqual({ ...at(0.5), current: undefined }, { threshold: 0.5, flagged: 2, tp: 1, fp: 1, fn: 0, tn: 3, agree: 4, rate: 0.8, current: undefined });
  assert.equal(at(0.5).current, true);
  // highest human "keep" score is d at 0.9, so only a threshold above 0.9 flags no keeps
  assert.ok(cv.safest.threshold > 0.9);
  assert.equal(cv.safest.fp, 0);
});

test("positive label inferred from verdicts when not set", () => {
  const { task: t2 } = normalizeTask({ labels: [{ id: "keep" }, { id: "noise" }], models: [{ id: "r", score_path: "hidden.r.p", verdict_path: "hidden.r.v", threshold: 0.5 }] }, "t");
  const r = computeResults({ task: t2, items, labels, reviewer: "me" });
  assert.equal(r.models[0].curve.positive_label, "noise");
});

test("wilson interval is sane at the edges", () => {
  assert.deepEqual(wilson(0, 0), [0, 1]);
  const [lo, hi] = wilson(10, 10);
  assert.ok(lo > 0.65 && hi === 1);
  const [a, b] = wilson(50, 100);
  assert.ok(Math.abs(a - 0.404) < 0.01 && Math.abs(b - 0.596) < 0.01);
});

test("usefulness reads one-sided and empty label sets", () => {
  const empty = computeResults({ task, items, labels: lab({}), reviewer: null });
  assert.equal(empty.usefulness.verdict, "empty");
  const same = lab({ me: ["a", "b", "c", "d", "f"].map((id) => h(id, "keep")) });
  assert.equal(computeResults({ task, items, labels: same, reviewer: "me" }).usefulness.verdict, "one-sided");
  const r = computeResults({ task, items, labels, reviewer: "me" });
  assert.match(r.usefulness.headline, /disagree with at least one model/);
});

test("thresholdCurve returns null without a positive label", () => {
  assert.equal(thresholdCurve({ score_path: "hidden.r.p" }, items, new Map(), null), null);
});

test("orphan label rows for removed items are excluded from labelDist and filled; usefulness uses labelsFor", () => {
  const withOrphans = lab({
    me: [h("a", "keep"), h("deleted-item", "noise")],
    bot: [s("b", "keep"), s("deleted-standin", "noise")],
  });
  const r = computeResults({ task, items, labels: withOrphans, reviewer: "me", fill: true });
  assert.equal(r.counts.humanLabeled, 1);
  assert.deepEqual(r.counts.labelDist, { keep: 1 });
  assert.equal(r.counts.filled, 1);
  assert.ok(r.usefulness.lines.some((l) => /more labels for ±7pp/.test(l)), "labelsFor computes sample-size hint");
});

test("null/empty/boolean scores are treated as missing rather than 0, while 0 is preserved", () => {
  const { task: scoredTask } = normalizeTask({
    labels: [{ id: "keep" }, { id: "noise" }],
    models: [{ id: "m", score_path: "hidden.s", threshold: 0.5, positive_label: "noise", negative_label: "keep" }],
  }, "t");
  const scoredItems = [
    { id: "zero", hidden: { s: 0 } },
    { id: "missing", hidden: { s: null } },
    { id: "empty", hidden: { s: "" } },
    { id: "bool", hidden: { s: false } },
    { id: "hi", hidden: { s: 0.8 } },
  ];
  const scoredLabels = lab({ me: scoredItems.map((it) => h(it.id, it.id === "hi" ? "noise" : "keep")) });
  const r = computeResults({ task: scoredTask, items: scoredItems, labels: scoredLabels, reviewer: "me" });
  const m = r.models[0];
  assert.equal(m.compared, 2, "only numeric 0 and 0.8 are scored");
  assert.equal(m.missing, 3, "null, empty string, and false are missing");
  assert.equal(m.agree, 2);
  assert.equal(m.curve.n, 2);
});

test("truthMap honors explicit reviewer without falling back to others; all-unsure usefulness and non-numeric threshold/scores", () => {
  // Explicit reviewer with no labels must not inherit another reviewer's labels.
  const tAlice = truthMap({ task, labels, reviewer: "alice" });
  assert.equal(tAlice.size, 0);
  const rAlice = computeResults({ task, items, labels, reviewer: "alice" });
  assert.equal(rAlice.counts.humanLabeled, 0);
  assert.equal(rAlice.usefulness.verdict, "empty");
  // Same consistency in wavesResults when waves.reviewer has 0 labels while another human has labels.
  const { task: wtask } = normalizeTask({
    labels: [{ id: "keep" }, { id: "noise" }, { id: "unsure" }],
    models: [{ id: "lite", verdict_path: "hidden.l.v" }],
    waves: { reviewer: "alice", count: 2, size: 2 },
  }, "wt");
  const wr = computeResults({ task: wtask, items, labels, reviewer: null, waves: [] });
  assert.equal(wr.waves.final.human, 0);
  assert.equal(wr.waves.final.models[0].humanOnly.compared, 0);

  // All-unsure human labels report verdict "empty", not "useful" with "all 0 of your labels".
  const onlyUnsure = lab({ me: [h("a", "unsure"), h("b", "unsure")] });
  const ru = computeResults({ task, items, labels: onlyUnsure, reviewer: "me" });
  assert.equal(ru.usefulness.verdict, "empty");
  assert.match(ru.usefulness.headline, /Only unsure labels/);
  assert.ok(ru.usefulness.lines.some((l) => /2 marked unsure/.test(l)));

  // Stand-in r.labeled excludes orphan rows for removed items; whitespace/array scores treated as missing; non-numeric threshold ignored.
  const withOrphanStandin = lab({ me: [h("a", "keep")], bot: [s("a", "keep"), s("removed-id", "noise")] });
  const ro = computeResults({ task, items, labels: withOrphanStandin, reviewer: "me" });
  assert.equal(ro.models.find((m) => m.id === "bot").labeled, 1);

  const curve = thresholdCurve({ score_path: "hidden.r.p", threshold: "bad" }, [
    { id: "a", hidden: { r: { p: 0.2 } } },
    { id: "b", hidden: { r: { p: "   " } } },
    { id: "c", hidden: { r: { p: [] } } },
  ], truthMap({ task, labels: lab({ me: [h("a", "keep"), h("b", "keep"), h("c", "noise")] }), reviewer: "me" }), "noise");
  assert.equal(curve.n, 1);
  assert.ok(curve.sweep.every((row) => Number.isFinite(row.threshold) && !row.current));
});
