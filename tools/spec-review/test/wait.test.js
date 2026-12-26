// Waiting for the human without polling: the long-poll endpoints, wait.js and
// `labels.js wait`, and their exit codes (0 satisfied, 2 timeout, 1 error).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import * as yaml from "js-yaml";
import { parseDuration, parseUntil, requestTimeout, waitLoop, watchLoop, longPoll } from "../lib/wait.js";
import { labelCondition, labelWaitState } from "../lib/label-api.js";
import { scopeState } from "../lib/spec-state.js";
import { copyExamples, startServer, freePort, TOOL, REPO } from "./helpers.js";

// Run a CLI asynchronously (the server under test runs in this process's event loop).
function run(script, args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: TOOL, env: { ...process.env, ...env } });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("exit", (status) => resolve({ status, stdout, stderr }));
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("durations and conditions parse; bad ones are refused", () => {
  assert.equal(parseDuration("3h"), 10800);
  assert.equal(parseDuration("1h30m"), 5400);
  assert.equal(parseDuration("45"), 45);
  assert.equal(parseDuration("2x"), null);
  assert.deepEqual(parseUntil("decided>=5", "spec"), { kind: "decided>=", n: 5 });
  assert.deepEqual(parseUntil("labeled:20", "label"), { kind: "labeled>=", n: 20 }, "shell-safe spelling");
  assert.deepEqual(parseUntil("all-decided", "spec"), { kind: "all-decided" });
  assert.match(parseUntil("labeled>=3", "spec").error, /not a spec-mode condition/);
  assert.match(parseUntil("wave-ready", "spec").error, /unknown until/);
  assert.match(parseUntil("all-decided", "label").error, /wave-ready \| round-done/);
});

test("label conditions: impossible waits are errors, round-done pins the starting round", () => {
  const st = { kind: "label", items: 4, labeled: 2, unit: "round", current: 2, rounds: [{ n: 1, size: 2, labeled: 2 }, { n: 2, size: 2, labeled: 0 }], waves: null, etag: "e1" };
  assert.match(labelCondition(st, { kind: "labeled>=", n: 9 }, {}).error, /can never hold/);
  assert.match(labelCondition(st, { kind: "wave-ready" }, {}).error, /uses rounds/);
  const base = {};
  assert.equal(labelCondition(st, { kind: "round-done" }, base).done, false);
  assert.equal(base.round, 2);
  assert.equal(labelCondition({ ...st, rounds: [st.rounds[0], { n: 2, size: 2, labeled: 2 }], current: null }, { kind: "round-done" }, base).done, true);
  const ch = {};
  assert.equal(labelCondition(st, { kind: "change" }, ch).done, false);
  assert.equal(labelCondition({ ...st, etag: "e2" }, { kind: "change" }, ch).done, true);
  assert.equal(labelCondition({ ...st, kind: "speakers" }, { kind: "done" }, {}).error, "speaker tasks support only labeled>=N and change");
});

test("waitLoop chains requests with the last etag and maps outcomes to exit codes", async () => {
  const urls = [];
  const replies = [{ status: "timeout", etag: "a" }, { status: "timeout", etag: "b" }, { status: "satisfied", etag: "c" }];
  const fetchImpl = async (u) => { urls.push(u); return { ok: true, status: 200, json: async () => replies.shift() }; };
  const r = await waitLoop({ totalS: 60, fetchImpl, buildUrl: ({ since }) => `x?since=${since}` });
  assert.equal(r.code, 0);
  assert.deepEqual(urls, ["x?since=null", "x?since=a", "x?since=b"]);
  const err = await waitLoop({ totalS: 60, fetchImpl: async () => ({ ok: false, status: 409, statusText: "Conflict", json: async () => ({ error: "never" }) }), buildUrl: () => "x" });
  assert.equal(err.code, 1);
  assert.match(err.message, /409: never/);
  const down = await waitLoop({ totalS: 60, fetchImpl: async () => { throw new Error("fetch failed"); }, buildUrl: () => "x" });
  assert.equal(down.code, 1);
  const to = await waitLoop({ totalS: 0, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ status: "timeout" }) }), buildUrl: () => "x" });
  assert.equal(to.code, 2);
});

test("waitLoop ends at its deadline when the server hangs, before or after the headers", async (t) => {
  const progress = { status: "timeout", etag: "a" };
  let hits = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/silent") return;
    if (req.url === "/stalled") { res.writeHead(200, { "content-type": "application/json" }); res.write("{"); return; }
    if (hits++ === 0) res.end(JSON.stringify(progress)); // "/later": answers once, then hangs
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  await Promise.all([["/silent", null], ["/stalled", null], ["/later", progress]].map(async ([p, body]) => {
    const started = Date.now();
    const r = await waitLoop({ totalS: 0.6, buildUrl: () => `http://127.0.0.1:${server.address().port}${p}` });
    const took = Date.now() - started;
    assert.deepEqual([r.code, r.body], [2, body], p);
    assert.ok(took >= 550 && took < 2000, `${p} took ${took} ms`);
  }));
});

