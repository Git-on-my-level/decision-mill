// Label-mode HTTP API. Mounted by server.js under /api/task*; every write goes
// through labelstore.appendRows, whose per-file queue serializes concurrent
// requests (the browser, a stand-in agent and a second reviewer at once).
//
//   GET  /api/tasks                         task list with this reviewer's progress
//   GET  /api/task/:id                      task config, light item index, rounds
//   GET  /api/task/:id/item/:item           one item (hidden stripped while blind)
//   GET  /api/task/:id/labels               every reviewer's latest labels (agents)
//   GET  /api/task/:id/results[?fill=1]     agreement, per stratum, threshold curves
//   GET  /api/task/:id/media?src=media/x    a media file, with Range support
//   POST /api/task/:id/label                one row: {item_id, label?, fields?, note?}
//   POST /api/task/:id/undo                 {item_id} -> appends label: null
//   POST /api/task/:id/labels               agent batch: {reviewer, labels:[...]}
//                                           source is always model-standin
//   GET  /api/task/:id/wait?until=…          long-poll for agents (wave-ready,
//                                           round-done, labeled>=N, done, change,
//                                           commented, commented>=N)
//   GET  /api/task/:id/comments[?item=]     line comments (live rows, every reviewer)
//   POST /api/task/:id/comment              {action: create|edit|delete|restore, …}
//   POST /api/task/:id/archive | /restore   move the task into <root>/_archive/ or back

import { isPerson, speakerStates, suggestions, segmentLabel, progress, auditSample, speakerResults, exportTruth } from "./speakers.js";
import fs from "node:fs";
import path from "node:path";
import { discoverTasks, loadTask, getPath } from "./task.js";
import { proposalText } from "./proposal.js";
import { pairText } from "./pair.js";
import { variantsText } from "./variants.js";
import { readTaskLabels, reviewerFile, safeReviewer, buildRow, appendRows, readRows } from "./labelstore.js";
import { buildRounds, currentRound } from "./rounds.js";
import { computeResults, positiveLabel, modelVerdict } from "./results.js";
import { readWaves, nextWave, waveStatus, waveReviewer, humanStatesOf } from "./waves.js";
import { parseUntil, requestTimeout, longPoll, etagOf } from "./wait.js";
import { readTaskComments, liveComments, publicComment, buildCommentRow, appendComment, commentSummary } from "./comments.js";
import { lastActivity, createdAt, isStale, evaluateEnough, estimateMinutes, archiveTask, restoreTask, rootWorkspace } from "./lifecycle.js";

// Task cache keyed by the mtimes of task.yaml and items.jsonl, so editing either
// file is picked up on the next request without a restart.
const cache = new Map();
function stamp(dir) {
  const st = (f) => { try { const s = fs.statSync(path.join(dir, f)); return `${s.ino}:${s.mtimeMs}:${s.size}`; } catch { return "-"; } };
  return `${st("task.yaml")}|${st("items.jsonl")}|${st("conversations.json")}`;
}
function getTask(entry) {
  const key = stamp(entry.dir);
  const hit = cache.get(entry.dir);
  if (hit && hit.key === key) return hit.value;
  const loaded = loadTask(entry.dir, entry.id);
  const value = { ...loaded, dir: entry.dir, byId: new Map(loaded.items.map((it) => [it.id, it])), rounds: buildRounds(loaded.items, loaded.task) };
  cache.set(entry.dir, { key, value });
  return value;
}

// The task's rounds: fixed rounds, or (waves mode) the frozen waves, read fresh on
// every request because an agent freezes the next wave from the CLI.
function roundsFor(entry, t) {
  if (!t.task.waves) return { rounds: t.rounds, waves: null, errors: [] };
  const { waves, errors } = readWaves(entry.dir);
  return { rounds: waves.map((w) => ({ n: w.wave, ids: w.ids.filter((id) => t.byId.has(id)), pinned: true, strategy: w.strategy })), waves, errors };
}

const modelVerdictsFn = (t) => {
  const pos = new Map(t.task.models.map((m) => [m.id, positiveLabel(m, t.items)]));
  return (it) => t.task.models.map((m) => modelVerdict(m, it, pos.get(m.id)));
};

