// What each decision-mill command does. `run` returns { json, text, exit?, raw? };
// problems throw CliError. Nothing here prints.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import url from "node:url";
import { spawn } from "node:child_process";
import { CliError, EXIT } from "./cli-error.js";
import { discoverTasks, isTaskDir, loadTask } from "./task.js";
import { parseDuration, parseUntil, waitLoop, watchLoop } from "./wait.js";

// Modules that read the configuration are imported inside the commands: a hub file
// given as <file> has to become the configured hub first (see targetOf).
const SERVER = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "../server.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quote = (s) => (/^[\w@%+=:,./~-]+$/.test(s) ? s : `'${String(s).replaceAll("'", "'\\''")}'`);
const round = (x) => (typeof x === "number" ? Math.round(x * 1000) / 1000 : x);

export async function run(name, args, flags, { text }) {
  if (name.startsWith("labels ")) return labelsCommand(name.slice(7), args, flags, text);
  return { validate, serve, wait, results, stop }[name](args[0], flags);
}

// ---------- output ----------

// Drop keys that carry nothing (null, "", empty list or map), at every depth.
function prune(v) {
  if (Array.isArray(v)) return v.map(prune);
  if (!v || typeof v !== "object") return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, prune(x)])
    .filter(([, x]) => x != null && x !== "" && !(typeof x === "object" && !Object.keys(x).length)));
}

// `data` plus one page of rows under `key`. By default at most 20 rows and 4 KB;
// next_cursor says where the rest starts. An explicit --limit lifts the byte cap.
function page(data, key, rows, { limit, cursor = 0, all }) {
  let take = Math.min(limit ?? (all ? Infinity : 20), Math.max(0, rows.length - cursor));
  const build = () => {
    const end = cursor + take;
    return { ...prune(data), [key]: rows.slice(cursor, end).map(prune), total: rows.length, ...(end < rows.length && take > 0 ? { next_cursor: end } : {}) };
  };
  if (!all && limit == null) while (take > 1 && Buffer.byteLength(JSON.stringify(build())) > 4000) take--;
  return build();
}

// ---------- targets ----------

// What <file> names: { kind: "spec", dir, slug } | { kind: "specs"|"labels", dir }
// | { kind: "task", dir, id } | { kind: "hub", file }.
async function targetOf(ref) {
  const abs = path.resolve(ref);
  let st = null;
  try { st = fs.statSync(abs); } catch { /* maybe a task id */ }
  if (!st) {
    const { LABELS_ROOTS } = await import("./config.js");
    const t = discoverTasks(LABELS_ROOTS).find((x) => x.id === ref);
    if (t) return { kind: "task", dir: t.dir, id: t.id };
    throw new CliError("not_found", `no file, directory or label task '${ref}'`);
  }
  const dir = st.isDirectory() ? abs : path.dirname(abs);
  const base = path.basename(abs);
  if (isTaskDir(dir) && (st.isDirectory() || ["task.yaml", "items.jsonl"].includes(base))) return { kind: "task", dir, id: path.basename(dir) };
  if (st.isFile()) {
    if (base.endsWith(".md")) return { kind: "spec", dir, slug: base.slice(0, -3) };
    if (base === "decision-mill.yaml") return { kind: "specs", dir };
    if (/\.ya?ml$/.test(base)) {
      process.env.DECISION_MILL_HUB = abs; // read by config.js when it loads
      const { HUB } = await import("./config.js");
      if (HUB.labels.length || HUB.specs.length) return { kind: "hub", file: abs };
    }
  } else if (st.isDirectory()) {
    if (discoverTasks([abs]).length) return { kind: "labels", dir };
    const { specFiles } = await import("./spec-state.js");
    if (specFiles(abs).length) return { kind: "specs", dir };
  }
  throw new CliError("usage", `'${ref}' is not a spec, a directory of specs or label tasks, or a hub file`);
}

// A spec or a set of specs that has something to decide: a stray markdown file must
// not count as "all decided". Returns problems that keep items out of the counts.
async function decidable(t, ref) {
  const { scopeState, specFiles, specSummary } = await import("./spec-state.js");
  let st;
  try { st = scopeState(t.dir, t.slug); } catch (e) { throw e.code === 404 ? new CliError("usage", `'${ref}' is not a spec`) : e; }
  if (!st.counts.decidable) throw new CliError("failed", `'${ref}' has no items to decide`, { next: `decision-mill validate ${quote(ref)}` });
  return (t.slug ? [`${t.slug}.md`] : specFiles(t.dir)).flatMap((f) => specSummary(t.dir, f).parseErrors.map((e) => `${f}: ${e}`));
}

