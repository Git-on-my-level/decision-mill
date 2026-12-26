#!/usr/bin/env node
// Convert label items that show two overlapping captures as one transcript (the
// DIVIDER rows + "A · " / "B · " speaker-name convention) into `pair` items
// (LABELS.md, "Pair items"). Every other key is preserved; items that do not
// follow the convention pass through unchanged.
//
//   node scripts/transcript-to-pair.js items.jsonl > items.pair.jsonl
//   node scripts/transcript-to-pair.js items.jsonl --out items.pair.jsonl
//   cat items.jsonl | node scripts/transcript-to-pair.js -
//
// It never rewrites its input: write to a new file, check it in the UI, then
// swap the files yourself. Labels reference item ids, which are kept, so
// existing labels stay attached.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import url from "node:url";
import { transcriptToPair } from "../lib/pair.js";

export function convertJsonl(text) {
  let converted = 0, kept = 0;
  const lines = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    let item;
    try { item = JSON.parse(line); } catch { lines.push(line); kept++; continue; }
    const pair = transcriptToPair(item);
    if (pair) { lines.push(JSON.stringify(pair)); converted++; } else { lines.push(line); kept++; }
  }
  return { text: lines.length ? `${lines.join("\n")}\n` : "", converted, kept };
}

function samePath(a, b) {
  const ra = path.resolve(a), rb = path.resolve(b);
  if (ra === rb) return true;
  try { return fs.realpathSync(ra) === fs.realpathSync(rb); } catch { return false; }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(url.fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  const usage = "usage: node scripts/transcript-to-pair.js <items.jsonl | -> [--out FILE]";
  if (args.includes("--help") || args.includes("-h")) { console.log(usage); process.exit(0); }
  const oi = args.findIndex((a) => a === "--out" || a.startsWith("--out="));
  const out = oi === -1 ? null : args[oi].startsWith("--out=") ? args[oi].slice("--out=".length) : args[oi + 1] ?? "";
  const input = args.find((a, i) => !a.startsWith("--") && (oi === -1 || args[oi].startsWith("--out=") || i !== oi + 1));
  if (!input || (oi !== -1 && (!out || out.startsWith("--")))) {
    console.error(usage);
    process.exit(input ? 2 : 1);
  }
  if (out && input !== "-" && samePath(out, input)) {
    console.error("refusing to overwrite the input; write to a new file and swap it yourself");
    process.exit(2);
  }
  let text;
  try { text = fs.readFileSync(input === "-" ? 0 : input, "utf8"); }
  catch (e) { console.error(`transcript-to-pair: cannot read ${input}: ${e.message}`); process.exit(1); }
  const res = convertJsonl(text);
  if (out) {
    const tmp = `${out}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try { fs.writeFileSync(tmp, res.text); fs.renameSync(tmp, out); }
    catch (e) { try { fs.unlinkSync(tmp); } catch { /* already gone */ } console.error(`transcript-to-pair: cannot write ${out}: ${e.message}`); process.exit(1); }
  } else process.stdout.write(res.text);
  console.error(`transcript-to-pair: ${res.converted} converted, ${res.kept} unchanged`);
}