// Waves mode: freeze wave 1 the first time the task is opened, so a fresh task is
// labelable without an agent. Later waves are frozen by the agent (labels.js
// next-wave) once stand-in labels exist. Exclusive create: concurrent opens are safe.
function ensureFirstWave(entry, t, reviewer) {
  if (!t.task.waves) return;
  const { waves, errors } = readWaves(entry.dir);
  if (waves.length || errors.length || !t.items.length) return;
  nextWave({ dir: entry.dir, task: t.task, items: t.items, labels: readTaskLabels(entry.dir), reviewer, opts: { modelVerdicts: modelVerdictsFn(t) } });
}

// A reviewer's own human labels (what blind mode and progress are keyed on).
const humanStates = (labels, reviewer) => humanStatesOf(labels, safeReviewer(reviewer));
function ownStates(labels, reviewer) {
  const r = labels.reviewers[safeReviewer(reviewer)];
  return r ? r.states : new Map();
}

// Where a task stands for this reviewer: progress, lifecycle, and what still waits
// on them (the home inbox). `ctx.rootWorkspaces` maps a labels root to the
// workspace a hub assigns it.
function taskSummary(entry, reviewer, ctx = {}) {
  const t = getTask(entry);
  const labels = readTaskLabels(entry.dir);
  const mine = humanStates(labels, reviewer);
  const labeled = t.items.filter((it) => mine.has(it.id)).length;
  const standin = Object.values(labels.reviewers).filter((r) => [...r.states.values()].some((s) => s.label != null && s.source === "model-standin")).length;
  const { rounds, waves } = roundsFor(entry, t);
  const cur = currentRound(rounds, mine);
  const ws = waves ? waveStatus({ task: t.task, items: t.items, waves, labels, reviewer }) : null;
  const roundsDone = rounds.filter((r) => r.ids.every((id) => mine.has(id))).length;
  const comments = liveComments(readTaskComments(entry.dir)).length;
  // Cards waiting on the human now: the rest of the current round or wave. A waves
  // task between waves waits on the agent instead.
  const waitingOn = !t.items.length ? "items" : ws && ws.state === "inferring" ? "agent" : cur < rounds.length ? "human" : null;
  const remaining = waitingOn === "human" ? rounds[cur].ids.filter((id) => !mine.has(id)).length : 0;
  const unlabeled = t.items.length - labeled;
  let enough = null;
  if (t.task.enough_when) {
    let models = [];
    if (t.task.enough_when.ci_half_width) {
      const res = computeResults({ task: t.task, items: t.items, labels, reviewer: safeReviewer(reviewer), waves });
      models = res.models.filter((m) => m.kind === "model").map((m) => ({ id: m.id, compared: m.compared, ci: m.ci }));
    }
    enough = evaluateEnough(t.task.enough_when, { labeled, roundsDone, comments, models });
  }
  const last = lastActivity(entry.dir);
  const created = createdAt(t.task, entry.dir);
  const status = entry.archived ? "archived" : t.task.status;
  return {
    id: entry.id, title: t.task.title, question: t.task.question, blind: t.task.blind,
    items: t.items.length, empty: !t.items.length, pending: Boolean(t.task.pending) && !t.items.length, labeled, standinReviewers: standin,
    rounds: { total: ws ? ws.count : rounds.length, done: roundsDone, current: cur < rounds.length ? cur + 1 : null, size: ws ? ws.size : t.task.round_size },
    waves: ws ? { state: ws.state, frozen: ws.frozen, count: ws.count, current: ws.current } : null,
    errors: t.errors.length, warnings: t.warnings.length,
    workspace: t.task.workspace || rootWorkspace(entry.root, ctx.rootWorkspaces), status, archived: Boolean(entry.archived), canArchive: !entry.archived && !entry.isRoot,
    decision: t.task.decision, enough, minutes_per_round: t.task.minutes_per_round,
    waitingOn, remaining, unlabeled, minutes: estimateMinutes(t.task, remaining), minutesAll: estimateMinutes(t.task, unlabeled),
    comments, lastActivity: last ? new Date(last).toISOString() : null, created: created ? new Date(created).toISOString() : null,
    stale: isStale(status, last),
  };
}
export function taskSummaries(roots, reviewer, ctx = {}) {
  return discoverTasks(roots).map((entry) => taskSummary(entry, reviewer, ctx));
}

