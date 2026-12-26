// The linter behind validate.js and `decision-mill validate`: every spec set against
// FORMAT.md and every label task against LABELS.md (including frozen waves).
import fs from "node:fs";
import path from "node:path";
import { validateSpecText, checkLocators, crossFileWarnings } from "./parser.js";
import { specFiles } from "./spec-state.js";
import { loadSpecSetConfig, rootsForSet } from "./specset.js";
import { discoverTasks, loadTask } from "./task.js";
import { readTaskLabels } from "./labelstore.js";
import { validateWaves } from "./waves.js";
import { purposeWarnings } from "./lifecycle.js";
import { letterBalance } from "./letters.js";
import { letterModels, readTaskComments } from "./comments.js";

// specs / labels: directories to check. `only` limits the report to one spec slug
// (its siblings are still read, for the cross-file warnings). Returns the readable
// report as `text` and the same findings as `problems`.
export function runValidate({ specs = [], labels = [], locators = false, strict = false, only = null }) {
  const lines = [];
  const problems = [];
  const checked = { specs: 0, tasks: 0 };
  const say = (s) => lines.push(s);
  const error = (where, message) => problems.push({ level: "error", in: where, message });
  const warn = (where, message) => problems.push({ level: "warning", in: where, message });
  const missingRoots = new Set();
  for (const dir of specs) {
    let isDir = false;
    try { isDir = fs.statSync(dir).isDirectory(); } catch { /* missing */ }
    if (!isDir) { say(`FAIL specs dir not found: ${dir}`); error(dir, "specs dir not found"); continue; }
    const cfg = loadSpecSetConfig(dir);
    const roots = rootsForSet(cfg);
    const opts = { schemes: Object.keys(roots), decisions: cfg.customDecisions ? cfg.decisions : null, setDecisions: cfg.decisions, options: cfg.options };
    if (specs.length > 1 || cfg.present) say(`specs ${dir}${cfg.present ? `  (${path.basename(cfg.file)}: ${cfg.customDecisions ? `decisions ${cfg.decisions.map((d) => d.id).join("/")}` : "default decisions"}${cfg.options.length ? `, options ${cfg.options.map((o) => o.id).join("/")}` : ""}${cfg.instructions ? ", instructions" : ""})` : ""}`);
    if (cfg.errors.length) { say(`FAIL ${path.basename(cfg.file)}`); for (const e of cfg.errors) { say(`  - ${e}`); error(path.basename(cfg.file), e); } }
    for (const w of cfg.warnings) { say(`  warn ${w}`); warn(path.basename(cfg.file), w); }
    const withinDir = (base, target) => {
      const prefix = base.endsWith(path.sep) ? base : base + path.sep;
      return target === base || target.startsWith(prefix);
    };
    if (locators) {
      for (const [k, r] of Object.entries(roots)) {
        const base = path.resolve(r);
        if (!fs.existsSync(base) && !missingRoots.has(base)) {
          missingRoots.add(base);
          const e = `checkout for ${k}: not found at ${base} (set LOCATOR_ROOTS="${k}=/path" or REPO_ROOT)`;
          say(`FAIL --locators: ${e}`); error("--locators", e);
        }
      }
    }
    const existsIn = (scheme, rel) => {
      const root = roots[scheme];
      if (!root || !rel || rel.includes("\0") || rel.startsWith("/") || rel.startsWith("\\") || path.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) return false;
      const base = path.resolve(root);
      if (!fs.existsSync(base)) return false;
      const abs = path.resolve(base, rel);
      if (!withinDir(base, abs) || !fs.existsSync(abs)) return false;
      try {
        return withinDir(fs.realpathSync(base), fs.realpathSync(abs));
      } catch {
        return false;
      }
    };
    const files = specFiles(dir);
    const parsed = files.map((f) => {
      const slug = f.replace(/\.md$/, "");
      return { f, slug, ...validateSpecText(fs.readFileSync(path.join(dir, f), "utf8"), slug, opts) };
    });
    const cross = crossFileWarnings(parsed);
    for (const { f, slug, items, errors, warnings } of parsed) {
      if (only && slug !== only) continue;
      checked.specs++;
      const errs = [...errors];
      if (locators) errs.push(...checkLocators(items, (s, rel) => !roots[s] || !fs.existsSync(path.resolve(roots[s])) || existsIn(s, rel), opts));
      const warns = [...warnings, ...cross.get(slug)];
      if (errs.length) {
        say(`FAIL ${f}`);
        for (const e of errs) { say(`  - ${e}`); error(f, e); }
      } else {
        const decided = items.filter((i) => (i.meta.status || "open") === "decided").length;
        say(`ok   ${f}  (${items.length} items, ${decided} decided)`);
      }
      for (const w of warns) { say(`  warn ${slug}: ${w}`); warn(f, w); }
    }
  }
  // Label tasks: structure only (task.yaml, items.jsonl, label rows that parse).
  for (const t of discoverTasks(labels)) {
    const { task, items, errors, warnings } = loadTask(t.dir, t.id);
    checked.tasks++;
    const wv = validateWaves(t.dir, task, items);
    errors.push(...wv.errors); warnings.push(...wv.warnings);
    const rows = readTaskLabels(t.dir);
    const bad = Object.entries(rows.reviewers).filter(([, r]) => r.bad).map(([n, r]) => `labels/${n}.jsonl: ${r.bad} unparseable row(s) (skipped)`);
    const comments = readTaskComments(t.dir);
    bad.push(...Object.entries(comments.reviewers).filter(([, r]) => r.bad).map(([n, r]) => `comments/${n}.jsonl: ${r.bad} unparseable row(s) (skipped)`));
    // Purpose (decision / enough_when / minutes_per_round) for tasks still in use.
    if (!t.archived && items.length) warnings.push(...purposeWarnings(task));
    // Blind variant letters: every variant should sit under every letter about
    // equally often (lib/letters.js assigns them that way).
    const bal = letterBalance(items, (it) => letterModels(task, it));
    for (const v of t.archived ? [] : bal.imbalanced) {
      warnings.push(`variant '${v.variant}' letter positions are imbalanced over ${bal.items} items (${Object.entries(v.per).map(([l, n]) => `${l} ${n}`).join(", ")}); assign letters with a seeded Latin-square rotation (node letters.js), not a shuffle per item`);
    }
    const status = t.archived ? "archived" : task.status;
    const tag = status !== "active" ? `${status}, ` : "";
    if (errors.length) {
      say(`FAIL task ${t.id}${t.archived ? " (archived)" : ""}`);
      for (const e of errors) { say(`  - ${e}`); error(`task ${t.id}`, e); }
    } else {
      const labeled = Object.values(rows.reviewers).reduce((a, r) => a + [...r.states.values()].filter((s) => s.label != null).length, 0);
      const ncom = Object.values(comments.reviewers).reduce((a, r) => a + [...r.comments.values()].filter((c) => !c.deleted).length, 0);
      say(items.length ? `ok   task ${t.id}  (${tag}${items.length} items, ${labeled} reviewer labels${ncom ? `, ${ncom} comments` : ""})`
        : `ok   task ${t.id}  (${tag}waiting for items${task.pending ? "" : "; add task.yaml pending: to say how they get made"})`);
    }
    for (const w of [...warnings, ...bad]) { say(`  warn task ${t.id}: ${w}`); warn(`task ${t.id}`, w); }
  }
  if (!specs.length && !labels.length) { say("nothing to validate: set SPECS_DIR / LABELS_ROOT or pass --specs / --labels"); error("config", "nothing to validate"); }

  const count = (level) => problems.filter((p) => p.level === level).length;
  const errors = count("error"), warnings = count("warning");
  if (warnings) {
    say(`\n${warnings} warning(s)${strict ? " — failing under --strict." : " — format drift, not blocking (pass --strict to fail)."}`);
  }
  return { ok: !errors && !(strict && warnings), checked, errors, warnings, problems, text: lines.join("\n") };
}
