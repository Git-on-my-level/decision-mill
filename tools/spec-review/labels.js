#!/usr/bin/env node
// labels.js — read label tasks straight from the files, no server needed.
// Kept for existing callers, with its original output and exit codes; new callers
// use `decision-mill labels` (JSON by default) and `decision-mill wait`.
//
//   node labels.js tasks [ROOT...]                     list tasks (default: LABELS_ROOT)
//   node labels.js stats  <task> [--reviewer R] [--fill] [--json]
//   node labels.js export <task> [--reviewer R] [--source human|model-standin] [--final] [--format jsonl|csv]
//
// Waves mode (task.yaml `waves:`, see LABELS.md#waves) — the between-wave agent loop:
//   node labels.js waves <task> [--json]               where the waves stand, and what to do next
//   node labels.js infer-prompt <task> [--out F] [--max-chars N] [--offset N --limit N]
//                                                      brief: the human's labels + every unlabeled item
//   node labels.js import-standin <task> <file> [--reviewer NAME] [--model ID] [--include-labeled] [--dry-run]
//                                                      append model-standin rows (JSONL or JSON array)
//   node labels.js next-wave <task> [--dry-run] [--early] [--extra] [--allow-missing] [--allow-stale]
//                                                      select and freeze the next wave (waves/wave-N.json)
//
// Line comments (what the human said about a span of a card):
//   node labels.js comments <task> [--reviewer R] [--json]
//                                                      grouped by hidden model (letters mapped via
//                                                      hidden.letters / models[].verdict_path) and tag
//
// Waiting for the human (a background waiter; exits 0 satisfied, 2 timeout, 1 error):
//   node labels.js wait <task> --until wave-ready|round-done|labeled:N|done|change
//                   [--url http://127.0.0.1:PORT] [--timeout 3h] [--reviewer R] [--json]
//     wave-ready  the human finished every frozen wave (state inferring or done)
//     round-done  the round/wave that was current when the wait began is labeled
//     labeled:N   (or 'labeled>=N') the human has labeled at least N items
//     done        every round/wave is labeled
//     change      any new label row, comment or frozen wave
//     commented   any new comment row since the wait began (commented:N = at least N comments)
//   With --url it long-polls the server's GET /api/task/<id>/wait; without, it
//   watches the task files directly.
//
// <task> is a task directory, or a task id under LABELS_ROOT / --labels.
// `stats` prints the same agreement numbers as the Results view (lib/results.js).
// `export` prints each reviewer's latest label per item (append-only files folded,
// latest row wins), one row per reviewer×item; `--final` prints one row per item:
// the human label where there is one, else the task's stand-in label.
// Human labels are never written here. import-standin appends only to the
// stand-in's own file (never a file holding human rows); a running server reads it
// on the next request.

import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const cmd = argv[0];
const usage = `usage: node labels.js tasks [ROOT...] | stats <task> [--reviewer R] [--fill] [--json] | export <task> [--reviewer R] [--source S] [--final] [--format jsonl|csv]
       waves <task> | infer-prompt <task> [--out F] | import-standin <task> <file> | next-wave <task> [--dry-run]
       comments <task> [--reviewer R] [--json]
       wait <task> --until wave-ready|round-done|labeled:N|done|change|commented [--url URL] [--timeout 3h]  (see the header of labels.js)`;
// Help comes before the imports, so it works whatever the configuration says.
if (!cmd || cmd === "help" || argv.includes("--help") || argv.includes("-h")) {
  console.log(usage);
  process.exit(0);
}

const run = await import("./lib/labels-run.js");
const { CliError } = await import("./lib/cli-error.js");