test("waitLoop keeps asking until the deadline: a condition met just before it counts", async (t) => {
  const json = (res, code, body) => { res.writeHead(code); res.end(JSON.stringify(body)); };
  const started = Date.now();
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests++;
    const timeoutS = Number(new URL(req.url, "http://x").searchParams.get("timeout"));
    longPoll(req, res, json, { timeoutS, intervalMs: 50, check: () => ({ done: req.url.startsWith("/late") && Date.now() - started >= 1700, body: { etag: "a" } }) });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const wait = async (p) => {
    const r = await waitLoop({ totalS: 2, buildUrl: ({ timeout }) => `http://127.0.0.1:${server.address().port}${p}?timeout=${timeout}` });
    return { ...r, took: Date.now() - started };
  };
  // The first request comes back at 1.6 s, before the condition holds at 1.7 s.
  const [late, never] = await Promise.all([wait("/late"), wait("/never")]);
  assert.equal(late.code, 0, `gave up after ${late.took} ms`);
  assert.deepEqual([never.code, never.body.etag], [2, "a"]);
  assert.ok(never.took >= 1995 && never.took < 3000, `timed out after ${never.took} ms`);
  assert.ok(requests < 40, `${requests} requests`);
});

test("waitLoop asks the server to answer before the deadline, for any length of wait", async () => {
  const seen = [];
  const fetchImpl = async (u, { signal }) => { seen.push(Number(u)); assert.equal(signal.aborted, false); return { ok: true, status: 200, json: async () => ({ status: "satisfied" }) }; };
  for (const totalS of [0, 0.5, 10, 90 * 86400]) assert.equal((await waitLoop({ totalS, fetchImpl, buildUrl: ({ timeout }) => String(timeout) })).code, 0);
  assert.equal(seen[0], 0);
  assert.ok(seen[1] > 0.3 && seen[1] < 0.5, `${seen[1]}`);
  assert.ok(seen[2] > 9 && seen[2] <= 9.5, `${seen[2]}`);
  assert.equal(seen[3], 300);
});

const root = copyExamples();
// The demo task in waves mode, plus a copy in rounds mode, plus a pending task
// whose items have already landed (the stale `pending:` case).
const demo = path.join(root, "labels/demo-task");
fs.cpSync(demo, path.join(root, "labels/waves-task"), { recursive: true });
const wraw = yaml.load(fs.readFileSync(path.join(root, "labels/waves-task/task.yaml"), "utf8"));
fs.writeFileSync(path.join(root, "labels/waves-task/task.yaml"), yaml.dump({ ...wraw, waves: { count: 2, size: 3 } }));
fs.mkdirSync(path.join(root, "labels/stale-pending"));
fs.writeFileSync(path.join(root, "labels/stale-pending/task.yaml"), "title: Stale\nlabels: [{id: a}]\npending: |\n  Run fetch.sh.\n");
fs.writeFileSync(path.join(root, "labels/stale-pending/items.jsonl"), '{"id":"x","content":{"type":"text","body":"b"}}\n');
fs.mkdirSync(path.join(root, "labels/still-pending"));
fs.writeFileSync(path.join(root, "labels/still-pending/task.yaml"), "title: Still\nlabels: [{id: a}]\npending: |\n  Run fetch.sh.\n");
const srv = await startServer({ SPECS_DIR: path.join(root, "specs"), LABELS_ROOT: path.join(root, "labels"), REPO_ROOT: REPO, REVIEWER: "rev" });
test.after(async () => { await srv.stop(); fs.rmSync(root, { recursive: true, force: true }); });
const decide = (id, decision, detail) => srv.post(`/api/spec/todo-lists/item/${id}`, { action: "decision", decision, decision_detail: detail || null });

