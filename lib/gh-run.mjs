// One way to run gh (or AIQ_GH) and read its stdout. spawnSync's default maxBuffer is 1 MiB, and
// past that it kills the child: status null, empty stderr, a truncated stdout. The College Picks
// Agents board query passed 1 MiB on 2026-12-19, and every watch sweep failed from then on with
// nothing in the log but the first 300 characters of the JSON. watch-prs.mjs already used 64 MiB.
import { spawnSync } from "node:child_process";

export const GH_MAX_BUFFER = 64 << 20;

/**
 * The environment gh runs with. A workflow step passes an optional secret as GH_TOKEN (board_token,
 * the App token); when that secret is unset the variable is there but empty. Drop it then, so gh
 * uses the host login exactly as when the step sets no GH_TOKEN at all.
 */
export function ghEnv(env = process.env) {
  if (env.GH_TOKEN !== "") return env;
  const { GH_TOKEN: _empty, ...rest } = env;
  return rest;
}

/** Runs `cmd args`; returns the spawnSync result. Never throws. */
export function runGh(cmd, args, opts = {}) {
  return spawnSync(cmd[0], [...cmd.slice(1), ...args], { encoding: "utf8", maxBuffer: GH_MAX_BUFFER, ...opts, env: ghEnv(opts.env ?? process.env) });
}

/** A one-line reason a runGh result failed, naming a buffer overflow or a signal instead of
 * echoing stdout. */
export function ghFailure(r, label) {
  if (r.error) return `${label}: ${r.error.code || r.error.message}${r.error.code === "ENOBUFS" ? ` (output over ${GH_MAX_BUFFER} bytes)` : ""}`;
  if (r.status === null) return `${label}: killed by ${r.signal || "unknown signal"}`;
  return `${label}: exit ${r.status}: ${(r.stderr || r.stdout || "").trim().slice(0, 300)}`;
}
