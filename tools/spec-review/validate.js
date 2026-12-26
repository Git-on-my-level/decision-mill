#!/usr/bin/env node
// CLI: validate all spec files against FORMAT.md v1, and every label task against
// LABELS.md v1 (including frozen waves). Exit 1 on any error.
// Warnings (vocabulary/consistency drift) are printed but do not fail the run.
// With --locators, also checks every locator — structured evidence and inline
// prose — against its root's checkout (LOCATOR_ROOTS / REPO_ROOT, plus a spec
// set's decision-mill.yaml locator_roots); those count as errors.
// Kept for existing callers; `decision-mill validate <file>` is the same linter.
import { SPECS_DIRS, LABELS_ROOTS } from "./lib/config.js";
import { runValidate } from "./lib/validate-run.js";

const KNOWN = new Set(["--locators", "--strict", "--help", "-h", "--specs", "--labels", "--hub"]);
const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(`usage: node validate.js [--strict] [--locators] [--specs DIR[,DIR]] [--labels ROOT[,ROOT]] [--hub FILE]

  Lints every spec set (FORMAT.md) and label task (LABELS.md) that is configured
  (SPECS_DIR / LABELS_ROOT, a hub file, or the flags), including tasks under a
  root's _archive/. Exit 1 on any error.
  --strict     warnings fail the run too (the gate before deleting a spec)
  --locators   check every evidence and inline prose locator against its checkout`);
  process.exit(0);
}
for (let i = 0; i < args.length; i++) {
  const a = args[i].split("=")[0];
  if (a === "--specs" || a === "--labels" || a === "--hub") {
    if (!args[i].includes("=")) {
      if (args[++i] == null) { console.error(`validate.js: ${a} needs a value (see --help)`); process.exit(2); }
    }
    continue;
  }
  if (!KNOWN.has(a)) { console.error(`validate.js: unknown argument '${args[i]}' (see --help)`); process.exit(2); }
}

// --strict: treat vocabulary/consistency warnings as failures (CI / pre-review gate,
// and the gate before any spec file is deleted).
const r = runValidate({ specs: SPECS_DIRS, labels: LABELS_ROOTS, locators: args.includes("--locators"), strict: args.includes("--strict") });
if (r.text) console.log(r.text);
process.exit(r.ok ? 0 : 1);