// ---------- validate ----------

async function validate(ref, o) {
  const t = await targetOf(ref);
  const { runValidate } = await import("./validate-run.js");
  const { HUB } = await import("./config.js");
  const dirs = t.kind === "hub" ? { specs: HUB.specs.map((e) => e.dir), labels: HUB.labels.map((e) => e.dir) }
    : t.kind === "spec" || t.kind === "specs" ? { specs: [t.dir] } : { labels: [t.dir] };
  const r = runValidate({ ...dirs, only: t.slug, strict: o.strict, locators: o.locators });
  if (!r.checked.specs && !r.checked.tasks && r.ok) throw new CliError("usage", `'${ref}' holds no spec or label task to check`);
  const json = page({ ok: r.ok, checked: r.checked, errors: r.errors, warnings: r.warnings }, "problems", r.problems, o);
  return { json, text: r.text, exit: r.ok ? EXIT.ok : EXIT.failed };
}

// ---------- serve / stop ----------

const hostOf = (o) => o.host || process.env.HOST || "127.0.0.1";
// Where a client on this machine reaches a bind address.
function baseUrl(host, port) {
  const h = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host;
  return `http://${h.includes(":") ? `[${h}]` : h}:${port}`;
}
// Who answers at a base url: null (nothing), { instance } or { other: true }.
async function probe(base) {
  let res;
  try { res = await fetch(`${base}/api/config`, { signal: AbortSignal.timeout(3000), redirect: "manual" }); }
  catch (e) { return ["ECONNREFUSED", "ECONNRESET"].includes(e.cause?.code) ? null : { other: true }; }
  const body = await res.json().catch(() => null);
  return body?.instance?.app === "decision-mill" ? { instance: body.instance } : { other: true };
}
const freePort = () => new Promise((ok, fail) => {
  const s = net.createServer().once("error", fail);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); });
});

async function serve(ref, o) {
  const t = await targetOf(ref);
  const { HUB } = await import("./config.js");
  const hub = t.kind === "hub" ? HUB : null;
  const host = o.host || process.env.HOST || hub?.host || "127.0.0.1";
  const rawPort = o.port ?? (process.env.PORT || hub?.port || 4599);
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new CliError("usage", `bad port '${rawPort}' (want 1-65535)`, { next: "decision-mill serve --help" });
  const base = baseUrl(host, port);
  const roots = hub ? [...hub.specs, ...hub.labels].map((e) => e.dir) : [t.dir];
  const stopCmd = `decision-mill stop --port ${port}${host === "127.0.0.1" ? "" : ` --host ${quote(host)}`}`;
  const done = async (pid, extra) => {
    const link = `${base}/${await deepLink(base, t)}`;
    return { json: { url: link, port, pid, ...extra, stop: stopCmd }, text: `${extra.already_running ? "already serving" : "serving"} ${link} (pid ${pid})\nstop: ${stopCmd}` };
  };
  // Who a server started by this command would record answers as (config.js order).
  const reviewer = o.reviewer || process.env.REVIEWER || hub?.reviewer || null;
  const elsewhere = async (why) => new CliError("conflict", `port ${port} ${why}`, {
    next: `decision-mill serve ${quote(ref)} --port ${await freePort()}${o.host ? ` --host ${quote(o.host)}` : ""}${o.reviewer ? ` --reviewer ${quote(o.reviewer)}` : ""}` });
  const busy = () => elsewhere("is already in use and does not serve this");

  const there = await probe(base);
  if (there) {
    const has = there.instance?.host === os.hostname() && Array.isArray(there.instance.roots) ? there.instance.roots : [];
    if (roots.every((r) => has.includes(r) || (t.kind === "task" && has.includes(path.dirname(r))))) {
      // Reusing a server that records someone else would misattribute the answers.
      const named = (r) => (r ? `as '${r}'` : "without a fixed reviewer");
      if (there.instance.reviewer !== reviewer) throw await elsewhere(`already serves this but records answers ${named(there.instance.reviewer)}, not ${named(reviewer)}`);
      return done(there.instance.pid, { already_running: true });
    }
    throw await busy();
  }

  const flag = { hub: "--hub", spec: "--specs", specs: "--specs" }[t.kind] || "--labels";
  const argv = [SERVER, flag, hub ? t.file : t.dir, "--port", String(port), "--host", host, ...(o.reviewer ? ["--reviewer", o.reviewer] : [])];
  // Only the given target: roots and hub configured in the environment stay out.
  const env = { ...process.env, SPECS_DIR: "", LABELS_ROOT: "", DECISION_MILL_HUB: "" };
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "decision-mill-"));
  const log = path.join(logDir, "server.log");
  const fd = fs.openSync(log, "a");
  const child = spawn(process.execPath, argv, { detached: true, stdio: ["ignore", fd, fd], env });
  fs.closeSync(fd);
  let exited = false;
  child.once("exit", () => { exited = true; }).once("error", () => { exited = true; });
  for (const deadline = Date.now() + 15000; Date.now() < deadline && !exited; await sleep(50)) {
    const p = await probe(base);
    if (p?.instance?.pid === child.pid) { child.unref(); return done(child.pid, { log }); }
  }
  const said = fs.readFileSync(log, "utf8").trim();
  fs.rmSync(logDir, { recursive: true, force: true });
  if (!exited) { child.kill(); throw new CliError("timeout", `the server did not answer on ${base} within 15s`, { retryable: true }); }
  if (/already in use/.test(said)) throw await busy();
  throw new CliError("failed", `the server did not start: ${said.split("\n").at(-1) || "no output"}`);
}

