// The decision-mill CLI: argument parsing, help and output. The work is in
// lib/commands.js, imported only once a command really runs, so help and usage
// errors touch no configuration, files or network.
//
// stdout is the result (one compact JSON line, or text with --text); a failure is
// one JSON line on stderr. Exit codes: lib/cli-error.js.
import { CliError, EXIT } from "./lib/cli-error.js";

const ROOT_HELP = `decision-mill: get decisions and labels from a human, from files on disk

usage: decision-mill <command> [args] [--json|--text]

Core
  serve <file> [--port N]            open the review UI for it, in the background
  wait <file|url> [--timeout 1h]     block until the human has answered
  results <file>                     read the human's answers
  stop --port N                      stop the server on that port

Check and label tasks
  validate <file>                    lint specs and label tasks
  labels <subcommand> ...            stats, export, comments, waves, stand-ins

<file> is a spec (.md), a directory of specs or a label task directory. serve and
validate also take a labels root or a hub.yaml.

Output is one line of JSON; --text prints readable lines. Errors are one line of
JSON on stderr. Both flags work anywhere on the line.
Exit codes: 0 ok, 1 failed, 2 usage, 3 not found, 4 refused, 6 unreachable, 8 timeout.

More: decision-mill <command> --help, or help --all --json for the full catalog.
`;