// Where a task stands for a waiting agent: the human's progress through rounds or
// waves, read fresh from the files. `want` names the human; by default it is the
// reviewer with the most human labels (as in waves mode), because an agent's
// request carries no reviewer identity of its own.
export function labelWaitState(entry, want) {
  if (!fs.existsSync(path.join(entry.dir, "task.yaml"))) {
    throw Object.assign(new Error(`task '${entry.id}' no longer exists`), { code: 404 });
  }
  const t = getTask(entry);
  const labels = readTaskLabels(entry.dir);
  const who = want ? safeReviewer(want) : waveReviewer(t.task.waves, labels, null);
  const human = humanStatesOf(labels, who);
  const { rounds, waves } = roundsFor(entry, t);
  const ws = waves ? waveStatus({ task: t.task, items: t.items, waves, labels, reviewer: who }) : null;
  const cur = currentRound(rounds, human);
  // Ignore temp files (e.g. wave-N.json.*.tmp) so atomic writes do not cause spurious etag churn.
  const files = [], cfiles = [];
  for (const [sub, ext] of [["labels", ".jsonl"], ["waves", ".json"], ["comments", ".jsonl"]]) {
    const d = path.join(entry.dir, sub);
    let names;
    try { names = fs.readdirSync(d).sort(); } catch (e) { if (e.code === "ENOENT" || e.code === "ENOTDIR") continue; throw e; }
    for (const f of names) {
      if (!f.endsWith(ext)) continue;
      try {
        const st = fs.statSync(path.join(d, f));
        if (!st.isFile()) continue;
        const sig = `${f}:${st.ino}:${st.mtimeMs}:${st.size}`;
        files.push(`${sub}/${sig}`);
        if (sub === "comments") cfiles.push(sig);
      } catch { /* raced */ }
    }
  }
  const labeled = t.items.filter((it) => human.has(it.id)).length;
  return {
    task: entry.id, kind: t.task.kind || "label", reviewer: who, items: t.items.length, labeled,
    comments: liveComments(readTaskComments(entry.dir)).length, commentsEtag: etagOf(cfiles.join("|")),
    unit: ws ? "wave" : "round",
    rounds: rounds.map((r) => ({ n: r.n, size: r.ids.length, labeled: r.ids.filter((id) => human.has(id)).length })),
    current: cur < rounds.length ? rounds[cur].n : null,
    waves: ws ? { state: ws.state, frozen: ws.frozen, count: ws.count, current: ws.current } : null,
    etag: etagOf(`${stamp(entry.dir)}|${files.join("|")}`),
  };
}

// Is `cond` satisfied? Returns {done} or {error} for a condition this task can
// never meet (so a waiter exits instead of hanging). `base` carries the round a
// round-done wait started on, filled in on first evaluation.
export function labelCondition(st, cond, base) {
  if (st.kind === "speakers" && !["labeled>=", "change"].includes(cond.kind)) return { error: `speaker tasks support only labeled>=N and change` };
  if (cond.kind === "labeled>=") {
    if (st.items && cond.n > st.items) return { error: `labeled>=${cond.n} can never hold: the task has ${st.items} item(s)` };
    return { done: Boolean(st.items) && st.labeled >= cond.n };
  }
  if (cond.kind === "change") { if (!base.since) base.since = st.etag; return { done: st.etag !== base.since }; }
  // commented: any new comment row since the wait began; commented>=N: N live comments.
  if (cond.kind === "commented") { if (!base.since) base.since = st.commentsEtag; return { done: st.commentsEtag !== base.since }; }
  if (cond.kind === "commented>=") return { done: st.comments >= cond.n };
  if (cond.kind === "wave-ready") {
    if (!st.waves) return { error: "this task uses rounds, not waves — wait with round-done" };
    return { done: st.waves.state === "inferring" || st.waves.state === "done" };
  }
  const allDone = st.rounds.length > 0 && st.current == null && (!st.waves || st.waves.state === "done");
  if (cond.kind === "done") return { done: allDone };
  // round-done: the round (or wave) that was current when the wait began.
  if (base.round == null) base.round = st.current;
  if (base.round == null) return { done: st.rounds.length > 0 };
  const r = st.rounds.find((x) => x.n === Number(base.round));
  if (!r) return { error: `${st.unit} ${base.round} does not exist` };
  return { done: r.labeled >= r.size };
}