test("GET /api/specs/wait: timeout status, then satisfied as soon as the reviewer decides", async () => {
  let r = await srv.get("/api/specs/wait?until=decided>=1&timeout=0.3");
  assert.equal(r.status, 200);
  assert.equal(r.body.status, "timeout");
  assert.equal(r.body.counts.decided, 0);
  const etag = r.body.etag;
  const pending = srv.get(`/api/specs/wait?until=decided%3E%3D1&spec=todo-lists&timeout=20`);
  await sleep(300);
  await decide("DIV-TODO-002", "keep");
  r = await pending;
  assert.equal(r.body.status, "satisfied");
  assert.equal(r.body.spec, "todo-lists");
  assert.equal(r.body.counts.decided, 1);
  assert.notEqual(r.body.etag, etag);
  // change: since= an old etag is satisfied immediately; no since waits for the next write.
  r = await srv.get(`/api/specs/wait?until=change&since=${etag}&timeout=5`);
  assert.equal(r.body.status, "satisfied");
  r = await srv.get("/api/specs/wait?until=change&timeout=0.3");
  assert.equal(r.body.status, "timeout");
  assert.equal((await srv.get("/api/specs/wait?until=bogus")).status, 400);
  assert.equal((await srv.get("/api/specs/wait?spec=nope&timeout=0")).status, 404);
  assert.equal((await srv.get("/api/specs/wait?timeout=soon")).status, 400);
  await srv.post("/api/spec/todo-lists/item/DIV-TODO-002", { action: "undecide" });
});

test("wait.js: exits 0 when the condition holds, 2 on timeout, 1 when unreachable", async () => {
  let r = await run("wait.js", ["--url", srv.base, "--until", "all-decided", "--timeout", "1s"]);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stdout, /^timeout: all-decided not reached after 1s — 0\/7 decided/);
  const waiter = run("wait.js", ["--url", srv.base, "--until", "no-open", "--spec", "todo-lists", "--timeout", "30s"]);
  await sleep(400);
  for (const id of ["DIV-TODO-001", "DIV-TODO-003", "INV-TODO-001", "FC-TODO-001", "FEAT-TODO-001"]) await decide(id, "defer");
  await decide("DIV-TODO-002", "change", "change: collapse on both");
  r = await waiter;
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^satisfied: no-open — 1\/7 decided, 0 open, 5 deferred, 1 needs-metrics in .*\/todo-lists/);
  r = await run("wait.js", ["--url", `http://127.0.0.1:${await freePort()}`, "--timeout", "5s"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /server unreachable/);
  r = await run("wait.js", ["--url", srv.base, "--until", "labeled>=2"]);
  assert.equal(r.status, 1);
  r = await run("wait.js", ["--url", srv.base, "--until", "decided:1", "--json"]);
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).status, "satisfied");
});

test("GET /api/task/<id>/wait: wave-ready, labeled>=N, impossible conditions", async () => {
  let r = await srv.get("/api/task/demo-task/wait?until=wave-ready&timeout=0");
  assert.equal(r.status, 409, "a rounds task can never be wave-ready");
  r = await srv.get("/api/task/demo-task/wait?until=labeled>=99");
  assert.equal(r.status, 409);
  await srv.get("/api/task/waves-task"); // opening the task freezes wave 1
  r = await srv.get("/api/task/waves-task/wait?until=wave-ready&timeout=0.2");
  assert.equal(r.body.status, "timeout");
  assert.equal(r.body.waves.state, "labeling");
  const wave1 = (await srv.get("/api/task/waves-task")).body.rounds[0].ids;
  const pending = srv.get("/api/task/waves-task/wait?until=wave-ready&timeout=20");
  await sleep(300);
  for (const id of wave1) await srv.post("/api/task/waves-task/label", { item_id: id, label: "keep" });
  r = await pending;
  assert.equal(r.body.status, "satisfied");
  assert.equal(r.body.waves.state, "inferring");
  assert.equal(r.body.reviewer, "rev");
  assert.equal(r.body.labeled, 3);
});

test("labels.js wait: --url long-polls the server; without it, it watches the files", async () => {
  const waiter = run("labels.js", ["wait", "demo-task", "--url", srv.base, "--until", "round-done", "--timeout", "30s"]);
  await sleep(400);
  const round1 = (await srv.get("/api/task/demo-task")).body.rounds[0].ids;
  for (const id of round1) await srv.post("/api/task/demo-task/label", { item_id: id, label: "keep" });
  let r = await waiter;
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^satisfied: round-done — 6\/12 labeled by rev · round 2 of 2 current/);
  r = await run("labels.js", ["wait", path.join(root, "labels/demo-task"), "--until", "labeled:6", "--timeout", "5s"], { LABELS_ROOT: "" });
  assert.equal(r.status, 0, r.stderr);
  r = await run("labels.js", ["wait", path.join(root, "labels/demo-task"), "--until", "labeled:7", "--timeout", "1s"], { LABELS_ROOT: "" });
  assert.equal(r.status, 2);
  assert.match(r.stdout, /^timeout: labeled:7/);
  r = await run("labels.js", ["wait", "demo-task", "--url", srv.base, "--until", "wave-ready", "--timeout", "5s"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /uses rounds, not waves/);
  r = await run("labels.js", ["wait", "demo-task", "--url", srv.base, "--until", "everything"]);
  assert.equal(r.status, 1);
  r = await run("labels.js", ["wait", "demo-task", "--url", `http://127.0.0.1:${await freePort()}`, "--until", "done", "--timeout", "5s"]);
  assert.equal(r.status, 1);
});

