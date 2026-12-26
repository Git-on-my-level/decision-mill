// The decision-mill CLI: help, usage errors, exit codes, and each subcommand run
// as a real process against copies of the bundled examples.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { copyExamples, freePort, tmpdir, TOOL, REPO } from "./helpers.js";
import { errorLine } from "../cli.js";
import { CliError } from "../lib/cli-error.js";

const BIN = path.join(REPO, "bin/decision-mill");
const root = copyExamples();
const SPEC = path.join(root, "specs/todo-lists.md");
const TASK = path.join(root, "labels/demo-task");
const ports = [];

function exec(cmd, args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: root, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, DECISION_MILL_HUB: "", SPECS_DIR: "", LABELS_ROOT: "", REVIEWER: "", PORT: "", HOST: "", ...env } });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}
const cli = (...args) => exec(BIN, args);
const ok = async (...args) => {
  const r = await cli(...args);
  assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
  assert.equal(r.stderr, "");
  assert.equal(r.stdout.trim().split("\n").length, 1, "one line of JSON");
  return JSON.parse(r.stdout);
};
const fails = async (status, code, ...args) => {
  const r = await cli(...args);
  assert.equal(r.status, status, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
  assert.equal(r.stdout, "", "nothing on stdout");
  assert.ok(Buffer.byteLength(r.stderr) <= 300, r.stderr);
  const e = JSON.parse(r.stderr);
  assert.deepEqual(Object.keys(e), ["code", "message", "retryable", "write_sent", "next"]);
  assert.equal(e.code, code);
  return e;
};
const label = (dir, rows) => fs.writeFileSync(path.join(dir, "labels/rev.jsonl"), rows.map(([item_id, l]) => `${JSON.stringify({ item_id, label: l, source: "human", reviewer: "rev", at: "2026-01-01T00:00:00Z" })}\n`).join(""));

test.after(async () => {
  await Promise.all(ports.map((p) => cli("stop", "--port", String(p))));
  fs.rmSync(root, { recursive: true, force: true });
});

const LEAVES = ["validate", "serve", "wait", "results", "stop", ...["tasks", "stats", "export", "comments", "waves", "infer-prompt", "import-standin", "next-wave"].map((s) => `labels ${s}`)];

test("help is short plain text on stdout, exit 0, even with a broken configuration", async () => {
  const texts = await Promise.all([[], ["--help"], ["-h"], ["help"], ["--json", "--help"]].map((a) => exec(BIN, a, { DECISION_MILL_HUB: "/nope.yaml" })));
  for (const r of texts) {
    assert.deepEqual([r.status, r.stderr, r.stdout], [0, "", texts[0].stdout]);
    assert.match(r.stdout, /^decision-mill: /);
    assert.ok(Buffer.byteLength(r.stdout) <= 2048);
  }
  await Promise.all(LEAVES.flatMap((name) => [[...name.split(" "), "--help"], ["help", ...name.split(" ")], [...name.split(" "), "x", "--bogus", "-h"]].map(async (a) => {
    const r = await exec(BIN, a, { DECISION_MILL_HUB: "/nope.yaml" });
    assert.deepEqual([r.status, r.stderr], [0, ""], a.join(" "));
    assert.ok(r.stdout.startsWith(`usage: decision-mill ${name}`), r.stdout);
    assert.match(r.stdout, /\nexample: decision-mill /);
    assert.ok(Buffer.byteLength(r.stdout) <= 1536, `${name} help is ${Buffer.byteLength(r.stdout)} B`);
  })));
  const group = await cli("labels");
  assert.equal(group.stdout, (await cli("labels", "--help")).stdout);
  assert.ok(Buffer.byteLength(group.stdout) <= 1536);
  assert.deepEqual((await ok("help", "--all", "--json")).commands.map((c) => c.name).sort(), [...LEAVES].sort());
});

test("bare commands that change something print their help and do nothing", async () => {
  await Promise.all(["serve", "stop", "labels next-wave", "labels import-standin"].map(async (name) => {
    const r = await cli(...name.split(" "));
    assert.deepEqual([r.status, r.stderr], [0, ""]);
    assert.ok(r.stdout.startsWith(`usage: decision-mill ${name}`));
  }));
});

test("bad input exits 2 with one JSON error that names it", async () => {
  await Promise.all([
    [["bogus"], "bogus"], [["bogus", "--help"], "bogus"], [["help", "bogus"], "bogus"], [["labels", "bogus"], "bogus"], [["--bogus"], "--bogus"],
    [["validate"], "<file>"], [["results", "--text"], "<file>"], [["validate", SPEC, "--bogus"], "--bogus"], [["validate", SPEC, "extra"], "extra"],
    [["validate", SPEC, "--output", "xml"], "xml"], [["validate", SPEC, "--strict=1"], "--strict"], [["results", SPEC, "--limit", "many"], "many"],
    [["results", SPEC, "--limit"], "--limit"], [["serve", SPEC, "--port", "99999"], "99999"], [["serve", SPEC, "--bogus"], "--bogus"],
    [["wait", SPEC, "--timeout", "soon"], "soon"], [["wait", SPEC, "--until", "labeled:3"], "labeled:3"], [["wait", TASK, "--until", "wave-ready"], "waves"],
    [["wait", TASK, "--until", "labeled:99"], "99"], [["wait", SPEC, "--since", "x"], "--since"], [["wait", SPEC, "--reviewer", "x"], "--reviewer"],
    [["labels", "export", TASK, "--format", "xml"], "xml"], [["labels", "import-standin", TASK], "<file>"], [["labels", "waves", TASK], "waves"],
    [["results", path.join(root, "labels")], "several"], [["stop", "--port"], "--port"], [["stop", "--host", "x"], "--port"],
  ].map(async ([args, token]) => {
    const e = await fails(2, "usage", ...args);
    assert.ok(e.message.includes(token), `${args.join(" ")}: ${e.message}`);
    assert.match(e.next, /^decision-mill /);
    assert.equal(e.retryable, false);
  }));
});

test("missing things exit 3; an error line never exceeds 300 bytes", async () => {
  await Promise.all([["validate", "nope.md"], ["results", "nope"], ["wait", "nope"], ["serve", "nope"], ["labels", "stats", "nope"], ["labels", "tasks", "nope"], ["labels", "import-standin", TASK, "nope"], ["results", `${"é\"".repeat(400)}.md`]].map((a) => fails(3, "not_found", ...a)));
  const line = errorLine(new CliError("failed", "\"é\n".repeat(500), { next: "decision-mill x ".repeat(50) }), "wait");
  assert.ok(Buffer.byteLength(line) <= 300);
  assert.equal(JSON.parse(line).next, "decision-mill wait --help");
});

test("validate: counts and problems, exit 1 on errors, --strict, text output", async () => {
  assert.deepEqual(await ok("validate", SPEC), { ok: true, checked: { specs: 1, tasks: 0 }, errors: 0, warnings: 0, problems: [], total: 0 });
  assert.equal((await ok("validate", path.join(root, "labels"))).checked.tasks, 6);
  const dir = path.join(root, "broken");
  fs.mkdirSync(dir);
  const file = path.join(dir, "todo-lists.md");
  const text0 = fs.readFileSync(SPEC, "utf8");
  fs.writeFileSync(file, text0.replace("confidence: high", "confidence: medium"));
  assert.equal((await ok("validate", file)).warnings, 1);
  assert.equal((await cli("validate", file, "--strict")).status, 1);
  fs.writeFileSync(file, text0.replace("id: DIV-TODO-001\n", "id: DIV-TODO-099\n"));
  const r = await cli("validate", file);
  assert.deepEqual([r.status, r.stderr], [1, ""]);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, false);
  assert.ok(j.errors >= 1);
  assert.equal(j.problems[0].in, "todo-lists.md");
  const text = await cli("--text", "validate", file);
  assert.equal(text.status, 1);
  assert.match(text.stdout, /^FAIL todo-lists\.md\n {2}- /);
  const hub = path.join(root, "hub.yaml");
  fs.writeFileSync(hub, "specs: [specs]\nlabels: [labels]\n");
  assert.deepEqual((await ok("validate", hub)).checked, { specs: 1, tasks: 6 });
  await fails(2, "usage", "validate", path.join(TASK, "media/conv-001.m4a"));
});

