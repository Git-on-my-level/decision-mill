// What `labels.js` and `decision-mill labels` run: every label-task command, reading
// the task files directly. Each returns { json, text, note? }: the result as data,
// the same result as readable lines, and lines meant for stderr. Problems throw
// CliError. `o` holds the parsed flags by name without the dashes.
import fs from "node:fs";
import path from "node:path";
import { speakerResults, exportTruth } from "./speakers.js";
import { LABELS_ROOTS } from "./config.js";
import { discoverTasks, loadTask, isTaskDir } from "./task.js";
import { readTaskLabels, safeReviewer, buildRow, appendRows, reviewerFile } from "./labelstore.js";
import { computeResults, positiveLabel, modelVerdict } from "./results.js";
import { readWaves, nextWave, waveStatus, waveReviewer, humanStatesOf, standinStatesOf, evaluateStandin, prepareStandinRows } from "./waves.js";
import { buildBrief, parseStandinFile } from "./brief.js";
import { readTaskComments, liveComments, commentSummary } from "./comments.js";
import { CliError } from "./cli-error.js";

const pct = (x) => (x == null ? "—" : `${(x * 100).toFixed(1)}%`);
const taskErrors = (errors) => new CliError("failed", `task errors:\n  ${errors.join("\n  ")}`);
const tallyOf = (values) => values.reduce((a, k) => { a[k] = (a[k] || 0) + 1; return a; }, {});
const showTally = (t) => Object.entries(t).map(([k, v]) => `${k} ${v}`).join(", ");

export function resolveTask(ref) {
  const asDir = path.resolve(ref);
  if (fs.existsSync(asDir) && isTaskDir(asDir)) return { id: path.basename(asDir), dir: asDir };
  const hit = discoverTasks(LABELS_ROOTS).find((t) => t.id === ref);
  if (!hit) throw new CliError("not_found", `no task '${ref}' (not a task directory, and not under ${LABELS_ROOTS.join(", ") || "any LABELS_ROOT"})`);
  return hit;
}

function load(ref, needWaves = false) {
  const t = resolveTask(ref);
  const { task, items, errors } = loadTask(t.dir, t.id);
  if (errors.length) throw taskErrors(errors);
  if (needWaves && !task.waves) throw new CliError("usage", `${t.id} has no \`waves:\` in task.yaml (it uses rounds)`);
  return { t, task, items, labels: readTaskLabels(t.dir) };
}

const NEXT = {
  unfrozen: "wave 1 freezes when the task is first opened (or: labels.js next-wave <task>)",
  labeling: "the human is labeling; nothing to do until the wave is done",
  inferring: "agent: infer-prompt → label every item → import-standin → next-wave",
  done: "every wave is labeled; read Results → Final labels",
};
function printWaves(w, say) {
  const s = w.status, e = w.evaluation, f = w.final;
  say(`\nwaves: ${s.frozen}/${s.count} frozen · state ${s.state}${s.current ? ` (wave ${s.current})` : ""} · human ${s.reviewer || "—"} · stand-in ${s.standin}`);
  for (const x of s.waves) say(`  wave ${x.n} (${x.strategy}): ${x.labeled}/${x.size} labeled`);
  say(`  unlabeled outside waves: ${s.candidates} · stand-in labels: ${s.covered} (${s.fresh} newer than the latest human label)`);
  say(`  next: ${NEXT[s.state]}${s.nextStrategy && s.state !== "labeling" ? ` (next wave: ${s.nextStrategy})` : ""}`);
  const line = (r) => r.compared ? `${pct(r.rate)} (${r.agree}/${r.compared}, 95% ${pct(r.ci[0])}–${pct(r.ci[1])})` : "—";
  say(`\nstand-in accuracy, predictions recorded before the human labeled:`);
  say(`  hold-out (random waves): ${line(e.holdout)} · bar ${pct(e.accept)} → ${e.verdict}`);
  say(`  targeted waves (hard items, pessimistic): ${line(e.targeted)}`);
  say(`  by confidence: ≥0.8 ${line(e.calibration.high)} · 0.6–0.8 ${line(e.calibration.mid)} · <0.6 ${line(e.calibration.low)}`);
  say(`\nfinal labels: ${f.human} human + ${f.standin} stand-in${f.uncovered ? ` + ${f.uncovered} unlabeled` : ""} of ${f.items}`);
  for (const m of f.models) say(`  ${m.id}: human-only ${m.humanOnly ? line(m.humanOnly) : "—"} · combined ${m.combined ? line(m.combined) : "—"}`);
}

