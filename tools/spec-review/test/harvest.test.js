import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { TOOL } from "./helpers.js";
import { harvest, sessionFiles } from "../harvest.js";

test("harvest copies matching tool results verbatim, including spilled files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harvest-"));
  const spill = path.join(dir, "s1", "tool-results", "big.txt");
  fs.mkdirSync(path.dirname(spill), { recursive: true });
  fs.writeFileSync(spill, JSON.stringify({ conversations: [{ id: "c2" }] }));
  const lines = [
    { message: { content: [{ type: "tool_use", id: "t1", name: "mcp__notes__get_by_ids", input: { ids: ["c1"] } }] } },
    { message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: '{"conversations":[{"id":"c1"}]}' }] }] } },
    { message: { content: [{ type: "tool_use", id: "t2", name: "mcp__notes__get_by_ids", input: { ids: ["c2"] } }] } },
    { message: { content: [{ type: "tool_result", tool_use_id: "t2", content: `Output too large. Full output saved to: ${spill}` }] } },
    { message: { content: [{ type: "tool_use", id: "t3", name: "Read", input: {} }] } },
    { message: { content: [{ type: "tool_result", tool_use_id: "t3", content: "unrelated" }] } },
    { message: { content: [{ type: "tool_use", id: "t4", name: "mcp__notes__get_by_ids", input: {} }] } },
  ];
  fs.writeFileSync(path.join(dir, "s1.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\nnot json\n");
  const files = sessionFiles([dir]);
  assert.deepEqual(files.map((f) => path.basename(f)), ["s1.jsonl"]);
  const rows = harvest(files, /get_by_ids$/);
  assert.equal(rows.length, 2, "only matching calls with a result");
  assert.deepEqual(rows[0].result, { conversations: [{ id: "c1" }] });
  assert.deepEqual(rows[1].result, { conversations: [{ id: "c2" }] }, "spilled result is read from disk");
  assert.deepEqual(rows[1].input, { ids: ["c2"] });
});

test("harvest handles /g regexes without skipping calls, and CLI validates --tool regex via relative path", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harvest-g-"));
  try {
    const lines = [
      { message: { content: [{ type: "tool_use", id: "t1", name: "mcp__fetch", input: { n: 1 } }] } },
      { message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "one" }] } },
      { message: { content: [{ type: "tool_use", id: "t2", name: "mcp__fetch", input: { n: 2 } }] } },
      { message: { content: [{ type: "tool_result", tool_use_id: "t2", content: "two" }] } },
    ];
    const file = path.join(dir, "s.jsonl");
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    assert.equal(harvest([file], /mcp__fetch/g).length, 2);
    const ok = spawnSync(process.execPath, ["harvest.js", "--tool", "mcp__fetch", file], { cwd: TOOL, encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout.trim().split("\n").length, 2);
    const bad = spawnSync(process.execPath, ["harvest.js", "--tool", "[", file], { cwd: TOOL, encoding: "utf8" });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /invalid --tool regex/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("harvest resists symlink cycles, directory spill paths, missing tool_use ids, and handles --help", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harvest-hard-"));
  try {
    const sub = path.join(dir, "sub");
    fs.mkdirSync(sub);
    fs.symlinkSync(dir, path.join(sub, "loop"));
    const spillDir = path.join(dir, "not-a-file.txt");
    fs.mkdirSync(spillDir);
    const file = path.join(dir, "s.jsonl");
    const lines = [
      { message: { content: [{ type: "tool_use", name: "mcp__fetch", input: {} }] } },
      { message: { content: [{ type: "tool_result", content: "orphan" }] } },
      { message: { content: [{ type: "tool_use", id: "t1", name: "mcp__fetch", input: { a: 1 } }] } },
      { message: { content: [{ type: "tool_result", tool_use_id: "t1", content: `Full output saved to: ${spillDir}` }] } },
    ];
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const files = sessionFiles([dir]);
    assert.deepEqual(files, [file]);
    const rows = harvest(files, /mcp__fetch/);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].tool_use_id, "t1");
    assert.match(String(rows[0].result), /Full output saved to/);
    const help = spawnSync(process.execPath, ["harvest.js", "--help"], { cwd: TOOL, encoding: "utf8" });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /^usage: node harvest\.js/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