test("results: a spec's decisions, open items only with --all, paging", async () => {
  const file = path.join(root, "decided", "todo-lists.md");
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, fs.readFileSync(SPEC, "utf8").replace("status: open\ndecision: null\ndecision_detail: null", "status: decided\ndecision: keep\ndecision_detail: as on web"));
  const r = await ok("results", file);
  assert.equal(r.counts.decided, 1);
  assert.deepEqual(r.items[0], { id: "DIV-TODO-001", title: "Completion is optimistic on web, write-through on mobile", status: "decided", decision: "keep", detail: "as on web" });
  assert.equal(r.total, 2, "the decided item and the one that needs metrics");
  const p1 = await ok("results", file, "--all", "--limit", "4");
  const p2 = await ok("results", file, "--all", "--cursor", String(p1.next_cursor));
  assert.equal(p1.items.length + p2.items.length, 7);
  assert.equal(p2.next_cursor, undefined);
  assert.match((await cli("results", file, "--text")).stdout, /^1\/7 decided, 5 open\nDIV-TODO-001\tkeep\t/);
});

test("results and labels: a task's labels, agreement, export, and the wave loop", async () => {
  const dir = path.join(root, "labels/waves-task");
  fs.cpSync(TASK, dir, { recursive: true });
  fs.appendFileSync(path.join(dir, "task.yaml"), "\nwaves: {count: 2, size: 3}\n");
  const ids = fs.readFileSync(path.join(dir, "items.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).id);
  const lab = (...a) => ok("labels", ...a, "--labels", path.join(root, "labels"));

  const dry = await lab("next-wave", "waves-task", "--dry-run");
  assert.deepEqual([dry.frozen, dry.wave, dry.items], [false, 1, 3]);
  assert.equal(fs.existsSync(path.join(dir, "waves")), false);
  const froze = await lab("next-wave", "waves-task");
  assert.equal(froze.frozen, true);
  assert.equal((await fails(1, "failed", "labels", "next-wave", dir)).message.includes("wave 1 still has 3"), true);
  label(dir, JSON.parse(fs.readFileSync(froze.file, "utf8")).items.map((x) => [x.id, "keep"]));

  assert.equal((await lab("waves", "waves-task")).state, "inferring");
  assert.equal((await ok("wait", dir, "--until", "wave-ready", "--timeout", "1s")).status, "satisfied");
  const brief = path.join(root, "brief.md");
  assert.equal((await lab("infer-prompt", "waves-task", "--out", brief)).chars, fs.readFileSync(brief, "utf8").length);
  const standin = path.join(root, "standin.jsonl");
  fs.writeFileSync(standin, ids.map((item_id) => JSON.stringify({ item_id, label: "keep", confidence: 0.7 })).join("\n"));
  assert.equal((await lab("import-standin", "waves-task", standin, "--dry-run")).would_append, 9);
  assert.equal((await lab("import-standin", "waves-task", standin)).appended, 9);

  const r = await ok("results", dir);
  assert.equal(r.counts.labeled, 3);
  assert.equal(r.labels.length, 3);
  assert.ok(r.labels.every((x) => x.label === "keep" && x.reviewer === "rev"), "no stand-in rows");
  assert.ok(r.models.some((m) => m.id === "lite" && m.compared === 3));
  assert.equal((await lab("stats", "waves-task")).counts.labeled, 3);
  assert.equal((await lab("export", "waves-task", "--source", "human")).total, 3);
  const csv = await cli("labels", "export", dir, "--final", "--format", "csv");
  assert.equal(csv.stdout.trim().split("\n").length, ids.length + 1);
  assert.equal((await lab("comments", "waves-task")).total, 0);
  assert.ok((await lab("tasks")).tasks.some((t) => t.id === "waves-task"));
});

test("lists stay within 4 KB by default and say where to continue", async () => {
  const dir = path.join(root, "big");
  fs.cpSync(TASK, dir, { recursive: true });
  const ids = Array.from({ length: 60 }, (_, i) => `item-${i}`);
  fs.writeFileSync(path.join(dir, "items.jsonl"), ids.map((id) => JSON.stringify({ id, content: { type: "text", body: "x" } })).join("\n"));
  fs.writeFileSync(path.join(dir, "labels/rev.jsonl"), ids.map((item_id) => JSON.stringify({ item_id, label: "keep", source: "human", note: "é".repeat(200) })).join("\n"));
  const r = await cli("results", dir);
  assert.ok(Buffer.byteLength(r.stdout) <= 4096, `${Buffer.byteLength(r.stdout)} B`);
  const j = JSON.parse(r.stdout);
  assert.equal(j.total, 60);
  assert.equal(j.next_cursor, j.labels.length);
  assert.equal((await ok("results", dir, "--all")).labels.length, 60);
});

test("wait: files, 8 on timeout, 0 when satisfied, 1 when items are unreadable", async () => {
  const e = await fails(8, "timeout", "wait", SPEC, "--timeout", "0.2s");
  assert.match(e.message, /0\/7 decided/);
  assert.equal(e.retryable, true);
  await fails(8, "timeout", "wait", TASK, "--timeout", "0.2");
  assert.equal((await ok("wait", SPEC, "--until", "decided:0")).status, "satisfied");

  const dir = path.join(root, "waiting");
  fs.mkdirSync(dir);
  const file = path.join(dir, "todo-lists.md");
  const text = fs.readFileSync(SPEC, "utf8");
  fs.writeFileSync(file, text);
  const pending = ok("wait", file, "--until", "decided:1", "--timeout", "20s");
  await new Promise((r) => setTimeout(r, 500));
  fs.writeFileSync(file, text.replace("status: open\ndecision: null", "status: decided\ndecision: keep"));
  assert.equal((await pending).counts.decided, 1);

  fs.writeFileSync(file, text.replace("id: DIV-TODO-001\n", "id: [\n"));
  assert.match((await fails(1, "failed", "wait", file)).next, /^decision-mill validate /);
  assert.equal((await ok("results", file)).unreadable, 1);
  fs.writeFileSync(path.join(dir, "notes.md"), "# just notes\n");
  await fails(1, "failed", "wait", path.join(dir, "notes.md"));
});

test("serve, wait on its url, stop", async () => {
  const port = await freePort();
  ports.push(port);
  const s = await ok("serve", SPEC, "--port", String(port), "--reviewer", "rev");
  assert.match(s.url, new RegExp(`^http://127\\.0\\.0\\.1:${port}/#/spec/[^/]+/todo-lists$`));
  assert.equal((await fetch(`http://127.0.0.1:${port}/vendor/marked.js`)).status, 200);
  const again = await ok("serve", SPEC, "--port", String(port), "--reviewer", "rev");
  assert.deepEqual([again.already_running, again.pid], [true, s.pid]);
  const taken = await fails(4, "conflict", "serve", TASK, "--port", String(port));
  assert.match(taken.next, /^decision-mill serve .*--port \d+$/);

  await fails(8, "timeout", "wait", s.url, "--timeout", "0.5s");
  const pending = ok("wait", s.url, "--until", "decided:1", "--timeout", "20s");
  await fetch(`http://127.0.0.1:${port}/api/spec/todo-lists/item/DIV-TODO-002`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "decision", decision: "keep" }) });
  assert.equal((await pending).counts.decided, 1);
  await fails(3, "not_found", "wait", `http://127.0.0.1:${port}/#/task/nope`, "--timeout", "1s");

  assert.deepEqual(await ok("stop", "--port", String(port)), { stopped: true, port, pid: s.pid });
  await fails(3, "not_found", "stop", "--port", String(port));
  assert.equal((await fails(6, "unavailable", "wait", s.url, "--timeout", "1s")).retryable, true);
});

