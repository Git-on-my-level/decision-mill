// Waiting without polling: the long-poll loop behind GET /api/specs/wait and
// GET /api/task/<id>/wait, and the client loop behind wait.js / labels.js wait.
//
// The server checks cheap file stats every half second and answers as soon as the
// condition holds, or with status "timeout" when its per-request budget runs out.
// A client that wants to wait for hours chains requests, passing back `etag` so a
// change between two requests is never missed.

import crypto from "node:crypto";

export const MAX_REQUEST_TIMEOUT_S = 900;
export const DEFAULT_REQUEST_TIMEOUT_S = 60;

export const SPEC_CONDITIONS = "all-decided | no-open | decided>=N | change";
export const LABEL_CONDITIONS = "wave-ready | round-done | labeled>=N | done | change | commented | commented>=N";

// "3h", "90m", "1h30m", "45s", "2d" or plain seconds -> seconds (null if bad).
export function parseDuration(v) {
  if (v == null || v === "") return null;
  const s = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) { const n = Number(s); return Number.isFinite(n) ? n : null; }
  const re = /(\d+(?:\.\d+)?)\s*(d|h|m|s)/g;
  let total = 0, used = "", m;
  while ((m = re.exec(s))) { total += Number(m[1]) * { d: 86400, h: 3600, m: 60, s: 1 }[m[2]]; used += m[0]; }
  return used.replace(/\s/g, "") === s.replace(/\s/g, "") && used && Number.isFinite(total) ? total : null;
}

// Parse an `until` value for one mode. Returns {kind, n?} or {error}.
export function parseUntil(until, mode) {
  const u = String(until || "").trim();
  // `labeled>=20` needs quoting in a shell; `labeled:20` is the shell-safe spelling.
  const cm = u.match(/^commented\s*(?:>=|:|=)\s*(\d+)$/);
  if (cm) {
    if (mode !== "label") return { error: `'${u}' is not a ${mode}-mode condition (want ${SPEC_CONDITIONS})` };
    return { kind: "commented>=", n: Number(cm[1]) };
  }
  const ge = u.match(/^(decided|labeled)\s*(?:>=|:|=)\s*(\d+)$/);
  if (ge) {
    if ((mode === "spec") !== (ge[1] === "decided")) return { error: `'${u}' is not a ${mode}-mode condition (want ${mode === "spec" ? SPEC_CONDITIONS : LABEL_CONDITIONS})` };
    return { kind: `${ge[1]}>=`, n: Number(ge[2]) };
  }
  const simple = mode === "spec" ? ["all-decided", "no-open", "change"] : ["wave-ready", "round-done", "done", "change", "commented"];
  if (simple.includes(u)) return { kind: u };
  return { error: `unknown until '${u}' (want ${mode === "spec" ? SPEC_CONDITIONS : LABEL_CONDITIONS})` };
}

export const etagOf = (s) => crypto.createHash("sha1").update(String(s)).digest("hex").slice(0, 16);

export function requestTimeout(v) {
  if (v == null || v === "") return DEFAULT_REQUEST_TIMEOUT_S;
  const s = parseDuration(v);
  if (s == null || s < 0) return null;
  return Math.min(MAX_REQUEST_TIMEOUT_S, s);
}