export function listTasks(roots) {
  const lines = [];
  const say = (s) => lines.push(s);
  const tasks = [];
  for (const t of discoverTasks(roots.length ? roots.map((p) => path.resolve(p)) : LABELS_ROOTS)) {
    const { task, items, errors } = loadTask(t.dir, t.id);
    const labels = readTaskLabels(t.dir);
    const labeled = Object.fromEntries(Object.entries(labels.reviewers).map(([n, r]) => [n, [...r.states.values()].filter((s) => s.label != null).length]));
    const reviewers = Object.entries(labeled).map(([n, k]) => `${n}:${k}`).join(" ");
    tasks.push({ id: t.id, title: task.title, items: items.length, errors: errors.length, archived: t.archived, labeled, dir: t.dir });
    say(`${t.id}\t${items.length} items\t${errors.length ? `${errors.length} ERRORS\t` : ""}${task.title}${reviewers ? `\t[${reviewers}]` : ""}\t${t.dir}`);
  }
  return { json: tasks, text: lines.join("\n") };
}

export function stats(ref, o) {
  const lines = [];
  const say = (s) => lines.push(s);
  const t = resolveTask(ref);
  const loaded = loadTask(t.dir, t.id);
  const { task, items, errors, warnings } = loaded;
  if (errors.length) throw taskErrors(errors);
  const labels = readTaskLabels(t.dir);
  const reviewer = o.reviewer ? safeReviewer(o.reviewer) : null;
  if (task.kind === "speakers") {
    const result = speakerResults({ ...loaded, dir: t.dir }, labels, reviewer);
    if (o.exportTruth) exportTruth(t.dir, result);
    for (const c of result.conversations) {
      say(`${c.id}: speech labeled ${pct(c.progress.rate)}`);
      for (const m of [...c.systems,{id:"single speaker",...c.baseline}]) say(`  ${m.id}: 1:1 ${pct(m.one_to_one)} · many:1 ${pct(m.many_to_one)} · words ${m.words} · speakers ${m.speakers_found}/${m.speakers_true}`);
      say(`  purity ${pct(c.purity.rate)} (n=${c.purity.compared}, 95% ${c.purity.ci.map(pct).join("–")})`);
    }
    return { json: result, text: lines.join("\n") };
  }
  const waves = task.waves ? readWaves(t.dir).waves : null;
  const res = computeResults({ task, items, labels, reviewer, fill: Boolean(o.fill), waves });
  const c = res.counts;
  say(`${task.title}  [${t.id}]`);
  say(`truth: ${reviewer ? `human labels by ${reviewer}` : "latest human label from any reviewer"}${res.fill ? " + stand-in fill" : ""}`);
  say(`labeled ${c.humanLabeled}/${c.items} (unsure ${c.humanAbstained}${c.filled ? `, filled ${c.filled}` : ""}) · rounds ${c.rounds.done}/${c.rounds.total} done`);
  say(`your labels: ${Object.entries(c.labelDist).map(([k, v]) => `${k} ${v}`).join(", ") || "—"}`);
  say(`\n${res.usefulness.headline}`);
  for (const l of res.usefulness.lines) say(`  · ${l}`);
  for (const m of res.models) {
    say(`\n${m.kind === "standin" ? "stand-in" : "model"} ${m.id}: ${pct(m.rate)} agree (n=${m.compared}, 95% ${pct(m.ci[0])}–${pct(m.ci[1])})${m.missing ? `, ${m.missing} without an answer` : ""}`);
    for (const [h, row] of Object.entries(m.confusion)) say(`    you ${h}: ${Object.entries(row).map(([v, n]) => `${v} ${n}`).join(", ")}`);
    const strata = Object.entries(m.perStratum);
    if (strata.length > 1) for (const [s, p] of strata) say(`    stratum ${s}: ${pct(p.agree / p.compared)} (n=${p.compared})`);
    if (m.curve) {
      const cv = m.curve;
      say(`    threshold curve (positive = ${cv.positive_label}, n=${cv.n}):`);
      for (const b of cv.bins) if (b.n) say(`      score ${b.lo.toFixed(2)}–${b.hi.toFixed(2)}: you said ${cv.positive_label} ${b.positive}/${b.n}`);
      for (const s of cv.sweep.filter((x) => x.current || (cv.safest && x.threshold === cv.safest.threshold))) {
        say(`      ${s.current ? "current" : "safest "} ${s.threshold}: flags ${s.flagged}, right ${s.tp}, wrong ${s.fp}, missed ${s.fn}, agreement ${pct(s.rate)}`);
      }
    }
  }
  if (res.waves) printWaves(res.waves, say);
  if (warnings.length) say(`\n${warnings.length} task warning(s): node validate.js shows them`);
  return { json: res, text: lines.join("\n") };
}

