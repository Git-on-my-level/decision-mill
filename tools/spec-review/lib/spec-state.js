// Reading a specs directory: files, per-spec tallies, and the state a waiter
// watches. Shared by the server and the decision-mill CLI so both count alike.
import fs from "node:fs";
import path from "node:path";
import { parseSpec } from "./parser.js";
import { EXCLUDED } from "./config.js";
import { etagOf } from "./wait.js";

export function specFiles(dir) {
  return fs.readdirSync(dir)
    .filter((f) => {
      if (!f.endsWith(".md") || EXCLUDED.has(f)) return false;
      try { return fs.statSync(path.join(dir, f)).isFile(); } catch { return false; }
    })
    .sort();
}

function summarizeSpecText(slug, file, text) {
  const { frontmatter, items, errors } = parseSpec(text);
  // `decidable` excludes kind: general — GEN items have no decide affordance, so
  // counting them in the denominator made 100% unreachable on every spec. The
  // status tallies are decidable-scoped too: counting a GEN item's status in the
  // numerator against a denominator that excluded it could read 4/3 decided.
  const counts = { total: 0, decidable: 0, open: 0, decided: 0, needsMetrics: 0, team: 0, deferred: 0 };
  const byKind = {};
  for (const it of items) {
    counts.total++;
    byKind[it.kind || "?"] = (byKind[it.kind || "?"] || 0) + 1;
    if (it.kind === "general") continue;
    counts.decidable++;
    const st = it.meta.status || "open";
    if (st === "decided") counts.decided++;
    else if (st === "needs-metrics") counts.needsMetrics++;
    else if (st === "team") counts.team++;
    else if (it.meta.decision === "defer") counts.deferred++;
    else counts.open++;
  }
  return { slug, file, title: frontmatter?.title || slug, status: frontmatter?.status, baseline: frontmatter?.baseline, counts, byKind, parseErrors: errors };
}

export function specSummary(dir, file) {
  return summarizeSpecText(file.replace(/\.md$/, ""), file, fs.readFileSync(path.join(dir, file), "utf8"));
}

// What a spec-mode waiter watches: one spec, or every spec in the directory. The etag is a
// content hash, recomputed only when a file's stat changes.
const scopeCache = new Map();
export function scopeState(dir, slug) {
  let allFiles;
  try { allFiles = specFiles(dir); }
  catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") throw Object.assign(new Error("specs directory no longer exists"), { code: 404 });
    throw e;
  }
  const files = slug ? allFiles.filter((f) => f === `${slug}.md`) : allFiles;
  if (slug && !files.length) throw Object.assign(new Error(`unknown spec '${slug}'`), { code: 404 });
  const statEntries = [];
  for (const f of files) {
    try {
      const st = fs.statSync(path.join(dir, f));
      statEntries.push({ f, sig: `${f}:${st.ino}:${st.mtimeMs}:${st.size}` });
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      if (slug) throw Object.assign(new Error(`unknown spec '${slug}'`), { code: 404 });
    }
  }
  const key = statEntries.map((x) => x.sig).join("|");
  const ck = `${dir}|${slug || ""}`;
  const hit = scopeCache.get(ck);
  if (hit && hit.key === key) return hit.value;
  const specs = [];
  const rawParts = [];
  for (const { f } of statEntries) {
    let text;
    try { text = fs.readFileSync(path.join(dir, f), "utf8"); } catch (e) {
      if (e.code !== "ENOENT") throw e;
      if (slug) throw Object.assign(new Error(`unknown spec '${slug}'`), { code: 404 });
      continue;
    }
    specs.push(summarizeSpecText(f.replace(/\.md$/, ""), f, text));
    rawParts.push(`${f}\0${text}`);
  }
  const counts = { decidable: 0, decided: 0, open: 0, deferred: 0, team: 0, needsMetrics: 0 };
  for (const sp of specs) for (const k of Object.keys(counts)) counts[k] += sp.counts[k] || 0;
  const etag = etagOf(rawParts.join("\0"));
  const value = { etag, counts, specs: specs.map((sp) => ({ slug: sp.slug, title: sp.title, counts: sp.counts })) };
  scopeCache.set(ck, { key, value });
  return value;
}

// Is a spec-mode `until` condition satisfied? `base.since` is the etag a `change`
// wait compares with, filled in on the first evaluation.
export function specCondition(st, cond, base) {
  if (cond.kind === "change") { if (!base.since) base.since = st.etag; return { done: st.etag !== base.since }; }
  if (cond.kind === "no-open") return { done: st.counts.open === 0 };
  if (cond.kind === "decided>=") return { done: st.counts.decided >= cond.n };
  return { done: st.counts.decided === st.counts.decidable };
}
