// End-to-end over HTTP against a real server process, on temp copies of the
// bundled examples: spec writes stay surgical, and the label API behaves.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { copyExamples, startServer, REPO } from "./helpers.js";
import { parseSpec } from "../lib/parser.js";

const root = copyExamples();
const SPEC = path.join(root, "specs/todo-lists.md");
const srv = await startServer({ SPECS_DIR: path.join(root, "specs"), LABELS_ROOT: path.join(root, "labels"), REPO_ROOT: REPO });
test.after(async () => { await srv.stop(); fs.rmSync(root, { recursive: true, force: true }); });

// Everything outside item `id`'s fence body must be byte-identical.
function outsideFence(text, id) {
  const it = parseSpec(text).items.find((x) => x.id === id);
  return text.slice(0, it.fenceBodyStart) + "\u0000" + text.slice(it.fenceBodyEnd);
}

test("spec mode: decision, note, undo rewrite only the target fence", async () => {
  const before = fs.readFileSync(SPEC, "utf8");
  const id = "DIV-TODO-001";
  let r = await srv.post(`/api/spec/todo-lists/item/${id}`, { action: "decision", decision: "change", decision_detail: "unify on optimistic" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.item.meta.decision, "change");
  r = await srv.post(`/api/spec/todo-lists/item/${id}`, { action: "note", text: "checked with mobile" });
  assert.equal(r.status, 200);
  const mid = fs.readFileSync(SPEC, "utf8");
  assert.equal(outsideFence(mid, id), outsideFence(before, id), "prose, frontmatter and other items untouched");
  assert.notEqual(mid, before);
  r = await srv.post(`/api/spec/todo-lists/item/${id}`, { action: "undecide" });
  assert.equal(r.status, 200);
  const after = fs.readFileSync(SPEC, "utf8");
  assert.equal(outsideFence(after, id), outsideFence(before, id));
  const meta = parseSpec(after).items.find((x) => x.id === id).meta;
  assert.equal(meta.decision, null);
  assert.deepEqual(meta.notes.map((n) => n.text), ["decision: change — unify on optimistic", "checked with mobile", "decision cleared"]);
});

test("spec mode: set-less and set-qualified routes both work", async () => {
  const sets = await srv.get("/api/specsets");
  const id = sets.body.sets[0].id;
  const a = await srv.get("/api/spec/todo-lists");
  const b = await srv.get(`/api/spec/todo-lists?set=${id}`);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(a.body.items.length, b.body.items.length);
  assert.equal((await srv.get("/api/spec/todo-lists?set=nope")).status, 404);
});

test("writes must be same-origin JSON", async () => {
  const form = await fetch(`${srv.base}/api/task/demo-task/label`, { method: "POST", headers: { "content-type": "text/plain" }, body: '{"item_id":"conv-001","label":"keep"}' });
  assert.equal(form.status, 403);
  const cross = await srv.post("/api/task/demo-task/label", { item_id: "conv-001", label: "keep" }, { origin: "https://evil.example" });
  assert.equal(cross.status, 403);
  const same = await srv.post("/api/task/demo-task/label", { item_id: "conv-001", label: "keep" }, { origin: srv.base });
  assert.equal(same.status, 200);
  const proxied = await srv.post("/api/task/demo-task/undo", { item_id: "conv-001" }, { origin: "https://box.tailnet.ts.net", "tailscale-user-login": "someone@example.com" });
  assert.equal(proxied.status, 200, "a request through tailscale serve is trusted");
});

test("label mode: blind until labeled, then revealed; undo re-blinds", async () => {
  const first = await srv.get("/api/task/demo-task/item/conv-003");
  assert.equal(first.body.item.blinded, true);
  assert.equal(first.body.item.hidden, undefined, "hidden model answers withheld by the server");
  assert.equal(first.body.item.stratum, undefined, "stratum withheld too — it encodes model answers");
  const idx = await srv.get("/api/task/demo-task");
  assert.ok(idx.body.index.every((r) => !("stratum" in r) || r.label != null));
  const r = await srv.post("/api/task/demo-task/label", { item_id: "conv-003", label: "keep", fields: { wants_memory: true }, note: "deadline + task" });
  assert.equal(r.status, 200);
  assert.equal(r.body.item.blinded, false);
  assert.ok(r.body.item.reveal.some((x) => x.model === "ranker" && x.score === 0.55));
  assert.equal(r.body.state.note, "deadline + task");
  const u = await srv.post("/api/task/demo-task/undo", { item_id: "conv-003" });
  assert.equal(u.body.state.label, null);
  assert.equal(u.body.item.blinded, true);
  assert.equal(u.body.state.note, "deadline + task", "undo clears the label, not the note");
});

test("label mode: reviewer comes from REVIEWER, else Tailscale-User-Login", async () => {
  await srv.post("/api/task/demo-task/label", { item_id: "conv-005", label: "keep" }, { "tailscale-user-login": "alice@example.com" });
  const file = path.join(root, "labels/demo-task/labels/alice@example.com.jsonl");
  assert.ok(fs.existsSync(file));
  const row = JSON.parse(fs.readFileSync(file, "utf8").trim());
  assert.equal(row.reviewer, "alice@example.com");
  assert.equal(row.source, "human");
  const spoof = await srv.post("/api/task/demo-task/label", { item_id: "conv-005", label: "keep", reviewer: "bob" });
  assert.equal(spoof.status, 400, "a human label cannot claim another reviewer");
});

test("label mode: concurrent writes all land, latest wins", async () => {
  const ids = ["conv-001", "conv-002", "conv-004", "conv-006", "conv-007", "conv-008", "doc-009", "conv-010", "txt-011", "conv-012"];
  const reqs = [];
  for (let round = 0; round < 5; round++) for (const id of ids) reqs.push(srv.post("/api/task/demo-task/label", { item_id: id, label: round % 2 ? "noise" : "keep" }, { "tailscale-user-login": "carol" }));
  const res = await Promise.all(reqs);
  assert.ok(res.every((r) => r.status === 200));
  const lines = fs.readFileSync(path.join(root, "labels/demo-task/labels/carol.jsonl"), "utf8").trimEnd().split("\n");
  assert.equal(lines.length, 50);
  lines.forEach((l) => JSON.parse(l));
  const all = await srv.get("/api/task/demo-task/labels?reviewer=carol");
  assert.equal(all.body.reviewers.carol.labeled, 10);
});

test("agent API: model-standin batch, read back, results", async () => {
  const bad = await srv.post("/api/task/demo-task/labels", { reviewer: "opus", source: "human", labels: [{ item_id: "conv-001", label: "keep" }] });
  assert.equal(bad.status, 400, "batch writes are never human");
  const invalid = await srv.post("/api/task/demo-task/labels", { reviewer: "opus", labels: [{ item_id: "conv-001", label: "keep" }, { item_id: "nope", label: "keep" }] });
  assert.equal(invalid.status, 400);
  assert.match(invalid.body.error, /labels\[1\]/, "all-or-nothing: nothing appended");
  const ok = await srv.post("/api/task/demo-task/labels", { reviewer: "opus", labels: [{ item_id: "conv-001", label: "keep", confidence: 0.9, rationale: "a plan with a time" }, { item_id: "conv-002", label: "noise" }] });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.appended, 2);
  const read = await srv.get("/api/task/demo-task/labels?source=model-standin");
  assert.equal(read.body.reviewers.opus.labels.length, 2);
  assert.equal(read.body.reviewers.opus.labels[0].confidence, 0.9);
  const res = await srv.get("/api/task/demo-task/results?reviewer=carol");
  assert.equal(res.status, 200);
  assert.ok(res.body.models.some((m) => m.id === "opus" && m.kind === "standin"));
  assert.ok(res.body.models.find((m) => m.id === "ranker").curve);
  assert.ok(res.body.usefulness.headline);
});