export function waves(ref, o) {
  const lines = [];
  const say = (s) => lines.push(s);
  const { t, task, items, labels } = load(ref, true);
  const { waves, errors } = readWaves(t.dir);
  const res = computeResults({ task, items, labels, reviewer: o.reviewer ? safeReviewer(o.reviewer) : null, waves });
  say(`${task.title}  [${t.id}]`);
  printWaves(res.waves, say);
  return { json: { ...res.waves, ...(errors.length ? { problems: errors } : {}) }, text: lines.join("\n"),
    note: errors.length ? `wave file problems:\n  ${errors.join("\n  ")}` : undefined };
}

export function freezeWave(ref, o) {
  const lines = [];
  const say = (s) => lines.push(s);
  const { t, task, items, labels } = load(ref, true);
  const pos = new Map(task.models.map((m) => [m.id, positiveLabel(m, items)]));
  const r = nextWave({ dir: t.dir, task, items, labels, reviewer: o.reviewer, opts: {
    dryRun: o["dry-run"], early: o.early, extra: o.extra, allowMissing: o["allow-missing"], allowStale: o["allow-stale"],
    modelVerdicts: (it) => task.models.map((m) => modelVerdict(m, it, pos.get(m.id))) } });
  if (r.error) throw new CliError("failed", `next-wave: ${r.error}`);
  const w = r.wave;
  const byId = new Map(items.map((it) => [it.id, it]));
  const why = tallyOf(w.items.map((x) => x.reason));
  const strata = tallyOf(w.items.map((x) => byId.get(x.id)?.stratum ?? "(none)"));
  say(`${r.file ? "froze" : "would freeze (dry run)"} wave ${w.wave} of ${w.of} · ${w.strategy} · ${w.items.length} items${r.file ? ` → ${r.file}` : ""}`);
  say(`  why:    ${showTally(why)}`);
  say(`  strata: ${showTally(strata)}`);
  const preds = w.items.filter((x) => x.prediction);
  if (preds.length) say(`  stand-in predictions recorded before the human labels them: ${preds.length} (${showTally(tallyOf(w.items.map((x) => (x.prediction ? x.prediction.label : "none"))))})`);
  return { json: { frozen: Boolean(r.file), wave: w.wave, of: w.of, strategy: w.strategy, items: w.items.length, predictions: preds.length, why, strata, file: r.file }, text: lines.join("\n") };
}