test("serve reuses a server only when it records answers as the same reviewer", async () => {
  const [named, open] = [await freePort(), await freePort()];
  ports.push(named, open);
  const serve = (port, ...a) => ["serve", SPEC, "--port", String(port), ...a];
  const s = await ok(...serve(named, "--reviewer", "alice"));
  const e = await fails(4, "conflict", ...serve(named, "--reviewer", "bob"));
  assert.match(e.message, /records answers as 'alice', not as 'bob'/);
  assert.match(e.next, / --reviewer bob$/, "the suggested command keeps the reviewer");
  assert.match((await fails(4, "conflict", ...serve(named))).message, /as 'alice', not without a fixed reviewer/);
  // REVIEWER in the environment counts the same as the flag.
  const env = await exec(BIN, serve(named), { REVIEWER: "alice" });
  assert.deepEqual([env.status, JSON.parse(env.stdout).pid], [0, s.pid]);
  assert.equal((await exec(BIN, serve(named), { REVIEWER: "bob" })).status, 4);

  const o = await ok(...serve(open));
  assert.equal((await ok(...serve(open))).pid, o.pid);
  await fails(4, "conflict", ...serve(open, "--reviewer", "alice"));
});

test("wait on a url whose server hangs exits 8 on time", async () => {
  const hung = http.createServer(() => {});
  await new Promise((r) => hung.listen(0, "127.0.0.1", r));
  const started = Date.now();
  const e = await fails(8, "timeout", "wait", `http://127.0.0.1:${hung.address().port}/#/task/x`, "--timeout", "0.5s");
  assert.ok(Date.now() - started < 3000);
  assert.match(e.message, /no answer from the server/);
  hung.closeAllConnections();
  hung.close();
});

