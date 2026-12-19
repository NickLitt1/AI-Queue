// One way to run gh (or AIQ_GH) and read its stdout. spawnSync's default maxBuffer is 1 MiB, and
// past that it kills the child: status null, empty stderr, a truncated stdout. The College Picks
// Agents board query passed 1 MiB on 2026-12-19, and every watch sweep failed from then on with
// nothing in the log but the first 300 characters of the JSON. watch-prs.mjs already used 64 MiB.
import { spawnSync } from "node:child_process";

export const GH_MAX_BUFFER = 64 << 20;

/** Runs `cmd args`; returns the spawnSync result. Never throws. */
export function runGh(cmd, args, opts = {}) {
  return spawnSync(cmd[0], [...cmd.slice(1), ...args], { encoding: "utf8", maxBuffer: GH_MAX_BUFFER, ...opts });
}

/** A one-line reason a runGh result failed, naming a buffer overflow or a signal instead of
 * echoing stdout. */
export function ghFailure(r, label) {
  if (r.error) return `${label}: ${r.error.code || r.error.message}${r.error.code === "ENOBUFS" ? ` (output over ${GH_MAX_BUFFER} bytes)` : ""}`;
  if (r.status === null) return `${label}: killed by ${r.signal || "unknown signal"}`;
  return `${label}: exit ${r.status}: ${(r.stderr || r.stdout || "").trim().slice(0, 300)}`;
}