export function inferPrompt(ref, o) {
  const intOpt = (raw, def, min, flag) => {
    if (raw == null || raw === "") return def;
    const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
    if (!Number.isInteger(n) || n < min) throw new CliError("usage", `infer-prompt: bad --${flag} '${raw}' (want integer >= ${min})`);
    return n;
  };
  const maxChars = intOpt(o["max-chars"], 3000, 1, "max-chars");
  const offset = intOpt(o.offset, 0, 0, "offset");
  const limit = intOpt(o.limit, Infinity, 1, "limit");
  const { t, task, items, labels } = load(ref);
  const cfg = task.waves;
  const who = waveReviewer(cfg, labels, o.reviewer);
  if (!who) throw new CliError("failed", "infer-prompt: no human labels yet — label first (wave 1)");
  const human = humanStatesOf(labels, who);
  const standinName = cfg ? cfg.standin : safeReviewer(o.standin || "opus-standin");
  const waves = cfg ? readWaves(t.dir).waves : [];
  const ev = cfg ? evaluateStandin({ task, waves, human }) : { misses: [] };
  const st = cfg ? waveStatus({ task, items, waves, labels, reviewer: who }) : null;
  const info = st ? `Waves: ${st.frozen} of ${st.count} frozen; ${st.labeled} labeled by the human. Your labels fill the rest and choose the next wave.` : null;
  const text = buildBrief({ task, items, human, standinName, misses: ev.misses, waveInfo: info, reviewer: who, maxChars, offset, limit });
  const size = { chars: text.length, tokens: Math.round(text.length / 4) };
  if (!o.out) return { json: { ...size, brief: text }, text };
  fs.writeFileSync(o.out, text);
  return { json: { file: path.resolve(o.out), ...size }, text: "", note: `wrote ${o.out} (${size.chars} chars, ~${size.tokens} tokens)` };
}

export async function importStandin(ref, file, o) {
  const lines = [];
  const say = (s) => lines.push(s);
  const { t, task, items, labels } = load(ref);
  if (!file) throw new CliError("not_found", "import-standin: give the stand-in file (JSONL or a JSON array)");
  let st;
  try { st = fs.statSync(file); } catch { throw new CliError("not_found", `import-standin: no such file '${file}' (JSONL or a JSON array)`); }
  if (!st.isFile()) throw new CliError("usage", `import-standin: '${file}' is not a regular file`);
  const parsed = parseStandinFile(fs.readFileSync(file, "utf8"));
  if (parsed.errors.length) throw new CliError("failed", `import-standin: ${file} does not parse:\n  ${parsed.errors.slice(0, 10).join("\n  ")}`);
  const cfg = task.waves;
  const reviewer = o.reviewer || (cfg ? cfg.standin : "opus-standin");
  const human = humanStatesOf(labels, waveReviewer(cfg, labels, null));
  const r = prepareStandinRows({ task, items, labels, rows: parsed.rows, reviewer, model: o.model, includeLabeled: o["include-labeled"], human, buildRow });
  if (r.error) throw new CliError("failed", `import-standin: ${r.error} (nothing written)`);
  if (!o["dry-run"] && r.rows.length) {
    try { await appendRows(reviewerFile(t.dir, r.reviewer), r.rows); }
    catch (e) { throw new CliError("failed", `import-standin: append failed: ${e.message}`, { write_sent: true }); }
  }
  const dist = tallyOf(r.rows.map((x) => x.label));
  say(`${o["dry-run"] ? "would append" : "appended"} ${r.rows.length} model-standin row(s) to labels/${r.reviewer}.jsonl (${showTally(dist) || "none"})`);
  if (r.skipped) say(`  skipped ${r.skipped} row(s) for items the human already labeled`);
  if (r.dupes) say(`  ${r.dupes} item(s) appeared twice; the later row wins`);
  if (r.missing.length) say(`  ${r.missing.length} unlabeled item(s) still have no row in this file${r.missing.length <= 5 ? `: ${r.missing.join(", ")}` : ""}`);
  if (cfg) say("  next: node labels.js next-wave " + t.id + " --dry-run, then without --dry-run");
  return { json: { ...(o["dry-run"] ? { would_append: r.rows.length } : { appended: r.rows.length }), reviewer: r.reviewer, labels: dist, skipped: r.skipped, duplicates: r.dupes, missing: r.missing.length }, text: lines.join("\n") };
}