// Hold the response until `check()` returns {done: true, body}, or the timeout.
// `check` may return {error, code} to end the wait with an HTTP error.
export function longPoll(req, res, json, { timeoutS, check, intervalMs = 500 }) {
  const started = Date.now();
  return new Promise((resolve) => {
    if (res.writableEnded || res.destroyed) return resolve();
    let timer = null;
    let finished = false;
    const onClose = () => {
      if (!res.writableEnded && !finished) { finished = true; clearTimeout(timer); resolve(); }
    };
    const finish = (code, body) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (typeof res.off === "function") res.off("close", onClose);
      if (!res.headersSent && !res.writableEnded && !res.destroyed) json(res, code, body);
      resolve();
    };
    if (typeof res.once === "function") res.once("close", onClose);
    const tick = () => {
      if (finished) return;
      let r;
      try { r = check(); } catch (e) { return finish(Number.isInteger(e.code) && e.code >= 400 && e.code < 600 ? e.code : 500, { error: e.message }); }
      const waited = Math.round((Date.now() - started) / 100) / 10;
      if (r.error) return finish(r.code || 400, { error: r.error });
      if (r.done) return finish(200, { status: "satisfied", waited_s: waited, ...r.body });
      if (Date.now() - started >= timeoutS * 1000) return finish(200, { status: "timeout", waited_s: waited, ...r.body });
      timer = setTimeout(tick, Math.min(intervalMs, Math.max(0, timeoutS * 1000 - (Date.now() - started))));
    };
    tick();
  });
}

// Client side: chain long-poll requests until satisfied, a hard error, or the
// overall deadline. `buildUrl({since, timeout, extra})` returns the next URL.
// Resolves {code, body, message, httpStatus?}: 0 satisfied, 2 timed out, 1 error
// (httpStatus says what the server answered; absent means it was unreachable).
// Every request is aborted at the deadline, so a server that hangs cannot hold the
// caller longer; `body` is then the last answer, if any. The server is asked to
// answer slightly before that, so a normal timeout still carries its progress; the
// time left goes to ever shorter requests, so a late answer still counts.
// totalS 0 means one check, which gets a second to answer.
export async function waitLoop({ buildUrl, totalS, perRequestS = 300, fetchImpl = fetch, onProgress }) {
  const deadline = Date.now() + totalS * 1000;
  let since = null, extra = {}, last = null;
  for (;;) {
    const left = Math.max(0, (deadline - Date.now()) / 1000);
    const margin = Math.min(0.5, left * 0.2);
    const t = Number(Math.min(perRequestS, left - margin).toFixed(3));
    // Timers hold at most 2^31-1 ms; a longer wait is many requests anyway.
    const signal = AbortSignal.timeout(Math.min(2 ** 31 - 1, Math.ceil((totalS > 0 ? left : 1) * 1000)));
    let res, body;
    try {
      res = await fetchImpl(buildUrl({ since, timeout: t, extra }), { signal });
      body = await res.json().catch(() => null);
    } catch (e) {
      if (signal.aborted) return { code: 2, body: last, message: "timed out" };
      return { code: 1, body: last, message: `server unreachable: ${e.cause?.code || e.message}` };
    }
    if (!body && signal.aborted) return { code: 2, body: last, message: "timed out" };
    if (!res.ok || !body || typeof body !== "object" || Array.isArray(body)) return { code: 1, httpStatus: res.status, body: last, message: `server error ${res.status}: ${(body && body.error) || res.statusText}` };
    last = body;
    if (body.status === "satisfied") return { code: 0, body };
    if (body.status !== "timeout") return { code: 1, httpStatus: res.status, body, message: `unexpected response status '${body.status}'` };
    since = body.since || body.etag || since;
    extra = body.baseline || extra;
    if (onProgress) onProgress(body);
    if (Date.now() >= deadline) return { code: 2, body, message: "timed out" };
  }
}

// The same wait without a server: re-read the files until `check()` returns
// {done, body} or {error, body}. Resolves like waitLoop.
export async function watchLoop({ check, totalS, intervalMs = 2000 }) {
  const deadline = Date.now() + totalS * 1000;
  for (;;) {
    let r;
    try { r = check(); } catch (e) { return { code: 1, message: e.message }; }
    if (r.error) return { code: 1, body: r.body, message: r.error };
    if (r.done) return { code: 0, body: { status: "satisfied", ...r.body } };
    if (Date.now() >= deadline) return { code: 2, body: { status: "timeout", ...r.body } };
    await new Promise((ok) => setTimeout(ok, Math.min(intervalMs, Math.max(0, deadline - Date.now()))));
  }
}