test("serve opens a task; stop refuses a server that is not decision-mill", async () => {
  const port = await freePort();
  ports.push(port);
  assert.equal((await ok("serve", TASK, "--port", String(port))).url, `http://127.0.0.1:${port}/#/task/demo-task`);
  await fails(8, "timeout", "wait", `http://127.0.0.1:${port}/#/task/demo-task`, "--timeout", "0.3s");
  // An unrelated server, and one reached through a tunnel from another machine.
  for (const body of [{}, { instance: { app: "decision-mill", pid: process.pid, host: "elsewhere", roots: [] } }]) {
    const other = http.createServer((q, r) => r.end(JSON.stringify(body)));
    await new Promise((r) => other.listen(0, "127.0.0.1", r));
    await fails(4, "conflict", "stop", "--port", String(other.address().port));
    other.close();
  }
});

test("labels.js keeps its text output, and asking for help succeeds on stdout", async () => {
  const old = (...a) => exec(process.execPath, [path.join(TOOL, "labels.js"), ...a]);
  for (const a of [["--help"], ["-h"], ["help"], ["stats", "--help"], []]) {
    const r = await old(...a);
    assert.deepEqual([r.status, r.stderr], [0, ""], a.join(" "));
    assert.match(r.stdout, /^usage: node labels\.js /);
  }
  const bad = await old("bogus");
  assert.deepEqual([bad.status, bad.stdout], [2, ""]);
  assert.match((await old("stats", TASK)).stdout, /^Keep or noise/);
  const wait = await old("wait", TASK, "--until", "done", "--timeout", "0.1s");
  assert.equal(wait.status, 2, "its timeout code is unchanged");
});