test("a pending note is reported only while items are empty, and warns once items exist", async () => {
  const r = await srv.get("/api/tasks");
  const byId = Object.fromEntries(r.body.tasks.map((t) => [t.id, t]));
  assert.equal(byId["stale-pending"].pending, false);
  assert.equal(byId["stale-pending"].warnings, 1);
  assert.equal(byId["still-pending"].pending, true);
  const v = await run("validate.js", ["--labels", path.join(root, "labels")], { SPECS_DIR: "" });
  assert.match(v.stdout, /warn task stale-pending: pending note set but items present — remove it from task\.yaml/);
  assert.doesNotMatch(v.stdout, /warn task still-pending/);
});

test("waitLoop chains body.since across polls so until=commented does not false-fire", async () => {
  const urls = [];
  const replies = [
    { status: "timeout", etag: "task-etag", since: "comments-etag" },
    { status: "satisfied", etag: "task-etag-2", since: "comments-etag" },
  ];
  const r = await waitLoop({
    totalS: 60,
    fetchImpl: async (u) => { urls.push(u); return { ok: true, status: 200, json: async () => replies.shift() }; },
    buildUrl: ({ since }) => `x?since=${since}`,
  });
  assert.equal(r.code, 0);
  assert.deepEqual(urls, ["x?since=null", "x?since=comments-etag"]);
  // End-to-end: two short long-polls on until=commented with no new comment must time out, not false-satisfy.
  let polls = 0;
  const noComment = await waitLoop({
    totalS: 0.7,
    perRequestS: 0.2,
    buildUrl: ({ since, timeout }) => {
      polls++;
      const q = new URLSearchParams({ until: "commented", timeout: String(timeout) });
      if (since) q.set("since", since);
      return `${srv.base}/api/task/demo-task/wait?${q}`;
    },
  });
  assert.equal(noComment.code, 2, "must time out when no comment arrives");
  assert.ok(polls >= 2, `expected multiple chained polls, got ${polls}`);
});

test("parseDuration rejects Infinity overflow; waitLoop rejects non-object JSON; watchLoop covers all outcomes", async () => {
  assert.equal(parseDuration("9".repeat(400)), null);
  assert.equal(parseDuration(`${"9".repeat(400)}d`), null);
  assert.equal(requestTimeout("9".repeat(400)), null);
  for (const bad of [[], true, "ok", 42]) {
    const r = await waitLoop({ totalS: 5, fetchImpl: async () => ({ ok: true, status: 200, statusText: "OK", json: async () => bad }), buildUrl: () => "x" });
    assert.equal(r.code, 1, `non-object reply ${JSON.stringify(bad)}`);
  }
  // watchLoop: immediate, delayed satisfy, error return, thrown error, timeout.
  assert.equal((await watchLoop({ totalS: 1, intervalMs: 10, check: () => ({ done: true, body: { n: 1 } }) })).code, 0);
  let ticks = 0;
  const delayed = await watchLoop({ totalS: 2, intervalMs: 15, check: () => ({ done: ++ticks >= 3, body: { ticks } }) });
  assert.equal(delayed.code, 0);
  assert.equal(delayed.body.ticks, 3);
  assert.equal((await watchLoop({ totalS: 1, intervalMs: 10, check: () => ({ error: "nope", body: {} }) })).code, 1);
  assert.equal((await watchLoop({ totalS: 1, intervalMs: 10, check: () => { throw new Error("boom"); } })).code, 1);
  assert.equal((await watchLoop({ totalS: 0, intervalMs: 10, check: () => ({ done: false, body: { k: 1 } }) })).code, 2);
});

test("longPoll survives drained req streams and cancels immediately on client abort", async (t) => {
  const json = (res, code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  let drainedTicks = 0, abortTicks = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/drained") {
      req.resume(); // emits req.close immediately while res is still open
      longPoll(req, res, json, { timeoutS: 2, intervalMs: 25, check: () => ({ done: ++drainedTicks >= 3, body: { ticks: drainedTicks } }) });
      return;
    }
    longPoll(req, res, json, { timeoutS: 10, intervalMs: 25, check: () => { abortTicks++; return { done: false, body: {} }; } });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const res = await fetch(`${base}/drained`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, "satisfied");
  assert.equal(body.ticks, 3);

  const ac = new AbortController();
  const reqP = fetch(`${base}/abort`, { signal: ac.signal }).catch(() => "aborted");
  await sleep(60);
  ac.abort();
  assert.equal(await reqP, "aborted");
  await sleep(40);
  const afterAbort = abortTicks;
  await sleep(120);
  assert.equal(abortTicks, afterAbort, "poll timer stopped after client disconnect");
});