// Flag types: true = switch, "int", "port", a list of allowed values, else free text.
const PAGE = {
  limit: ["int", "rows to print (default 20, within 4 KB)"],
  cursor: ["int", "continue from a next_cursor"],
  all: [true, "every row"],
};
const REVIEWER = { reviewer: ["NAME", "only this person's labels"] };
const ROOTS = { labels: ["ROOT", "where to look up a task id (default: LABELS_ROOT)"] };
const DRY = { "dry-run": [true, "show the result, write nothing"] };
// args: [min, max] positionals. `acts` marks commands that change something: bare,
// they print their help.
const COMMANDS = {
  validate: {
    usage: "validate <file>", args: [1, 1], about: "Lint a spec, spec directory, label task, labels root or hub file.\nExit 1 when it has errors.",
    flags: { strict: [true, "warnings fail too (the gate before deleting a spec)"], locators: [true, "check that cited files exist"], ...PAGE },
    example: "validate specs/todo-lists.md --strict",
  },
  serve: {
    usage: "serve <file> [--port N]", args: [1, 1], acts: true, about: "Start the review UI in the background and print its url and pid.\nRepeating the command returns the server that is already running; it is refused\nif that server records answers as someone else.",
    flags: { port: ["port", "port to listen on (default: PORT, the hub's, or 4599)"], host: ["HOST", "bind address (default 127.0.0.1)"], reviewer: ["NAME", "who the answers are recorded as"] },
    example: "serve specs/todo-lists.md --port 4601",
  },
  wait: {
    usage: "wait <file|url> [--timeout Ns]", args: [1, 1], about: "Block until the human has answered. A file is watched directly; a url is one\nprinted by serve. Exit 8 on timeout.",
    flags: {
      until: ["COND", "specs: all-decided (default), no-open, decided:N, change\ntasks: done (default), wave-ready, round-done, labeled:N,\n       commented, commented:N, change"],
      timeout: ["TIME", "90s, 15m, 3h or seconds (default 1h)"], reviewer: ["NAME", "whose labels count"],
      since: ["ETAG", "with --until change: compare with an earlier etag"], ...ROOTS,
    },
    example: "wait specs/todo-lists.md --until no-open --timeout 3h",
  },
  results: {
    usage: "results <file>", args: [1, 1], about: "Read the human's answers: decided items of a spec, or a task's labels and how\nwell each model agrees with them. Open items are only counted unless --all.",
    flags: { ...PAGE, ...REVIEWER, ...ROOTS }, example: "results specs/todo-lists.md",
  },
  stop: {
    usage: "stop --port N", args: [0, 0], acts: true, about: "Stop the decision-mill server on a port.",
    flags: { port: ["port", "the server's port"], host: ["HOST", "its bind address (default 127.0.0.1)"] }, example: "stop --port 4601",
  },
  "labels tasks": {
    usage: "labels tasks [ROOT...]", args: [0, Infinity], about: "List label tasks.", flags: { ...PAGE, ...ROOTS }, example: "labels tasks ~/.local/share/labels",
  },
  "labels stats": {
    usage: "labels stats <task>", args: [1, 1], about: "Agreement of each model and stand-in with the human. --all adds confusion\ncounts, strata, threshold curves and disagreements. Speaker tasks also write\nbuild/truth.json.",
    flags: { all: [true, "the full Results payload"], fill: [true, "use stand-in labels where the human has none"], ...REVIEWER, ...ROOTS }, example: "labels stats my-task --text",
  },
  "labels export": {
    usage: "labels export <task>", args: [1, 1], about: "Latest label per reviewer and item. --format prints every row raw.",
    flags: { format: [["jsonl", "csv"], "raw rows instead of one JSON object"], final: [true, "one row per item: the human's label, else the stand-in's"], source: [["human", "model-standin", "suggested-accepted"], "only labels from this source"], standin: ["NAME", "stand-in used by --final (default opus-standin)"], ...PAGE, ...REVIEWER, ...ROOTS },
    example: "labels export my-task --source human --format csv",
  },
  "labels comments": {
    usage: "labels comments <task>", args: [1, 1], about: "The human's line comments, with letters mapped to the models behind them.", flags: { ...PAGE, ...REVIEWER, ...ROOTS }, example: "labels comments my-task",
  },
  "labels waves": {
    usage: "labels waves <task>", args: [1, 1], about: "Where the waves stand and what to do next.", flags: { all: [true, "the full status and evaluation"], ...REVIEWER, ...ROOTS }, example: "labels waves my-task",
  },
  "labels infer-prompt": {
    usage: "labels infer-prompt <task> --out FILE", args: [1, 1], about: "Write the stand-in's brief: the human's labels and every unlabeled item.\nWithout --out the brief is printed.",
    flags: { out: ["FILE", "write the brief here"], "max-chars": ["int", "cut each item's text (default 3000)"], offset: ["int", "skip this many items"], limit: ["int", "at most this many items"], standin: ["NAME", "stand-in name (default opus-standin)"], ...REVIEWER, ...ROOTS },
    example: "labels infer-prompt my-task --out brief.md",
  },
  "labels import-standin": {
    usage: "labels import-standin <task> <file>", args: [2, 2], acts: true, about: "Append model stand-in labels from JSONL or a JSON array. All or nothing; never\nwrites the human's file.",
    flags: { model: ["ID", "model that produced the labels"], reviewer: ["NAME", "stand-in name (default: the task's)"], "include-labeled": [true, "also keep rows for items the human labeled"], ...DRY, ...ROOTS },
    example: "labels import-standin my-task standin.jsonl --dry-run",
  },
  "labels next-wave": {
    usage: "labels next-wave <task>", args: [1, 1], acts: true, about: "Select and freeze the next wave of items for the human.",
    flags: { ...DRY, early: [true, "freeze before the current wave is labeled"], extra: [true, "add a wave beyond the planned count"], "allow-missing": [true, "allow items with no stand-in label"], "allow-stale": [true, "allow stand-in labels older than the human's latest"], reviewer: ["NAME", "whose labels count"], ...ROOTS },
    example: "labels next-wave my-task --dry-run",
  },
};
const GROUPS = { labels: "Read and prepare label tasks. <task> is a task directory, or an id under\nLABELS_ROOT or --labels ROOT." };