// Search text: what a reviewer reads. Item and evidence `url`s are not in it.
const segText = (segs) => (Array.isArray(segs) ? segs.map((s) => s && s.text).filter(Boolean).join(" ") : "");
function visibleText(it) {
  const c = it.content || {};
  return [it.id, it.title, it.summary, c.type === "transcript" ? segText(c.segments) : c.type === "proposal" ? proposalText(c) : c.type === "pair" ? pairText(c) : c.type === "variants" ? variantsText(c) : c.body].filter(Boolean).join("\n");
}

export function searchTasks(roots, terms, limit) {
  const out = [];
  if (limit <= 0) return out;
  for (const entry of discoverTasks(roots)) {
    const t = getTask(entry);
    for (const it of t.items) {
      const hay = visibleText(it);
      const low = hay.toLowerCase();
      if (!terms.every((term) => low.includes(term))) continue;
      const idx = low.indexOf(terms[0]);
      const start = Math.max(0, idx - 40);
      out.push({ type: "item", task: entry.id, taskTitle: t.task.title, id: it.id, title: it.title || it.id,
        snippet: (start > 0 ? "…" : "") + hay.slice(start, idx + 130).replace(/\s+/g, " ") + "…" });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

// What a reviewer may see of an item. While the task is blind and this reviewer
// has not labeled it, hidden model answers and the stratum (which usually encodes
// them, e.g. "nano_discard_jev_keep") are withheld by the server, not just the UI.
// Everything else passes through, including `url`: a source link is visible meta,
// not a model answer.
function viewItem(t, it, labeledByMe) {
  const blindNow = t.task.kind === "speakers" || (t.task.blind && !labeledByMe);
  const { hidden, stratum, ...rest } = it;
  const out = { ...rest };
  if (!blindNow) {
    out.stratum = stratum;
    out.hidden = hidden;
    out.reveal = t.task.models.map((m) => {
      const pos = positiveLabel(m, t.items);
      const score = getPath(it, m.score_path);
      const scoreNum = typeof score === "number" ? score : typeof score === "string" && score.trim() !== "" ? Number(score) : NaN;
      return { model: m.id, verdict: modelVerdict(m, it, pos), score: Number.isFinite(scoreNum) ? scoreNum : null, threshold: m.threshold };
    });
  }
  out.blinded = blindNow;
  return out;
}

const publicState = (s) => (s ? { label: s.label, scope:s.scope, fields: s.fields || {}, note: s.note || null, at: s.at || null, source: s.source || "human" } : null);

const NOT_FOUND_CODES = new Set(["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG"]);

function serveMedia(req, res, t, src, json) {
  const rel = String(src || "");
  if (!rel || rel.includes("\0") || rel.startsWith("/") || rel.startsWith("\\") || rel.split(/[\\/]/).includes("..")) return json(res, 400, { error: "bad media path" });
  const mediaRoot = path.resolve(t.dir, "media");
  const abs = path.resolve(t.dir, rel);
  if (!abs.startsWith(mediaRoot + path.sep)) return json(res, 400, { error: "media must live under the task's media/ directory" });
  let stat, realAbs, realRoot;
  try {
    stat = fs.statSync(abs);
    if (!stat.isFile()) return json(res, 404, { error: "media not found" });
    realAbs = fs.realpathSync(abs);
    realRoot = fs.realpathSync(mediaRoot);
  } catch (e) {
    if (NOT_FOUND_CODES.has(e.code)) return json(res, 404, { error: "media not found" });
    throw e;
  }
  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  if (!realAbs.startsWith(rootPrefix)) return json(res, 400, { error: "bad media path" });
  const size = stat.size;
  const TYPES = { ".m4a": "audio/mp4", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".opus": "audio/ogg", ".webm": "audio/webm", ".aac": "audio/aac", ".flac": "audio/flac",
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".mp4": "video/mp4" };
  const type = TYPES[path.extname(abs).toLowerCase()] || "application/octet-stream";
  // Range support: Safari will not play (and no browser will seek) audio without it.
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ""));
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    let end = range[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end) { res.writeHead(416, { "content-range": `bytes */${size}` }); return res.end(); }
    res.writeHead(206, { "content-type": type, "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${size}`, "accept-ranges": "bytes", "cache-control": "no-store" });
    const stream = fs.createReadStream(abs, { start, end });
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    return stream.pipe(res);
  }
  res.writeHead(200, { "content-type": type, "content-length": size, "accept-ranges": "bytes", "cache-control": "no-store" });
  const stream = fs.createReadStream(abs);
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
}

// Returns false when the path is not a label route (server.js falls through).
export async function handleLabelApi(req, res, u, { roots, reviewer, readBody, json, HttpError, rootWorkspaces }) {
  const p = u.pathname;
  if (p === "/api/tasks" && req.method === "GET") return json(res, 200, { reviewer, tasks: taskSummaries(roots, reviewer, { rootWorkspaces }) });

  const m = p.match(/^\/api\/task\/([^/]+)(?:\/(item|labels|results|media|label|undo|speakers|suggestions|wait|comments|comment|archive|restore)(?:\/(.+))?)?$/);
  if (!m) return false;
  const [, taskId, sub, rest] = m;
  if (rest != null && sub !== "item") return false;
  const entry = discoverTasks(roots).find((e) => e.id === decodeURIComponent(taskId));
  if (!entry) throw new HttpError(404, `unknown task '${decodeURIComponent(taskId)}'`);
  const t = getTask(entry);
  const hasHumanRows = (name) => {
    const target = safeReviewer(name).toLowerCase();
    const reviewers = readTaskLabels(entry.dir).reviewers;
    const matchKey = Object.keys(reviewers).find((k) => k.toLowerCase() === target);
    const existing = matchKey ? reviewers[matchKey] : null;
    return Boolean(existing && existing.hasHumanRow);
  };

  if (sub === "wait" && req.method === "GET") {
    const until = u.searchParams.get("until") || "";
    const cond = parseUntil(until, "label");
    if (cond.error) throw new HttpError(400, cond.error);
    const timeoutS = requestTimeout(u.searchParams.get("timeout"));
    if (timeoutS == null) throw new HttpError(400, "timeout must be seconds (or 90s, 5m)");
    const base = { since: u.searchParams.get("since") || null, round: u.searchParams.get("round") || null };
    const want = u.searchParams.get("reviewer")?.trim() || null;
    const taskName = entry.id;
    return longPoll(req, res, json, { timeoutS, check: () => {
      const live = discoverTasks(roots).find((e) => e.id === taskName);
      if (!live) return { error: `task '${taskName}' no longer exists`, code: 404 };
      const st = labelWaitState(live, want);
      const r = labelCondition(st, cond, base);
      if (r.error) return { error: r.error, code: 409 };
      return { done: r.done, body: { until, ...st, since: base.since, baseline: { round: base.round } } };
    } });
  }
  if ((sub === "archive" || sub === "restore") && req.method === "POST") {
    const r = sub === "archive" ? archiveTask(entry) : restoreTask(entry);
    if (r.error) return json(res, 409, { error: r.error });
    cache.delete(entry.dir);
    const moved = discoverTasks(roots).find((e) => path.resolve(e.dir) === path.resolve(r.dir));
    return json(res, 200, { ok: true, dir: r.dir, task: moved ? taskSummary(moved, reviewer, { rootWorkspaces }) : null });
  }
  if (sub === "comments" && req.method === "GET") {
    const want = u.searchParams.get("item");
    const all = liveComments(readTaskComments(entry.dir), want || null).map(publicComment);
    return json(res, 200, { task: entry.id, tags: t.task.comment_tags, comments: all });
  }
  if (sub === "comment" && req.method === "POST") {
    const body = await readBody(req);
    if (body.reviewer && safeReviewer(body.reviewer) !== safeReviewer(reviewer)) return json(res, 400, { error: "comments are attributed to the request's reviewer; omit reviewer" });
    const own = readTaskComments(entry.dir).reviewers[safeReviewer(reviewer)]?.comments || new Map();
    const built = buildCommentRow(body, { task: t.task, itemIds: new Set(t.byId.keys()), reviewer, own });
    if (built.error) return json(res, 400, { error: built.error });
    await appendComment(entry.dir, reviewer, built.row);
    const after = readTaskComments(entry.dir);
    const c = after.reviewers[safeReviewer(reviewer)]?.comments.get(built.row.comment_id);
    return json(res, 200, { ok: true, row: built.row, comment: c ? { ...publicComment(c), deleted: c.deleted } : null,
      comments: liveComments(after, built.row.item_id).map(publicComment) });
  }
  if (sub === "suggestions") {
    const states = speakerStates(readTaskLabels(entry.dir), safeReviewer(reviewer));
    const picks = suggestions(t.items, states, t.task.suggest_threshold, t.task.kind === "speakers");
    if (req.method === "GET") return json(res, 200, { suggestions: picks });
    if (req.method === "POST") {
      const body = await readBody(req);
      const ids = body.ids;
      if (!Array.isArray(ids) || !ids.length || !ids.every((id) => typeof id === "string" && Object.hasOwn(picks, id))) return json(res, 409, { error: "suggestions changed; refresh the preview" });
      const itemIds = new Set(t.byId.keys());
      const rows = [];
      for (const id of new Set(ids)) {
        const built = buildRow({ item_id: id, label: picks[id].label, ...(t.task.kind === "speakers" ? { scope: "group" } : {}) }, { task: t.task, itemIds, reviewer, source: "suggested-accepted" });
        if (built.error) return json(res, 400, { error: built.error });
        rows.push(built.row);
      }
      await appendRows(reviewerFile(entry.dir, reviewer), rows);
      return json(res,200,{ok:true,rows});
    }
  }
  if (sub === "speakers" && req.method === "GET" && t.task.kind === "speakers") {
    const labels = readTaskLabels(entry.dir), states = speakerStates(labels,safeReviewer(reviewer));
    const roster = ["You"];
    const history = Object.values(labels.reviewers).flatMap(r => readRows(r.file).rows).sort((a,b) => (a.at || "").localeCompare(b.at || ""));
    for (const s of history) if (s.source !== "model-standin" && isPerson(s.label) && !roster.includes(s.label)) roster.push(s.label);
    const queue = [...t.items].sort((a,b) => Number(states.get(a.id)?.label != null)-Number(states.get(b.id)?.label != null) || ((b.content?.segments?.length || 0)-(a.content?.segments?.length || 0)) || a.id.localeCompare(b.id));
    return json(res,200,{ roster, queue:queue.map(it => ({...viewItem(t,it,false), label:states.get(it.id)?.label ?? null})), suggestions:suggestions(t.items,states,t.task.suggest_threshold),
      conversations:t.conversations.map(c => ({...c, progress:progress(c,states), segments:c.segments.map(s => ({...s,label:segmentLabel(s,states)})), audit:auditSample(c,t.task.audit?.per_conversation ?? 15).map(s => ({id:s.id,start:s.start,end:s.end,w0:s.w0,w1:s.w1,text:s.text,label:states.get(`audit:${s.id}`)?.label ?? null})) })) });
  }
  if (!sub && req.method === "GET") {
    ensureFirstWave(entry, t, reviewer);
    const labels = readTaskLabels(entry.dir);
    const own = ownStates(labels, reviewer);
    const mine = humanStates(labels, reviewer);
    const { rounds, waves, errors: waveErrors } = roundsFor(entry, t);
    const ccount = new Map();
    for (const c of liveComments(readTaskComments(entry.dir))) ccount.set(c.item_id, (ccount.get(c.item_id) || 0) + 1);
    const roundOf = new Map();
    for (const r of rounds) for (const id of r.ids) roundOf.set(id, r.n);
    const index = t.items.map((it) => {
      const s = own.get(it.id);
      const row = { id: it.id, title: it.title || null, round: roundOf.get(it.id), label: s && s.source !== "model-standin" ? s.label : null, note: s ? s.note : null,
        meta: it.meta ? { started_at: it.meta.started_at, duration_s: it.meta.duration_s, word_count: it.meta.word_count } : null };
      if (!t.task.blind || mine.has(it.id)) row.stratum = it.stratum ?? null;
      if (ccount.has(it.id)) row.comments = ccount.get(it.id);
      return row;
    });
    const cur = currentRound(rounds, mine);
    return json(res, 200, { task: t.task, errors: [...t.errors, ...waveErrors], warnings: t.warnings, reviewer, index,
      summary: taskSummary(entry, reviewer, { rootWorkspaces }),
      rounds: rounds.map((r) => ({ n: r.n, ids: r.ids, pinned: r.pinned, strategy: r.strategy })), current: cur,
      waves: waves ? waveStatus({ task: t.task, items: t.items, waves, labels, reviewer }) : null });
  }

  if (sub === "item" && req.method === "GET") {
    const id = decodeURIComponent(rest || "");
    const it = t.byId.get(id);
    if (!it) throw new HttpError(404, `unknown item '${id}'`);
    const labels = readTaskLabels(entry.dir);
    const own = ownStates(labels, reviewer).get(id);
    const labeledByMe = humanStates(labels, reviewer).has(id);
    return json(res, 200, { item: viewItem(t, it, labeledByMe), state: own && own.source !== "model-standin" ? publicState(own) : null,
      comments: liveComments(readTaskComments(entry.dir), id).map(publicComment) });
  }

  if (sub === "labels" && req.method === "GET") {
    // Agent read path: everything, with sources, so a caller can separate human
    // labels from stand-ins. Optional ?reviewer= and ?source= filters.
    const labels = readTaskLabels(entry.dir);
    const wantR = u.searchParams.get("reviewer")?.trim() || null;
    const wantS = u.searchParams.get("source")?.trim() || null;
    const out = {};
    for (const [name, r] of Object.entries(labels.reviewers)) {
      if (wantR && name !== safeReviewer(wantR)) continue;
      const rows = [];
      for (const [, s] of r.states) {
        if (s.label == null && !s.note) continue;
        if (wantS && (s.source || "human") !== wantS) continue;
        rows.push({ item_id: s.item_id, scope:s.scope, label: s.label, fields: s.fields, note: s.note, source: s.source || "human", at: s.at,
          ...(s.confidence != null ? { confidence: s.confidence } : {}), ...(s.rationale ? { rationale: s.rationale } : {}) });
      }
      out[name] = { labeled: rows.filter((x) => x.label != null).length, malformedRows: r.bad, labels: rows };
    }
    return json(res, 200, { task: entry.id, reviewers: out });
  }

  if (sub === "results" && req.method === "GET") {
    const labels = readTaskLabels(entry.dir);
    const want = u.searchParams.get("reviewer")?.trim() || null;
    const me = safeReviewer(reviewer);
    // Default truth is the requesting reviewer when they have labels, else every
    // human (latest wins) — what an agent calling without identity wants.
    const who = want ? safeReviewer(want) : labels.reviewers[me] ? me : null;
    const { waves } = roundsFor(entry, t);
    if (t.task.kind === "speakers") {
      const out = speakerResults(t,labels,who); exportTruth(t.dir,out); return json(res,200,out);
    }
    const out = computeResults({ task: t.task, items: t.items, labels, reviewer: who, fill: u.searchParams.get("fill") === "1", waves });
    // Line comments by model (letters unblinded only on cards this reviewer labeled)
    // and by tag.
    const humanOf = (id) => who ? humanStates(labels, who).has(id) : Object.keys(labels.reviewers).some((n) => humanStates(labels, n).has(id));
    out.comments = commentSummary({ task: t.task, items: t.items, comments: liveComments(readTaskComments(entry.dir)), revealed: (id) => !t.task.blind || humanOf(id) });
    if (out.waves) {
      const titles = new Map(t.items.map((it) => [it.id, it.title || null]));
      for (const x of out.waves.evaluation.misses) x.title = titles.get(x.item_id);
    }
    return json(res, 200, out);
  }

  if (sub === "media" && req.method === "GET") return serveMedia(req, res, t, u.searchParams.get("src"), json);

  if ((sub === "label" || sub === "undo") && req.method === "POST") {
    const body = await readBody(req);
    const standin = body.source === "model-standin";
    if (standin && (typeof body.reviewer !== "string" || !body.reviewer.trim())) return json(res, 400, { error: "model-standin rows need a reviewer name (e.g. \"opus-standin\")" });
    const who = standin ? String(body.reviewer) : reviewer;
    if (standin && hasHumanRows(who)) return json(res, 409, { error: `labels/${safeReviewer(who)}.jsonl holds human labels — pick another stand-in name` });
    if (!standin && body.reviewer && safeReviewer(body.reviewer) !== safeReviewer(reviewer)) {
      return json(res, 400, { error: "human labels are attributed to the request's reviewer; omit reviewer" });
    }
    const input = sub === "undo" ? { item_id: body.item_id, label: null, scope:body.scope } : {...body};
    const segment = t.conversations?.flatMap(c => c.segments).find(s => s.id === input.item_id);
    if (t.task.kind === "speakers") {
      input.scope ||= segment ? "segment" : "group";
      if ((input.scope === "group") !== t.byId.has(input.item_id) || (input.scope !== "group" && !segment)) return json(res,400,{error:"scope does not match item"});
      if (input.scope === "audit") input.audit_group_label = ownStates(readTaskLabels(entry.dir),reviewer).get(segment.group)?.label ?? null;
    }
    const built = buildRow(input, { task: t.task, itemIds: new Set([...t.byId.keys(), ...(t.conversations || []).flatMap(c => c.segments.map(s => s.id))]), reviewer: who, source: standin ? "model-standin" : body.source === "suggested-accepted" ? "suggested-accepted" : "human" });
    if (built.error) return json(res, 400, { error: built.error });
    const file = reviewerFile(entry.dir, who);
    await appendRows(file, [built.row]);
    const labels = readTaskLabels(entry.dir);
    const s = (labels.reviewers[safeReviewer(who)]?.states || new Map()).get(built.row.scope === "audit" ? `audit:${built.row.item_id}` : built.row.item_id);
    const it = t.byId.get(built.row.item_id);
    return json(res, 200, { ok: true, row: built.row, state: publicState(s), item: standin ? undefined : it ? viewItem(t, it, s && s.label != null) : undefined });
  }

  if (sub === "labels" && req.method === "POST") {
    // Agent batch write. Always model-standin: a human label comes from a human
    // clicking, never from an API call that claims to be one.
    const body = await readBody(req);
    if (typeof body.reviewer !== "string" || !body.reviewer.trim()) return json(res, 400, { error: "reviewer required (e.g. \"opus-standin\")" });
    if (body.source && body.source !== "model-standin") return json(res, 400, { error: "batch writes are model-standin only" });
    if (hasHumanRows(body.reviewer)) return json(res, 409, { error: `labels/${safeReviewer(body.reviewer)}.jsonl holds human labels — pick another stand-in name` });
    if (!Array.isArray(body.labels) || !body.labels.length) return json(res, 400, { error: "labels must be a non-empty list" });
    if (body.labels.length > 5000) return json(res, 413, { error: "at most 5000 rows per batch" });
    const ids = new Set(t.byId.keys());
    const rows = [];
    for (const [i, input] of body.labels.entries()) {
      const built = buildRow(input, { task: t.task, itemIds: ids, reviewer: String(body.reviewer), source: "model-standin" });
      if (built.error) return json(res, 400, { error: `labels[${i}]: ${built.error}` });
      rows.push(built.row);
    }
    await appendRows(reviewerFile(entry.dir, body.reviewer), rows);
    return json(res, 200, { ok: true, appended: rows.length, reviewer: safeReviewer(body.reviewer) });
  }

  throw new HttpError(405, "method not allowed");
}