test("media: served with Range support, confined to media/", async () => {
  const full = await fetch(`${srv.base}/api/task/demo-task/media?src=media/conv-001.m4a`);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("accept-ranges"), "bytes");
  const part = await fetch(`${srv.base}/api/task/demo-task/media?src=media/conv-001.m4a`, { headers: { range: "bytes=0-99" } });
  assert.equal(part.status, 206);
  assert.equal((await part.arrayBuffer()).byteLength, 100);
  assert.equal((await srv.get("/api/task/demo-task/media?src=../task.yaml")).status, 400);
  assert.equal((await srv.get("/api/task/demo-task/media?src=items.jsonl")).status, 400);
});

test("home and search cover both modes; client URLs are relative", async () => {
  const home = await srv.get("/api/home");
  assert.equal(home.body.specSets.length, 1);
  assert.equal(home.body.tasks[0].id, "demo-task");
  const s = await srv.get("/api/search?q=grant%20deadline");
  assert.ok(s.body.results.some((r) => r.type === "item" && r.id === "conv-003"));
  const s2 = await srv.get("/api/search?q=optimistic");
  assert.ok(s2.body.results.some((r) => r.type === "spec"));
  const html = await (await fetch(srv.base + "/")).text();
  assert.doesNotMatch(html, /(src|href)="\//, "no absolute asset URLs (reverse-proxy safe)");
  for (const f of ["common.js", "spec.js", "label.js", "shell.js"]) {
    const js = await (await fetch(`${srv.base}/${f}`)).text();
    assert.doesNotMatch(js, /(fetch|api|postJSON)\(\s*[`"']\/api/, `${f} uses only relative API URLs`);
  }
});

test("HTTP error handling: bad JSON shapes, oversized body, bad percent-encoding, metrics zero, invalid confidence", async () => {
  // Non-object JSON bodies return 400 (never 500).
  for (const raw of ["null", "[]", '"hello"']) {
    const res = await fetch(`${srv.base}/api/task/demo-task/label`, { method: "POST", headers: { "content-type": "application/json" }, body: raw });
    assert.equal(res.status, 400, `body ${raw}`);
  }
  // Oversized body returns 413 (not 500).
  const big = await fetch(`${srv.base}/api/task/demo-task/label`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pad: "x".repeat(1_050_000) }) });
  assert.equal(big.status, 413);
  // Malformed percent-encoding returns 400 (not 500).
  assert.equal((await srv.get("/api/task/%ZZ")).status, 400);
  assert.equal((await srv.get("/api/task/demo-task/item/%ZZ")).status, 400);
  // Metrics point with numeric 0 is valid (matches parser.js).
  const m0 = await srv.post("/api/spec/todo-lists/item/DIV-TODO-001", { action: "metrics", metrics: { as_of: "2026-10-01", source: "ci", points: [{ label: "errors", value: 0 }] } });
  assert.equal(m0.status, 200, JSON.stringify(m0.body));
  assert.equal(m0.body.item.meta.metrics.points[0].value, 0);
  await srv.post("/api/spec/todo-lists/item/DIV-TODO-001", { action: "metrics", metrics: null });
  // append-item rejects array meta and non-array notes with 400.
  assert.equal((await srv.post("/api/spec/todo-lists/item/DEC-TODO-099", { action: "append-item", title: "x", meta: [] })).status, 400);
  assert.equal((await srv.post("/api/spec/todo-lists/item/DEC-TODO-099", { action: "append-item", title: "x", meta: { kind: "decision", notes: "bad" } })).status, 400);
  // Stand-in batch rejects invalid confidence.
  const badConf = await srv.post("/api/task/demo-task/labels", { reviewer: "opus", labels: [{ item_id: "conv-001", label: "keep", confidence: 2 }] });
  assert.equal(badConf.status, 400);
  assert.match(badConf.body.error, /confidence/);
});

test("HTTP code panel resolves trailing-slash/symlinked roots and blocks symlink escapes; spec write guards", async () => {
  const dir = copyExamples();
  const repoDir = path.join(dir, "repo");
  const outside = path.join(dir, "outside");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src/ok.js"), "line1\nline2\n");
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret\n");
  const symRoot = path.join(dir, "repo-link");
  fs.symlinkSync(repoDir, symRoot);
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(repoDir, "src/leak.txt"));
  const s = await startServer({ SPECS_DIR: path.join(dir, "specs"), LABELS_ROOT: path.join(dir, "labels"), REPO_ROOT: `${symRoot}/` });
  try {
    const ok = await s.get("/api/code?locator=repo:src/ok.js&lines=1-2");
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.match(ok.body.content, /line1/);
    const leak = await s.get("/api/code?locator=repo:src/leak.txt");
    assert.equal(leak.status, 400, JSON.stringify(leak.body));
    assert.match(leak.body.error, /escapes its root/);
    // metrics rejects array point entries
    const badPt = await s.post("/api/spec/todo-lists/item/DIV-TODO-001", { action: "metrics", metrics: { as_of: "2026-10-01", source: "ci", points: [[]] } });
    assert.equal(badPt.status, 400);
    // append-item rejects falsy body.id mismatch ("" or 0)
    assert.equal((await s.post("/api/spec/todo-lists/item/DEC-TODO-098", { action: "append-item", id: "", title: "x", meta: { kind: "decision" } })).status, 400);
    assert.equal((await s.post("/api/spec/todo-lists/item/DEC-TODO-098", { action: "append-item", id: 0, title: "x", meta: { kind: "decision" } })).status, 400);
    // decision preserves falsy numeric detail (0)
    const d0 = await s.post("/api/spec/todo-lists/item/DIV-TODO-001", { action: "decision", decision: "keep", decision_detail: 0 });
    assert.equal(d0.status, 200, JSON.stringify(d0.body));
    assert.equal(d0.body.item.meta.decision_detail, "0");
  } finally { await s.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("HTTP hardening: malformed URL returns 400 without crashing, write/code/media/standin guards", async () => {
  // Raw HTTP request with invalid URL target returns 400 and keeps server alive.
  const port = Number(new URL(srv.base).port);
  const rawResp = await new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1", () => {
      sock.write("GET //bad:port/ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
    });
    let out = "";
    sock.on("data", (d) => { out += d; });
    sock.on("end", () => resolve(out));
    sock.on("error", reject);
  });
  assert.match(rawResp, /^HTTP\/1\.1 400 /);
  assert.equal((await srv.get("/api/config")).status, 200, "server stays alive after malformed URL");

  // Case-insensitive Host/Origin comparison in writeAllowed.
  const sameCase = await srv.post("/api/task/demo-task/label", { item_id: "conv-001", label: "keep" }, { origin: `http://127.0.0.1:${port}`, host: `127.0.0.1:${port}` });
  assert.equal(sameCase.status, 200);
  const mixedHost = await srv.post("/api/task/demo-task/label", { item_id: "conv-001", label: "keep" }, { origin: `http://localhost:${port}`, "x-forwarded-host": `LOCALHOST:${port}` });
  assert.equal(mixedHost.status, 200);

  // Spec writes: reject blank/object note, multiline/blank title, and meta.id mismatch in append-item.
  assert.equal((await srv.post("/api/spec/todo-lists/item/DIV-TODO-001", { action: "note", text: "   " })).status, 400);
  assert.equal((await srv.post("/api/spec/todo-lists/item/DIV-TODO-001", { action: "note", text: {} })).status, 400);
  assert.equal((await srv.post("/api/spec/todo-lists/item/DEC-TODO-097", { action: "append-item", title: "   ", meta: { kind: "decision" } })).status, 400);
  assert.equal((await srv.post("/api/spec/todo-lists/item/DEC-TODO-097", { action: "append-item", title: "line1\nline2", meta: { kind: "decision" } })).status, 400);
  assert.equal((await srv.post("/api/spec/todo-lists/item/DEC-TODO-097", { action: "append-item", title: "ok", meta: { id: "DEC-TODO-999", kind: "decision" } })).status, 400);

  // Code panel: trailing-slash directory locator avoids double slash; inverted range past EOF warns.
  const dirRes = await srv.get("/api/code?locator=repo:examples/code/");
  assert.equal(dirRes.status, 200, JSON.stringify(dirRes.body));
  assert.equal(dirRes.body.directory, true);
  assert.ok(dirRes.body.entries.every((e) => !e.locator.includes("//")), JSON.stringify(dirRes.body.entries));
  const invRange = await srv.get("/api/code?locator=repo:package.json&lines=99999-1");
  assert.equal(invRange.status, 200);
  assert.match(invRange.body.warning, /extend past end of file/);

  // Stand-in endpoints reject whitespace-only reviewer names.
  assert.equal((await srv.post("/api/task/demo-task/labels", { reviewer: "   ", labels: [{ item_id: "conv-001", label: "keep" }] })).status, 400);
  assert.equal((await srv.post("/api/task/demo-task/label", { item_id: "conv-001", label: "keep", source: "model-standin", reviewer: "   " })).status, 400);

  // Suggestions rejects prototype keys with 409 (not 400/500).
  assert.equal((await srv.post("/api/task/speaker-demo/suggestions", { ids: ["toString"] })).status, 409);

  // Media range edge cases: suffix range, open-ended range, out-of-range 416, and bytes=-0 416.
  const suf = await fetch(`${srv.base}/api/task/demo-task/media?src=media/conv-001.m4a`, { headers: { range: "bytes=-16" } });
  assert.equal(suf.status, 206);
  assert.equal((await suf.arrayBuffer()).byteLength, 16);
  const open = await fetch(`${srv.base}/api/task/demo-task/media?src=media/conv-001.m4a`, { headers: { range: "bytes=10-" } });
  assert.equal(open.status, 206);
  assert.equal((await fetch(`${srv.base}/api/task/demo-task/media?src=media/conv-001.m4a`, { headers: { range: "bytes=9999999-" } })).status, 416);
  assert.equal((await fetch(`${srv.base}/api/task/demo-task/media?src=media/conv-001.m4a`, { headers: { range: "bytes=-0" } })).status, 416);

  // viewItem reveal treats non-numeric scores ("", false) as null while preserving 0.
  const itemDir = path.join(root, "labels/score-reveal-test");
  fs.mkdirSync(itemDir, { recursive: true });
  fs.writeFileSync(path.join(itemDir, "task.yaml"), "title: S\nblind: false\nlabels: [{id: keep}, {id: noise}]\nmodels: [{id: m, score_path: hidden.s, threshold: 0.5, positive_label: noise, negative_label: keep}]\n");
  fs.writeFileSync(path.join(itemDir, "items.jsonl"), [
    { id: "zero", content: { type: "text", body: "a" }, hidden: { s: 0 } },
    { id: "blank", content: { type: "text", body: "b" }, hidden: { s: "" } },
    { id: "bool", content: { type: "text", body: "c" }, hidden: { s: false } },
  ].map((x) => JSON.stringify(x)).join("\n") + "\n");
  assert.equal((await srv.get("/api/task/score-reveal-test/item/zero")).body.item.reveal[0].score, 0);
  assert.equal((await srv.get("/api/task/score-reveal-test/item/blank")).body.item.reveal[0].score, null);
  assert.equal((await srv.get("/api/task/score-reveal-test/item/bool")).body.item.reveal[0].score, null);
});

test("Pass 5 HTTP hardening: ENOTDIR/ELOOP/ENAMETOOLONG/NUL paths, Origin edge, write guards, human-file standin guard, stray .md dir, SIGTERM & bad PORT", async () => {
  const { spawn } = await import("node:child_process");
  const { TOOL } = await import("./helpers.js");
  const dir = copyExamples();
  const repoDir = path.join(dir, "repo");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src/ok.js"), "ok\n");
  // Symlink loops in both repo and media
  fs.symlinkSync("loop-b", path.join(repoDir, "src/loop-a"));
  fs.symlinkSync("loop-a", path.join(repoDir, "src/loop-b"));
  const mediaDir = path.join(dir, "labels/demo-task/media");
  fs.symlinkSync("mloop-b.m4a", path.join(mediaDir, "mloop-a.m4a"));
  fs.symlinkSync("mloop-a.m4a", path.join(mediaDir, "mloop-b.m4a"));
  // Stray directory named *.md inside specs/
  fs.mkdirSync(path.join(dir, "specs/stray.md"));

  const s = await startServer({ SPECS_DIR: path.join(dir, "specs"), LABELS_ROOT: path.join(dir, "labels"), REPO_ROOT: repoDir, REVIEWER: "rev" });
  try {
    // Code panel path-handling edge cases -> 404 or 400 (never 500)
    assert.equal((await s.get("/api/code?locator=repo:src/ok.js/child")).status, 404, "ENOTDIR -> 404");
    assert.equal((await s.get("/api/code?locator=repo:src/loop-a")).status, 404, "ELOOP -> 404");
    assert.equal((await s.get(`/api/code?locator=repo:src/${"a".repeat(300)}`)).status, 404, "ENAMETOOLONG -> 404");
    assert.equal((await s.get("/api/code?locator=repo:src/ok.js%00.txt")).status, 400, "NUL byte -> 400");

    // Media path-handling edge cases -> 404 or 400 (never 500)
    assert.equal((await s.get("/api/task/demo-task/media?src=media/conv-001.m4a/child")).status, 404, "media ENOTDIR -> 404");
    assert.equal((await s.get("/api/task/demo-task/media?src=media/mloop-a.m4a")).status, 404, "media ELOOP -> 404");
    assert.equal((await s.get(`/api/task/demo-task/media?src=media/${"a".repeat(300)}.m4a`)).status, 404, "media ENAMETOOLONG -> 404");
    assert.equal((await s.get("/api/task/demo-task/media?src=media/conv-001.m4a%00.txt")).status, 400, "media NUL -> 400");
    assert.equal((await s.get("/api/task/demo-task/media?src=%5Cetc%5Cpasswd")).status, 400, "media leading backslash -> 400");

    // Empty-host Origin (file://) cannot match empty comma element in X-Forwarded-Host
    const fileOrigin = await s.post("/api/task/demo-task/label", { item_id: "conv-001", label: "keep" }, { origin: "file:///tmp/x.html", "x-forwarded-host": ",127.0.0.1" });
    assert.equal(fileOrigin.status, 403);

    // Stray *.md directory is ignored cleanly across spec endpoints
    assert.equal((await s.get("/api/home")).status, 200);
    assert.equal((await s.get("/api/specs")).status, 200);
    assert.equal((await s.get("/api/validate")).status, 200);
    assert.equal((await s.get("/api/spec/stray")).status, 404);

    // Spec write guards: reject object decision_detail/explanation, non-string prose, bad metrics label/value
    assert.equal((await s.post("/api/spec/todo-lists/item/DIV-TODO-001", { action: "decision", decision: "keep", decision_detail: { bad: 1 } })).status, 400);
    assert.equal((await s.post("/api/spec/todo-lists/item/DIV-TODO-001", { action: "explanation", explanation: { bad: 1 } })).status, 400);
    assert.equal((await s.post("/api/spec/todo-lists/item/DEC-TODO-096", { action: "append-item", title: "ok", prose: { bad: 1 }, meta: { kind: "decision" } })).status, 400);
    assert.equal((await s.post("/api/spec/todo-lists/item/DIV-TODO-001", { action: "metrics", metrics: { as_of: "2026-10-01", source: "ci", points: [{ label: "   ", value: 1 }] } })).status, 400);
    assert.equal((await s.post("/api/spec/todo-lists/item/DIV-TODO-001", { action: "metrics", metrics: { as_of: "2026-10-01", source: "ci", points: [{ label: "x", value: { k: 1 } }] } })).status, 400);

    // Trailing path segments on non-item label routes return 404; whitespace ?reviewer= ignored
    assert.equal((await s.get("/api/task/demo-task/results/extra")).status, 404);
    assert.equal((await s.get("/api/task/demo-task/labels/extra")).status, 404);
    assert.equal((await s.get("/api/task/demo-task/results?reviewer=%20%20")).status, 200);

    // Model-standin writes refuse to overwrite a human reviewer's label file (409)
    assert.equal((await s.post("/api/task/demo-task/label", { item_id: "conv-001", label: "keep" })).status, 200);
    assert.equal((await s.post("/api/task/demo-task/label", { item_id: "conv-002", label: "keep", source: "model-standin", reviewer: "rev" })).status, 409);
    assert.equal((await s.post("/api/task/demo-task/labels", { reviewer: "rev", labels: [{ item_id: "conv-002", label: "keep" }] })).status, 409);

    // Active long-poll does not block clean SIGTERM shutdown
    const poll = fetch(`${s.base}/api/specs/wait?until=all-decided&timeout=30`).catch(() => "closed");
    await new Promise((r) => setTimeout(r, 120));
    const t0 = Date.now();
    await s.stop();
    assert.ok(Date.now() - t0 < 2000, "server stops promptly with active long-poll");
    await poll;
  } finally {
    await s.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Bad PORT exits 2 cleanly instead of binding random port 0 / printing NaN
  for (const badPort of ["abc", "99999"]) {
    const res = await new Promise((resolve) => {
      const child = spawn(process.execPath, ["server.js"], { cwd: TOOL, env: { ...process.env, DECISION_MILL_HUB: "", PORT: badPort }, stdio: ["ignore", "pipe", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (d) => { stderr += d; });
      child.on("close", (status) => resolve({ status, stderr }));
    });
    assert.equal(res.status, 2, `PORT=${badPort}`);
    assert.match(res.stderr, /bad port/);
  }
});