test("a checkout without dependencies says so", async () => {
  const dir = tmpdir();
  fs.cpSync(path.join(REPO, "bin"), path.join(dir, "bin"), { recursive: true });
  fs.copyFileSync(path.join(REPO, "package.json"), path.join(dir, "package.json"));
  fs.cpSync(TOOL, path.join(dir, "tools/spec-review"), { recursive: true, filter: (f) => !f.includes("node_modules") });
  const r = await exec(path.join(dir, "bin/decision-mill"), ["validate", SPEC]);
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 3);
  assert.equal(JSON.parse(r.stderr).next, "npm install");
});

test("Pass 5 CLI hardening: help flag precedence, --limit 0 paging, bad env PORT, labels-run/validate guards", async () => {
  // help --all --json --text: last output flag wins (--text beats earlier --json).
  const ht = await cli("help", "--all", "--json", "--text");
  assert.equal(ht.status, 0);
  assert.match(ht.stdout, /^decision-mill: /);

  // --limit 0 returns 0 rows without emitting a looping next_cursor.
  const lim0 = await ok("results", SPEC, "--all", "--limit", "0");
  assert.deepEqual(lim0.items, []);
  assert.equal(lim0.next_cursor, undefined);

  // Invalid PORT in env is refused as usage (exit 2) before spawning server.js.
  const badPort = await exec(BIN, ["serve", SPEC], { PORT: "99999" });
  assert.equal(badPort.status, 2);
  assert.equal(JSON.parse(badPort.stderr).code, "usage");

  // import-standin rejects a directory cleanly instead of crashing with EISDIR.
  await fails(2, "usage", "labels", "import-standin", TASK, root);

  // labels.js supports --flag=value and validates --format / infer-prompt numeric flags.
  const old = (...a) => exec(process.execPath, [path.join(TOOL, "labels.js"), ...a]);
  const badFmt = await old("export", TASK, "--format=xml");
  assert.equal(badFmt.status, 2);
  assert.match(badFmt.stderr, /bad --format/);
  const revEq = await old("stats", TASK, "--reviewer=nobody", "--json");
  assert.equal(revEq.status, 0, revEq.stderr);
  assert.equal(JSON.parse(revEq.stdout).reviewer, "nobody");
  const badOff = await old("infer-prompt", TASK, "--offset=-2");
  assert.equal(badOff.status, 2);
  // validate.js rejects missing flag value at end of argv.
  const valMiss = await exec(process.execPath, [path.join(TOOL, "validate.js"), "--specs"]);
  assert.equal(valMiss.status, 2);
  assert.match(valMiss.stderr, /needs a value/);
});