const firstSentence = (s) => s.replaceAll("\n", " ").split(/\.(?: |$)/)[0];
function groupHelp(g) {
  const rows = Object.values(COMMANDS).filter((c) => c.usage.startsWith(`${g} `));
  const w = Math.max(...rows.map((c) => c.usage.length)) + 2;
  return `usage: decision-mill ${g} <subcommand> [args]\n\n${GROUPS[g]}\n\n${rows.map((c) => `  ${c.usage.padEnd(w)}${firstSentence(c.about)}`).join("\n")}\n\nTo wait for labels: decision-mill wait <task>\nMore: decision-mill ${g} <subcommand> --help\n`;
}
const metavar = ([type]) => (type === true ? "" : Array.isArray(type) ? ` ${type.join("|")}` : type === "int" || type === "port" ? " N" : ` ${type}`);
function leafHelp(name) {
  const c = COMMANDS[name];
  const rows = Object.entries(c.flags).map(([n, f]) => [`--${n}${metavar(f)}`, f[1]]);
  const w = Math.max(...rows.map(([l]) => (l.length > 24 ? 0 : l.length))) + 2;
  const flags = rows.map(([l, d]) => `  ${l.length > 24 ? `${l}\n${" ".repeat(w + 2)}` : l.padEnd(w)}${d.replaceAll("\n", `\n${" ".repeat(w + 2)}`)}`);
  return `usage: decision-mill ${c.usage}\n\n${c.about}\n\n${flags.join("\n")}\n\nexample: decision-mill ${c.example}\n`;
}
const catalog = () => ({
  commands: Object.entries(COMMANDS).map(([name, c]) => ({
    name, usage: `decision-mill ${c.usage}`, about: c.about.replaceAll("\n", " "), example: `decision-mill ${c.example}`,
    flags: Object.entries(c.flags).map(([n, f]) => ({ name: `--${n}`, ...(f[0] === true ? {} : { value: metavar(f).trim() }), about: f[1].replace(/\s*\n\s*/g, "; ") })),
  })),
  global_flags: ["--json", "--text", "--output json|text", "--help"], exit_codes: EXIT,
});

// The command a word list names: "validate", or "labels stats". Unknown words throw.
function lookup(words) {
  const [a, b] = words;
  if (a === undefined) return { rest: [] };
  if (!Object.hasOwn(GROUPS, a)) {
    if (!Object.hasOwn(COMMANDS, a) || a.includes(" ")) throw usage(`unknown ${a.startsWith("-") ? "flag" : "command"} '${brief(a)}'`, "decision-mill help");
    return { name: a, rest: words.slice(1) };
  }
  if (b === undefined || b === "help") return b && words.length > 2 ? lookup([a, ...words.slice(2)]) : { group: a, rest: [] };
  if (!Object.hasOwn(COMMANDS, `${a} ${b}`)) throw usage(`unknown ${b.startsWith("-") ? "flag" : `${a} subcommand`} '${brief(b)}'`, `decision-mill ${a} --help`);
  return { name: `${a} ${b}`, rest: words.slice(2) };
}
const usage = (message, next) => new CliError("usage", message, { next });
const brief = (s) => (s.length > 60 ? `${s.slice(0, 57)}...` : s);
const helpFor = (hit) => (hit.name ? leafHelp(hit.name) : hit.group ? groupHelp(hit.group) : ROOT_HELP);

function parse(name, tokens, literal) {
  const c = COMMANDS[name];
  const next = `decision-mill ${name} --help`;
  const flags = {}, args = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t.startsWith("-") || t === "-") { args.push(t); continue; }
    const eq = t.indexOf("=");
    const flag = eq > 0 ? t.slice(0, eq) : t;
    const n = flag.slice(2);
    if (!flag.startsWith("--") || !Object.hasOwn(c.flags, n)) throw usage(`unknown flag '${brief(flag)}' for ${name}`, next);
    const [type] = c.flags[n];
    if (Object.hasOwn(flags, n)) throw usage(`${flag} given twice`, next);
    if (type === true) {
      if (eq > 0) throw usage(`${flag} takes no value`, next);
      flags[n] = true;
      continue;
    }
    const v = eq > 0 ? t.slice(eq + 1) : tokens[++i];
    if (!v || (eq < 0 && v.startsWith("--"))) throw usage(`${flag} needs a value`, next);
    if (type === "int" || type === "port") {
      const k = Number(v);
      if (!/^\d+$/.test(v) || !Number.isSafeInteger(k) || (type === "port" && (k < 1 || k > 65535))) throw usage(`bad ${flag} '${brief(v)}' (want ${type === "port" ? "1-65535" : "a whole number"})`, next);
      flags[n] = k;
    } else {
      if (Array.isArray(type) && !type.includes(v)) throw usage(`bad ${flag} '${brief(v)}' (want ${type.join(" or ")})`, next);
      flags[n] = v;
    }
  }
  args.push(...literal);
  if (args.includes("")) throw usage(`empty argument for ${name}`, next);
  if (args.length > c.args[1]) throw usage(`unexpected argument '${brief(args[c.args[1]])}' for ${name}`, next);
  if (args.length < c.args[0]) throw usage(`${name} needs ${c.usage.match(/<[^>]+>/g)[args.length]}`, next);
  return { args, flags };
}