// Loose flag parsing, as this script always did: unknown flags are ignored.
const VALUES = ["reviewer", "source", "format", "labels", "out", "max-chars", "offset", "limit", "model", "until", "url", "timeout", "standin"];
const BOOLS = ["json", "fill", "final", "dry-run", "early", "extra", "allow-missing", "allow-stale", "include-labeled"];
const o = {};
const hasFlag = new Set();
for (const n of VALUES) {
  const pref = `--${n}=`;
  const i = argv.findIndex((a) => a === `--${n}` || a.startsWith(pref));
  if (i === -1) { o[n] = null; continue; }
  hasFlag.add(n);
  o[n] = argv[i].startsWith(pref) ? argv[i].slice(pref.length) : argv[i + 1] ?? "";
}
for (const n of BOOLS) o[n] = argv.includes(`--${n}`);
const positional = argv.slice(1).filter((a, i, arr) => !a.startsWith("--") && !(i > 0 && arr[i - 1].startsWith("--") && !arr[i - 1].includes("=") && VALUES.includes(arr[i - 1].slice(2))));
const [ref, file] = positional;
const die = (code, message) => { console.error(message); process.exit(code); };

const COMMANDS = {
  tasks: () => run.listTasks(positional),
  stats: () => run.stats(ref, { ...o, exportTruth: true }),
  waves: () => run.waves(ref, o),
  "next-wave": () => run.freezeWave(ref, o),
  "infer-prompt": () => run.inferPrompt(ref, o),
  "import-standin": () => run.importStandin(ref, file, o),
  comments: () => run.comments(ref, o),
  export: () => run.exportRows(ref, o),
};
if (cmd === "wait") await wait();
if (!Object.hasOwn(COMMANDS, cmd) || (cmd !== "tasks" && !ref)) die(2, usage);
try {
  const r = await COMMANDS[cmd]();
  if (r.note) console.error(r.note);
  if (o.json && ["stats", "waves", "comments"].includes(cmd)) console.log(JSON.stringify(r.json, null, 2));
  else if (r.text) console.log(r.text);
} catch (e) {
  if (!(e instanceof CliError)) throw e;
  die(e.kind === "failed" ? 1 : 2, e.message);
}

async function wait() {
  const { parseDuration, parseUntil, waitLoop, watchLoop } = await import("./lib/wait.js");
  const { labelWaitState, labelCondition } = await import("./lib/label-api.js");
  const until = o.until;
  if (!until) die(1, "wait: --until is required (wave-ready | round-done | labeled:N | done | change | commented | commented:N)");
  const cond = parseUntil(until, "label");
  if (cond.error) die(1, `wait: ${cond.error}`);
  const totalS = parseDuration(hasFlag.has("timeout") ? o.timeout : "1h");
  if (totalS == null) die(1, `wait: bad --timeout '${o.timeout}' (want 3h, 90m, 45s or seconds)`);
  if (!ref) die(1, usage);
  const line = (b) => b ? `${b.labeled}/${b.items} labeled by ${b.reviewer || "—"}${b.waves ? ` · waves ${b.waves.frozen}/${b.waves.count} frozen, state ${b.waves.state}` : b.current != null ? ` · ${b.unit} ${b.current} of ${b.rounds.length} current` : " · all rounds done"}` : "";
  let r;
  if (o.url) {
    const base = o.url.replace(/\/+$/, "");
    const id = fs.existsSync(path.join(ref, "task.yaml")) ? path.basename(path.resolve(ref)) : ref;
    r = await waitLoop({ totalS, buildUrl: ({ since, timeout, extra }) => {
      const q = new URLSearchParams({ until, timeout: String(timeout) });
      if (since) q.set("since", since);
      if (extra && extra.round != null) q.set("round", String(extra.round));
      if (o.reviewer) q.set("reviewer", o.reviewer);
      return `${base}/api/task/${encodeURIComponent(id)}/wait?${q}`;
    } });
  } else {
    // No server: watch the files. Same state and conditions as the endpoint.
    let t;
    try { t = run.resolveTask(ref); } catch (e) { die(2, e.message); }
    const base = { since: null, round: null };
    r = await watchLoop({ totalS, check: () => {
      const st = labelWaitState(t, o.reviewer);
      return { ...labelCondition(st, cond, base), body: { until, ...st } };
    } });
  }
  if (o.json && r.body) console.log(JSON.stringify(r.body, null, 2));
  else if (r.code === 0) console.log(`satisfied: ${until} — ${line(r.body)}`);
  else if (r.code === 2) console.log(`timeout: ${until} not reached after ${o.timeout || "1h"} — ${line(r.body)}`);
  if (r.code === 1) console.error(`wait: ${r.message}`);
  process.exit(r.code);
}
