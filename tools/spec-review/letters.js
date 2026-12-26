#!/usr/bin/env node
// letters.js — assign blind variant letters with a seeded Latin-square rotation, so
// every variant sits under every letter equally often (lib/letters.js).
//
//   node letters.js --variants prod,v2_deep,v4 --items items.jsonl [--seed TASK-ID]
//   node letters.js --variants prod,v2_deep,v4 --ids id1,id2,id3 [--seed S]
//   node letters.js --variants a,b,c --count 6
//
// Prints one JSON line per item: {"item_id", "letters": {"A": "v4", "B": "prod", …}}.
// Put `letters` in the item's `hidden.letters` and render the variants in letter
// order. Never shuffle each card independently: that is how one variant ended up
// as letter A on 3 of 4 cards.

import fs from "node:fs";
import { assignLetters, letterBalance } from "./lib/letters.js";

const argv = process.argv.slice(2);
const flag = (name) => {
  const pref = `${name}=`;
  const i = argv.findIndex((a) => a === name || a.startsWith(pref));
  if (i === -1) return null;
  return argv[i].startsWith(pref) ? argv[i].slice(pref.length) : argv[i + 1] ?? null;
};
const usage = "usage: node letters.js --variants v1,v2,v3 (--items items.jsonl | --ids a,b,c | --count N) [--seed S] [--summary]";
if (argv.includes("--help") || argv.includes("-h")) { console.log(usage); process.exit(0); }
if (!flag("--variants")) { console.error(usage); process.exit(2); }
const variants = flag("--variants").split(",").map((s) => s.trim()).filter(Boolean);
let ids;
if (flag("--items")) {
  let raw;
  try { raw = fs.readFileSync(flag("--items"), "utf8"); }
  catch (e) { console.error(`letters.js: cannot read ${flag("--items")}: ${e.message}`); process.exit(1); }
  ids = [];
  for (const [i, line] of raw.split("\n").entries()) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); }
    catch (e) { console.error(`letters.js: ${flag("--items")} line ${i + 1}: ${e.message}`); process.exit(2); }
    if (!obj || typeof obj !== "object" || Array.isArray(obj) || typeof obj.id !== "string" || !obj.id) {
      console.error(`letters.js: ${flag("--items")} line ${i + 1}: item needs a string id`);
      process.exit(2);
    }
    ids.push(obj.id);
  }
} else if (flag("--ids")) {
  ids = flag("--ids").split(",").map((s) => s.trim()).filter(Boolean);
} else {
  const rawCount = flag("--count");
  const n = rawCount != null && rawCount.trim() !== "" ? Number(rawCount) : NaN;
  if (!Number.isInteger(n) || n <= 0) { console.error("letters.js: give --items, --ids or --count N"); process.exit(2); }
  ids = Array.from({ length: n }, (_, i) => `item-${i + 1}`);
}
let rows;
try { rows = assignLetters(ids, variants, { seed: flag("--seed") || "" }); }
catch (e) { console.error(`letters.js: ${e.message}`); process.exit(2); }
for (const r of rows) console.log(JSON.stringify(r));
if (argv.includes("--summary")) {
  const b = letterBalance(rows, (r) => new Map(Object.entries(r.letters)));
  for (const v of b.variants) console.error(`${v.variant}: ${Object.entries(v.per).map(([l, n]) => `${l} ${n}`).join(", ")}`);
}