// Take the flags that work anywhere off the line, leaving the command's own words.
function splitGlobals(argv) {
  const end = argv.indexOf("--");
  const out = { words: [], literal: end === -1 ? [] : argv.slice(end + 1), help: false, text: false, explicitJson: false, bad: null };
  const tokens = end === -1 ? argv : argv.slice(0, end);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === "--help" || t === "-h") out.help = true;
    else if (t === "--json" || t === "--text") { out.text = t === "--text"; out.explicitJson = t === "--json"; }
    else if (t === "--output" || t.startsWith("--output=")) {
      const v = t === "--output" ? tokens[++i] : t.slice("--output=".length);
      if (v === "--help" || v === "-h") out.help = true;
      if (v !== "json" && v !== "text") out.bad = v ? `bad --output '${brief(v)}' (want json or text)` : "--output needs a value (json or text)";
      out.text = v === "text";
      out.explicitJson = v === "json";
    } else out.words.push(t);
  }
  return out;
}

// One JSON line of at most 300 bytes. A long message is cut; a long `next` falls
// back to plain help, because half a command is not runnable.
export function errorLine(e, name) {
  const help = name ? `decision-mill ${name} --help` : "decision-mill help";
  const out = {
    code: e instanceof CliError ? e.kind : "failed", message: String(e.message || e).replace(/\s+/g, " ").trim(),
    retryable: Boolean(e.retryable), write_sent: Boolean(e.write_sent), next: e.next && Buffer.byteLength(e.next) <= 110 ? e.next : help,
  };
  const chars = [...out.message];
  while (Buffer.byteLength(JSON.stringify(out)) > 299 && chars.length) { chars.pop(); out.message = `${chars.join("")}…`; }
  return `${JSON.stringify(out)}\n`;
}

export async function main(argv) {
  const g = splitGlobals(argv);
  let name;
  try {
    if (g.words[0] === "help") {
      const words = g.words.slice(1).filter((w) => w !== "--all");
      const hit = lookup(words);
      if (hit.rest.length) throw usage(`unexpected argument '${brief(hit.rest[0])}' for help`, "decision-mill help");
      if (g.bad) throw usage(g.bad, "decision-mill help");
      const all = words.length < g.words.length - 1;
      process.stdout.write(all && !words.length && g.explicitJson ? `${JSON.stringify(catalog())}\n` : helpFor(hit));
      return EXIT.ok;
    }
    const hit = lookup(g.words);
    name = hit.name || hit.group;
    const bare = hit.name && COMMANDS[hit.name].acts && !hit.rest.length && !g.literal.length;
    if (g.help || !hit.name || bare) {
      if (!g.help && (g.bad || g.literal.length)) throw usage(g.bad || `unexpected argument '${brief(g.literal[0])}'`);
      process.stdout.write(helpFor(hit));
      return EXIT.ok;
    }
    if (g.bad) throw usage(g.bad, `decision-mill ${name} --help`);
    const { args, flags } = parse(name, hit.rest, g.literal);
    let commands;
    try { commands = await import("./lib/commands.js"); }
    catch (e) {
      if (e.code !== "ERR_MODULE_NOT_FOUND" || !/package '/.test(e.message)) throw e;
      throw new CliError("not_found", "dependencies are not installed; run npm install in the decision-mill checkout", { next: "npm install" });
    }
    const r = await commands.run(name, args, flags, { text: g.text });
    // `raw` is output that is never wrapped in JSON (labels export --format).
    const body = r.raw ?? (g.text ? r.text : JSON.stringify(r.json));
    if (body) process.stdout.write(body.endsWith("\n") ? body : `${body}\n`);
    return r.exit ?? EXIT.ok;
  } catch (e) {
    process.stderr.write(errorLine(e, name));
    return EXIT[e instanceof CliError ? e.kind : "failed"];
  }
}