// The page for one target. Ids come from the server, which makes them unique.
async function deepLink(base, t) {
  const get = async (p) => (await fetch(base + p, { signal: AbortSignal.timeout(10000) })).json();
  if (t.kind === "task") return `#/task/${encodeURIComponent(t.id)}`;
  if (t.kind !== "spec" && t.kind !== "specs") return "";
  const set = (await get("/api/specsets")).sets.find((s) => s.dir === t.dir);
  return set ? `#/spec/${set.id}${t.slug ? `/${encodeURIComponent(t.slug)}` : ""}` : "";
}

async function stop(_, o) {
  if (!o.port) throw new CliError("usage", "stop needs --port N", { next: "decision-mill stop --help" });
  const base = baseUrl(hostOf(o), o.port);
  const p = await probe(base);
  if (!p) throw new CliError("not_found", `nothing is listening on ${base}`);
  // The pid means something only on the machine the server runs on (not through a tunnel).
  if (!p.instance || p.instance.host !== os.hostname()) throw new CliError("conflict", `${base} is not a decision-mill server this command can stop`);
  const { pid } = p.instance;
  try { process.kill(pid, "SIGTERM"); }
  catch (e) { if (e.code !== "ESRCH") throw new CliError("failed", `could not stop pid ${pid}: ${e.message}`); }
  for (const deadline = Date.now() + 5000; Date.now() < deadline; await sleep(50)) {
    if (!await probe(base)) return { json: { stopped: true, port: o.port, pid }, text: `stopped ${base} (pid ${pid})` };
  }
  throw new CliError("timeout", `pid ${pid} was told to stop but still answers on ${base}`, { retryable: true, write_sent: true });
}

// ---------- wait ----------