test("file-watch races: atomic same-size spec rename, wave .tmp ignored, deleted task wait, empty --timeout", async () => {
  // 1. scopeState invalidates cache on same-size, same-mtime atomic rename (inode changes).
  const specDir = path.join(root, "specs-race");
  fs.mkdirSync(specDir, { recursive: true });
  const f = path.join(specDir, "s.md");
  const baseDoc = (dec) => [
    "---", "title: T", "---",
    "### DEC-T-001 — Q", "", "```adjudication", "id: DEC-T-001", "kind: decision", "status: decided", `decision: ${dec}`, "```", "",
    "### GEN-T-001 — G", "", "```adjudication", "id: GEN-T-001", "kind: general", "```", "",
  ].join("\n");
  fs.writeFileSync(f, baseDoc("keep"));
  const fixedTime = fs.statSync(f).mtime;
  const s1 = scopeState(specDir, "s");
  const tmp = `${f}.tmp`;
  fs.writeFileSync(tmp, baseDoc("file")); // exact same byte length as "keep"
  fs.utimesSync(tmp, fixedTime, fixedTime);
  fs.renameSync(tmp, f);
  const s2 = scopeState(specDir, "s");
  assert.notEqual(s2.etag, s1.etag, "inode change busts scopeCache even with identical size and mtime");

  // 2. labelWaitState ignores .tmp files in waves/ and returns 404 when task disappears.
  const tdir = path.join(root, "labels/ephemeral-task");
  fs.mkdirSync(path.join(tdir, "waves"), { recursive: true });
  fs.writeFileSync(path.join(tdir, "task.yaml"), "title: E\nlabels: [{id: a}]\n");
  fs.writeFileSync(path.join(tdir, "items.jsonl"), '{"id":"i1","content":{"type":"text","body":"b"}}\n');
  const e1 = labelWaitState({ id: "ephemeral-task", dir: tdir }, null).etag;
  fs.writeFileSync(path.join(tdir, "waves", "wave-1.json.123.tmp"), "{}");
  const e2 = labelWaitState({ id: "ephemeral-task", dir: tdir }, null).etag;
  assert.equal(e2, e1, "temp wave file does not churn etag");

  // 3. GET /api/task/:id/wait returns 404 if the task is deleted mid-wait.
  const waiting = srv.get("/api/task/ephemeral-task/wait?until=done&timeout=10");
  await sleep(150);
  fs.rmSync(tdir, { recursive: true, force: true });
  const gone = await waiting;
  assert.equal(gone.status, 404);
  assert.match(gone.body.error, /no longer exists/);

  // 4. Empty --timeout is rejected by wait.js and labels.js wait.
  const wEmpty = await run("wait.js", ["--url", srv.base, "--timeout", ""]);
  assert.equal(wEmpty.status, 1);
  assert.match(wEmpty.stderr, /bad --timeout/);
  const lEmpty = await run("labels.js", ["wait", "demo-task", "--url", srv.base, "--until", "done", "--timeout", ""]);
  assert.equal(lEmpty.status, 1);
  assert.match(lEmpty.stderr, /bad --timeout/);

  // 5. Missing --timeout value at end of argv fails cleanly; --flag=value works in labels.js wait.
  const wMissing = await run("wait.js", ["--url", srv.base, "--timeout"]);
  assert.equal(wMissing.status, 1);
  assert.match(wMissing.stderr, /bad --timeout/);
  const lMissing = await run("labels.js", ["wait", "demo-task", "--url", srv.base, "--until", "done", "--timeout"]);
  assert.equal(lMissing.status, 1);
  assert.match(lMissing.stderr, /bad --timeout/);
  const lEq = await run("labels.js", ["wait", "demo-task", `--url=${srv.base}`, "--until=labeled:99", "--timeout=1s"]);
  assert.equal(lEq.status, 1);
  assert.match(lEq.stderr, /can never hold/);

  // 6. Vanished specs directory raises 404 in scopeState (so /api/specs/wait returns 404, not 500).
  const goneDir = path.join(root, "gone-specs");
  assert.throws(() => scopeState(goneDir, null), (e) => e.code === 404);
});
