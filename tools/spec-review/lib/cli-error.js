// The one error type the CLI commands throw. `kind` picks the exit code: the
// decision-mill CLI maps it with EXIT, and labels.js keeps its older codes.
export const EXIT = { ok: 0, failed: 1, usage: 2, not_found: 3, conflict: 4, unavailable: 6, timeout: 8 };

export class CliError extends Error {
  // extra: { next, retryable, write_sent }
  constructor(kind, message, extra = {}) {
    super(message);
    this.kind = kind;
    Object.assign(this, extra);
  }
}
