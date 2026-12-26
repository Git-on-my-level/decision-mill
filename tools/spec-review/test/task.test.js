import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { normalizeTask, parseItems, loadTask, discoverTasks } from "../lib/task.js";
import { REPO } from "./helpers.js";

test("Unsure is always added, keys fill in, blind defaults on", () => {
  const { task, errors } = normalizeTask({ labels: [{ id: "useful" }, { id: "neutral" }, { id: "annoying" }] }, "x");
  assert.deepEqual(errors, []);
  assert.deepEqual(task.labels.map((l) => [l.id, l.key]), [["useful", "1"], ["neutral", "2"], ["annoying", "3"], ["unsure", "4"]]);
  assert.equal(task.labels[3].abstain, true);
  assert.equal(task.blind, true);
  assert.equal(task.round_size, 40);
});

test("reserved and duplicate keys are errors", () => {
  const { errors } = normalizeTask({ labels: [{ id: "a", key: "j" }, { id: "b", key: "1" }, { id: "c", key: "1" }], fields: [{ id: "f", key: "u" }] }, "x");
  assert.ok(errors.some((e) => /reserved key 'j'/.test(e)));
  assert.ok(errors.some((e) => /bound twice/.test(e)));
  assert.ok(errors.some((e) => /field 'f' uses reserved key 'u'/.test(e)));
});

test("items: duplicates and bad JSON are errors with line numbers; drift is a warning", () => {
  const { task } = normalizeTask({ labels: [{ id: "keep" }], models: [{ id: "m", verdict_path: "hidden.m.v" }] }, "x");
  const text = ['{"id":"a","content":{"type":"text","body":"x"}}', '{"id":"a"}', "nope", '{"id":"b","content":{"type":"video"},"hidden":{"m":{"v":"maybe"}},"media":[{"src":"../x"}]}'].join("\n");
  const r = parseItems(text, task);
  assert.equal(r.items.length, 2);
  assert.ok(r.errors.some((e) => /line 2: duplicate id/.test(e)));
  assert.ok(r.errors.some((e) => /line 3: invalid JSON/.test(e)));
  assert.ok(r.warnings.some((e) => /unknown content.type/.test(e)));
  assert.ok(r.warnings.some((e) => /verdict 'maybe' is not a label id/.test(e)));
  assert.ok(r.warnings.some((e) => /media src/.test(e)));
});

test("the bundled demo task loads clean", () => {
  const [t] = discoverTasks([path.join(REPO, "examples/labels")]);
  assert.equal(t.id, "demo-task");
  const { items, errors, warnings } = loadTask(t.dir, t.id);
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
  assert.equal(items.length, 12);
});

test("summary layout: summary first by default; open and collapsed opt out", () => {
  assert.equal(normalizeTask({ labels: [{ id: "a" }] }, "x").task.summary, "first");
  assert.equal(normalizeTask({ labels: [{ id: "a" }], summary: "open" }, "x").task.summary, "open");
  assert.equal(normalizeTask({ labels: [{ id: "a" }], summary: "collapsed" }, "x").task.summary, "collapsed");
  assert.equal(normalizeTask({ labels: [{ id: "a" }], summary: "sideways" }, "x").task.summary, "first");
});

test("choice field options tolerate null entries without crashing", () => {
  const { task, errors } = normalizeTask({
    labels: [{ id: "keep" }],
    fields: [{ id: "cat", type: "choice", options: [null, "a", { id: "b", label: "B" }, {}] }],
  }, "x");
  assert.deepEqual(errors, []);
  assert.deepEqual(task.fields[0].options, [{ id: "a", label: "a" }, { id: "b", label: "B" }]);
});

test("normalizeTask rejects array/Date root and preserves falsy scalar ids; parseItems flags backslash media and empty/boolean scores", () => {
  assert.ok(normalizeTask(["not-a-map"], "x").errors.some((e) => /must be a mapping/.test(e)));
  assert.ok(normalizeTask(new Date(), "x").errors.some((e) => /must be a mapping/.test(e)));
  const { task, errors } = normalizeTask({
    labels: [{ id: 0, label: 0 }, { id: false }],
    fields: [{ id: 0, type: "choice", options: [{ id: 0, label: 0 }, { id: false }] }],
    models: [{ id: 0, score_path: "hidden.s" }],
  }, "x");
  assert.deepEqual(errors, []);
  assert.equal(task.labels[0].id, "0");
  assert.equal(task.labels[0].label, "0");
  assert.equal(task.labels[1].id, "false");
  assert.equal(task.fields[0].id, "0");
  assert.deepEqual(task.fields[0].options, [{ id: "0", label: "0" }, { id: "false", label: "false" }]);
  assert.equal(task.models[0].id, "0");
  const lines = [
    JSON.stringify({ id: "ok0", content: { type: "text", body: "a" }, hidden: { s: 0 } }),
    JSON.stringify({ id: "bad1", content: { type: "text", body: "a" }, hidden: { s: "" }, media: [{ src: "media\\..\\secret" }] }),
    JSON.stringify({ id: "bad2", content: { type: "text", body: "a" }, hidden: { s: false } }),
  ].join("\n");
  const parsed = parseItems(lines, task);
  assert.ok(!parsed.warnings.some((w) => w.startsWith("ok0:")), "numeric 0 score is valid");
  assert.ok(parsed.warnings.some((w) => /bad1: media src/.test(w)));
  assert.ok(parsed.warnings.some((w) => /bad1: model '0' score '' is not a number/.test(w)));
  assert.ok(parsed.warnings.some((w) => /bad2: model '0' score 'false' is not a number/.test(w)));
});

test("normalizeTask warns and nulls invalid model thresholds; parseItems flags whitespace/array scores", () => {
  for (const bad of ["", "   ", false, [], "high"]) {
    const { task, warnings } = normalizeTask({ labels: [{ id: "keep" }], models: [{ id: "m", score_path: "hidden.s", threshold: bad }] }, "t");
    assert.equal(task.models[0].threshold, null, `threshold=${JSON.stringify(bad)}`);
    assert.ok(warnings.some((w) => /model 'm': threshold/.test(w)), `threshold=${JSON.stringify(bad)}`);
  }
  const { task } = normalizeTask({ labels: [{ id: "keep" }], models: [{ id: "m", score_path: "hidden.s", threshold: 0 }] }, "t");
  assert.equal(task.models[0].threshold, 0);
  const parsed = parseItems([
    JSON.stringify({ id: "ws", content: { type: "text", body: "a" }, hidden: { s: "   " } }),
    JSON.stringify({ id: "arr", content: { type: "text", body: "a" }, hidden: { s: [0.5] } }),
  ].join("\n"), task);
  assert.ok(parsed.warnings.some((w) => /ws: model 'm' score/.test(w)));
  assert.ok(parsed.warnings.some((w) => /arr: model 'm' score/.test(w)));
});