export function comments(ref, o) {
  const lines = [];
  const say = (s) => lines.push(s);
  const t = resolveTask(ref);
  const { task, items, errors } = loadTask(t.dir, t.id);
  if (errors.length) throw taskErrors(errors);
  const wantR = o.reviewer ? safeReviewer(o.reviewer) : null;
  const all = liveComments(readTaskComments(t.dir)).filter((c) => !wantR || safeReviewer(c.reviewer) === wantR || c.file_reviewer === wantR);
  // The CLI is for whoever built the task: letters are always mapped to models.
  const sum = commentSummary({ task, items, comments: all });
  say(`${task.title}  [${t.id}]`);
  say(`${sum.total} comment(s) on ${sum.items} item(s)${sum.tags.length ? ` · tags: ${sum.tags.map((x) => `${x} ${sum.tagTotals[x]}`).join(", ")}` : ""}`);
  const short = (s, n) => { const x = String(s || "").replace(/\s+/g, " ").trim(); return x.length > n ? `${x.slice(0, n - 1)}…` : x; };
  for (const g of sum.groups) {
    const tagLine = [...Object.entries(g.tags).map(([k, v]) => `${k} ${v}`), g.untagged ? `untagged ${g.untagged}` : null].filter(Boolean).join(", ");
    say(`\n${g.kind === "model" ? "model" : g.kind === "letter" ? "variant" : g.kind === "blind" ? "" : "block"} ${g.key}: ${g.total} comment(s) on ${g.items} item(s)${tagLine ? ` — ${tagLine}` : ""}`);
    for (const c of g.comments) say(`  · ${short(c.title || c.item_id, 40)}${c.letter ? ` [${c.letter}]` : ` [${c.anchor}]`} "${short(c.quote, 70)}" — ${c.text || "(no text)"}${c.tags.length ? ` (${c.tags.join(", ")})` : ""}`);
  }
  return { json: sum, text: lines.join("\n") };
}

export function exportRows(ref, o) {
  const lines = [];
  const say = (s) => lines.push(s);
  const t = resolveTask(ref);
  const labels = readTaskLabels(t.dir);
  const wantR = o.reviewer ? safeReviewer(o.reviewer) : null;
  const wantS = o.source;
  const format = o.format || "jsonl";
  if (format !== "jsonl" && format !== "csv") throw new CliError("usage", `bad --format '${format}' (want jsonl or csv)`);
  const rows = [];
  if (o.final) {
    // One row per item: the human label (authoritative), else the stand-in's.
    const { task, items } = loadTask(t.dir, t.id);
    const who = waveReviewer(task.waves, labels, wantR);
    const human = humanStatesOf(labels, who);
    const standinName = task.waves ? task.waves.standin : safeReviewer(o.standin || "opus-standin");
    const standin = standinStatesOf(labels, standinName);
    for (const it of items) {
      const s = human.get(it.id) || standin.get(it.id);
      if (!s) { rows.push({ item_id: it.id, reviewer: null, source: null, label: null, fields: {}, note: null, at: null }); continue; }
      rows.push({ item_id: it.id, reviewer: human.has(it.id) ? who : standinName, source: s.source || "human", label: s.label, fields: s.fields || {}, note: s.note || null, at: s.at || null,
        ...(s.confidence != null ? { confidence: s.confidence } : {}) });
    }
  }
  for (const [name, r] of o.final ? [] : Object.entries(labels.reviewers)) {
    if (wantR && name !== wantR) continue;
    for (const s of r.states.values()) {
      if (s.label == null) continue;
      if (wantS && (s.source || "human") !== wantS) continue;
      rows.push({ item_id: s.item_id, ...(s.scope ? {scope:s.scope} : {}), reviewer: name, source: s.source || "human", label: s.label, fields: s.fields || {}, note: s.note || null, at: s.at || null,
        ...(s.confidence != null ? { confidence: s.confidence } : {}) });
    }
  }
  if (format === "csv") {
    const fieldIds = [...new Set(rows.flatMap((r) => Object.keys(r.fields)))].sort();
    const q = (v) => (v == null ? "" : /[",\r\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    say(["item_id", "reviewer", "source", "label", ...fieldIds.map((f) => `field_${f}`), "note", "at"].join(","));
    for (const r of rows) say([r.item_id, r.reviewer, r.source, r.label, ...fieldIds.map((f) => r.fields[f]), r.note, r.at].map(q).join(","));
  } else {
    for (const r of rows) say(JSON.stringify(r));
  }
  return { json: rows, text: lines.join("\n") };
}