// A url printed by serve: the page after # says which spec or task.
function parsePage(ref) {
  try {
    const u = new URL(ref);
    const parts = u.hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
    if (parts[0] === "w") parts.splice(0, 2);
    const base = u.origin + u.pathname.replace(/(index\.html)?\/*$/, "").replace(/\/+$/, "");
    if (parts[0] === "task" && parts[1]) return { mode: "label", base, id: parts[1] };
    return { mode: "spec", base, ...(parts[0] === "spec" ? { set: parts[1], slug: parts[2] } : {}) };
  } catch { throw new CliError("usage", `bad url '${ref}'`); }
}

async function wait(ref, o) {
  const bad = (message) => new CliError("usage", message, { next: "decision-mill wait --help" });
  const totalS = parseDuration(o.timeout ?? "1h");
  if (totalS == null) throw bad(`bad --timeout '${o.timeout}' (want 90s, 15m, 3h or seconds)`);
  const remote = /^https?:\/\//i.test(ref) ? parsePage(ref) : null;
  const t = remote ? null : await targetOf(ref);
  if (t && ["labels", "hub"].includes(t.kind)) throw bad(`'${ref}' holds several tasks; wait for one spec or task`);
  const mode = remote ? remote.mode : t.kind === "task" ? "label" : "spec";
  const until = o.until || (mode === "label" ? "done" : "all-decided");
  const cond = parseUntil(until, mode);
  if (cond.error) throw bad(cond.error);
  if (o.reviewer && mode === "spec") throw bad("--reviewer applies to label tasks, not specs");
  if (o.since && cond.kind !== "change") throw bad("--since works only with --until change");

  let r;
  if (remote) {
    r = await waitLoop({ totalS, perRequestS: 240, buildUrl: ({ since, timeout, extra }) => {
      const q = new URLSearchParams({ until, timeout: String(timeout) });
      const add = { since: since || o.since, round: extra?.round, reviewer: mode === "label" ? o.reviewer : null, set: remote.set, spec: remote.slug };
      for (const [k, v] of Object.entries(add)) if (v != null) q.set(k, String(v));
      return `${remote.base}/api/${mode === "label" ? `task/${encodeURIComponent(remote.id)}` : "specs"}/wait?${q}`;
    } });
  } else {
    const base = { since: o.since || null, round: null };
    let check, broken;
    if (mode === "label") {
      const { labelWaitState, labelCondition } = await import("./label-api.js");
      broken = loadTask(t.dir, t.id).errors;
      check = () => { const st = labelWaitState(t, o.reviewer); return { ...labelCondition(st, cond, base), body: st }; };
    } else {
      broken = await decidable(t, ref);
      const { scopeState, specCondition } = await import("./spec-state.js");
      check = () => { const st = scopeState(t.dir, t.slug); return { ...specCondition(st, cond, base), body: { spec: t.slug, ...st } }; };
    }
    // An unreadable item is in no count, so the wait could end before it is answered.
    if (broken.length) throw new CliError("failed", `cannot wait, ${broken.length} format error(s): ${broken[0]}`, { next: `decision-mill validate ${quote(ref)}` });
    r = await watchLoop({ totalS, check, intervalMs: 1000 });
  }

  const b = r.body || {};
  const c = b.counts;
  const progress = !r.body ? "no answer from the server" : c ? `${c.decided}/${c.decidable} decided, ${c.open} open` : `${b.labeled}/${b.items} labeled${b.waves ? `, waves ${b.waves.state}` : ""}`;
  if (r.code === 2) {
    const again = `decision-mill wait ${quote(ref)} --until ${quote(until)}${o.timeout ? ` --timeout ${quote(o.timeout)}` : ""}`;
    throw new CliError("timeout", `${until} not reached after ${o.timeout || "1h"}: ${progress}`, { retryable: true, next: again });
  }
  if (r.code === 1) {
    const s = r.httpStatus;
    if (remote && (s == null || s >= 500)) throw new CliError("unavailable", r.message, { retryable: true });
    throw new CliError(s === 404 ? "not_found" : "usage", r.message, { next: "decision-mill wait --help" });
  }
  const { status, set, spec, counts, task, reviewer, items, labeled, comments, current, unit, waves, etag } = b;
  return { json: prune({ status, until, set, spec, counts, task, reviewer, items, labeled, comments, current, unit, waves, etag }), text: `${until}: ${progress}` };
}

// ---------- results ----------

async function results(ref, o) {
  const t = await targetOf(ref);
  if (t.kind === "labels" || t.kind === "hub") throw new CliError("usage", `'${ref}' holds several tasks; give one spec or task`, { next: "decision-mill labels tasks" });
  if (t.kind === "task") {
    const run = await import("./labels-run.js");
    const st = run.stats(t.dir, o);
    const rows = run.exportRows(t.dir, o).json.filter((r) => r.source !== "model-standin");
    const say = rows.map((r) => [r.item_id, r.label, r.reviewer, r.note].filter(Boolean).join("\t"));
    return { json: page(statsBrief(st.json, t.id), "labels", rows, o), text: [st.text, ...(say.length ? ["", ...say] : [])].join("\n") };
  }
  if (o.reviewer) throw new CliError("usage", "--reviewer applies to label tasks, not specs");
  const errors = await decidable(t, ref);
  const { specFiles, scopeState } = await import("./spec-state.js");
  const { parseSpec } = await import("./parser.js");
  const rows = [];
  for (const f of t.slug ? [`${t.slug}.md`] : specFiles(t.dir)) {
    for (const it of parseSpec(fs.readFileSync(path.join(t.dir, f), "utf8")).items) {
      const m = it.meta, status = m.status || "open";
      if (it.kind === "general" || (!o.all && status === "open" && !m.decision)) continue;
      rows.push({ id: it.id, ...(t.slug ? {} : { spec: f.slice(0, -3) }), title: it.title, status, decision: m.decision, detail: m.decision_detail, decided_at: m.decided_at });
    }
  }
  const { counts } = scopeState(t.dir, t.slug);
  // An item that does not parse is in no count, so say so next to the counts.
  const data = { spec: t.slug, counts, unreadable: errors.length || null, first_problem: errors[0]?.slice(0, 200) };
  const text = [`${counts.decided}/${counts.decidable} decided, ${counts.open} open${errors.length ? `, ${errors.length} unreadable (run validate)` : ""}`,
    ...rows.map((r) => [r.id, r.decision || r.status, r.title, r.detail].filter(Boolean).join("\t"))].join("\n");
  return { json: page(data, "items", rows, o), text };
}

// ---------- labels ----------

const rate = (r) => (r && r.compared ? { rate: round(r.rate), agree: r.agree, compared: r.compared, ci: r.ci.map(round) } : { compared: 0 });

// The part of a Results payload that answers "can I trust it?".
function statsBrief(r, id) {
  if (r.kind === "speakers") {
    return { task: id, conversations: r.conversations.map((c) => ({ id: c.id, labeled: round(c.progress.rate), purity: rate(c.purity),
      systems: c.systems.map((s) => ({ id: s.id, one_to_one: round(s.one_to_one), many_to_one: round(s.many_to_one) })) })) };
  }
  const c = r.counts;
  return {
    task: id, reviewer: r.reviewer, counts: { items: c.items, labeled: c.humanLabeled, unsure: c.humanAbstained, filled: c.filled || null, by_label: c.labelDist, rounds: c.rounds.total, rounds_done: c.rounds.done },
    verdict: r.usefulness.verdict, headline: r.usefulness.headline, models: r.models.map((m) => ({ id: m.id, kind: m.kind, ...rate(m), missing: m.missing || null })),
    waves: r.waves ? wavesBrief(r.waves) : null,
  };
}
const WAVE_NEXT = { unfrozen: "labels next-wave", inferring: "labels infer-prompt, label every item, labels import-standin, labels next-wave", labeling: "wait --until wave-ready", done: "results" };
const wavesBrief = (w) => ({
  state: w.status.state, frozen: w.status.frozen, planned: w.status.count, current: w.status.current,
  waves: w.status.waves.map((x) => ({ n: x.n, strategy: x.strategy, labeled: x.labeled, size: x.size })),
  standin: { name: w.status.standin, verdict: w.evaluation.verdict, accept: w.evaluation.accept, holdout: rate(w.evaluation.holdout) },
  final: { human: w.final.human, standin: w.final.standin, unlabeled: w.final.uncovered }, next: WAVE_NEXT[w.status.state], problems: w.problems,
});

async function labelsCommand(cmd, args, o, text) {
  const run = await import("./labels-run.js");
  const [ref, file] = args;
  const out = (r, json) => ({ json, text: [r.note, r.text].filter(Boolean).join("\n") });
  try {
    const absent = cmd === "tasks" && args.find((a) => !fs.existsSync(a));
    if (absent) throw new CliError("not_found", `no directory '${absent}'`, { next: "decision-mill labels tasks --help" });
    if (cmd === "tasks") { const r = run.listTasks(args); return out(r, page({}, "tasks", r.json.map((t) => ({ ...t, errors: t.errors || null, archived: t.archived || null })), o)); }
    if (cmd === "stats") {
      const r = run.stats(ref, { ...o, exportTruth: true });
      return out(r, o.all ? r.json : prune(statsBrief(r.json, run.resolveTask(ref).id)));
    }
    if (cmd === "waves") { const r = run.waves(ref, o); return out(r, o.all ? r.json : prune({ task: run.resolveTask(ref).id, ...wavesBrief(r.json) })); }
    if (cmd === "comments") {
      const r = run.comments(ref, o);
      const rows = r.json.groups.flatMap((g) => g.comments.map((c) => ({ item_id: c.item_id, on: g.key, quote: c.quote, text: c.text, tags: c.tags, reviewer: c.reviewer })));
      return out(r, page({ by_tag: r.json.tagTotals, groups: r.json.groups.map((g) => ({ on: g.key, kind: g.kind, total: g.total, tags: g.tags })) }, "comments", rows, o));
    }
    if (cmd === "export") {
      if (o.format && (o.limit != null || o.cursor != null)) throw new CliError("usage", "--format prints every row; drop --limit and --cursor");
      const r = run.exportRows(ref, o);
      return o.format || text ? { raw: r.text } : out(r, page({}, "rows", r.json, o));
    }
    const r = cmd === "infer-prompt" ? run.inferPrompt(ref, o) : cmd === "next-wave" ? run.freezeWave(ref, o) : await run.importStandin(ref, file, o);
    return out(r, prune(r.json));
  } catch (e) {
    if (e instanceof CliError && !e.next) e.next = e.kind === "not_found" && !file ? "decision-mill labels tasks" : `decision-mill labels ${cmd} --help`;
    throw e;
  }
}
