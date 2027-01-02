// The token broker's rules (bin/token-broker.mjs serves them): which ticket may get a token for which
// repo, with which permissions, and for how long. No network and no keys in here.
import { createHash, randomBytes } from "node:crypto";

export const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const LEVELS = new Set(["read", "write"]);
const HOUR = 3600e3;
/** How long an unused ticket lives. GitHub cancels a self-hosted job that waited 24 hours. */
export const UNUSED_MS = 25 * HOUR;

export const DEFAULT_PERMISSIONS = Object.freeze({ contents: "write", metadata: "read", pull_requests: "write", issues: "write" });

const hash = (ticket) => createHash("sha256").update(String(ticket)).digest("hex");
const lower = (s) => String(s).toLowerCase();

/** The config with its defaults, or an Error that says what is wrong. Names no secret. */
export function parseConfig(raw) {
  const bad = (m) => { throw new Error(`config: ${m}`); };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) bad("not an object");
  const listen = /^([A-Za-z0-9.-]+):(\d{1,5})$/.exec(raw.listen ?? "");
  if (!listen) bad('listen must be "address:port"');
  for (const k of ["socket", "state"]) if (!String(raw[k] ?? "").startsWith("/")) bad(`${k} must be an absolute path`);
  if (!Array.isArray(raw.repos) || !raw.repos.length) bad("repos: name at least one repo");
  for (const r of raw.repos) if (!REPO_RE.test(r)) bad(`repos: bad entry ${r}`);
  if (!Array.isArray(raw.apps) || !raw.apps.length) bad("apps: name at least one App");
  const apps = raw.apps.map((a) => {
    if (!Array.isArray(a.owners) || !a.owners.length) bad("apps: each needs owners");
    if (!String(a.dir ?? "").startsWith("/")) bad("apps: dir must be an absolute path");
    if (!/^[A-Za-z0-9-]+\[bot\]$/.test(a.login ?? "")) bad('apps: login must be "<slug>[bot]"');
    const permissions = a.permissions ?? DEFAULT_PERMISSIONS;
    for (const [k, v] of Object.entries(permissions)) if (!/^[a-z_]+$/.test(k) || !LEVELS.has(v)) bad(`apps: bad permission ${k}`);
    return { owners: a.owners.map(lower), dir: a.dir, login: a.login, permissions: { ...permissions } };
  });
  const extra = new Map();
  for (const [repo, list] of Object.entries(raw.extra_repos ?? {})) {
    if (!REPO_RE.test(repo) || !Array.isArray(list)) bad(`extra_repos: bad entry ${repo}`);
    extra.set(lower(repo), list.map((e) => {
      const m = /^([^:]+?)(:read)?$/.exec(e);
      if (!m || !REPO_RE.test(m[1])) bad(`extra_repos: bad entry ${e}`);
      return { repo: lower(m[1]), readOnly: Boolean(m[2]) };
    }));
  }
  const cfg = {
    host: listen[1], port: Number(listen[2]), socket: raw.socket, state: raw.state,
    repos: new Set(raw.repos.map(lower)), apps, extra, boardTokenFile: raw.board_token_file ?? "",
  };
  for (const r of [...cfg.repos, ...[...extra.values()].flat().map((e) => e.repo)]) if (!appFor(cfg, r)) bad(`no App has the owner of ${r}`);
  return cfg;
}

export const appFor = (cfg, repo) => cfg.apps.find((a) => a.owners.includes(lower(repo).split("/")[0]));

/** What a token may do: the App's list for writing, all of it read-only, or comments and reviews only. */
export function permissionsFor(app, mode) {
  if (mode === "write") return { ...app.permissions };
  if (mode === "post") return { contents: "read", metadata: "read", pull_requests: "write", issues: "write" };
  // `workflows` has no read level; GitHub refuses a request for one.
  return Object.fromEntries(Object.keys(app.permissions).filter((k) => k !== "workflows").map((k) => [k, "read"]));
}

/** The part of `allowed` that the caller asked for. Never more than `allowed`: what a job can't have is left out. */
export function narrow(allowed, asked) {
  if (asked === undefined || asked === null) return allowed;
  const bad = (m) => { throw new Error(`permissions: ${m}`); };
  if (typeof asked !== "object" || Array.isArray(asked) || !Object.keys(asked).length) bad("not a list of names and levels");
  const out = {};
  for (const [k, v] of Object.entries(asked)) {
    if (!/^[a-z_]{1,64}$/.test(k) || !LEVELS.has(v)) bad("each must be a name with read or write");
    if (!Object.hasOwn(allowed, k) || (k === "workflows" && v === "read")) continue;
    out[k] = v === "write" && allowed[k] === "write" ? "write" : "read";
  }
  if (!Object.keys(out).length) bad("this job may have none of those");
  if (allowed.metadata) out.metadata = "read"; // GitHub adds it to every token
  return out;
}

/** The tickets. `now` and `save` are passed in so tests need no clock or disk. */
export class Grants {
  constructor(cfg, { list = [], now = Date.now, save = () => {} } = {}) {
    this.cfg = cfg; this.now = now; this.save = save;
    this.list = list;
  }

  #prune() { this.list = this.list.filter((g) => g.expires > this.now()); }

  /** A ticket for one job. Review jobs get a read-only one, and a second that can only post. */
  issue({ repo, review = false, minutes = 180, board = null }) {
    if (!REPO_RE.test(repo ?? "")) throw new Error("repo must be owner/name");
    if (!this.cfg.repos.has(lower(repo))) throw new Error(`${repo} is not in the broker's repos`);
    if (!(Number.isFinite(minutes) && minutes > 0 && minutes <= 1440)) throw new Error("bad minutes");
    if (board && !/^https:\/\/[^\s]+$/.test(board.url ?? "")) throw new Error("bad board url");
    this.#prune();
    const id = randomBytes(8).toString("hex");
    const add = (mode) => {
      const ticket = `aiqt_${randomBytes(32).toString("base64url")}`;
      this.list.push({ id, hash: hash(ticket), repo: lower(repo), mode, minutes, board: mode === "post" ? null : board,
        started: false, expires: this.now() + UNUSED_MS });
      return ticket;
    };
    const out = { ticket: add(review ? "read" : "write"), post_ticket: review ? add("post") : "" };
    this.save(this.list);
    return out;
  }

  /**
   * The token request this ticket allows: { app, repo, permissions, started (first use), grant }.
   * `permissions` (optional) asks for fewer than the job may have.
   */
  use(ticket, repo = "", permissions) {
    this.#prune();
    const g = this.list.find((x) => x.hash === hash(ticket));
    if (!g) throw new Error("unknown or expired ticket (to re-run a job, re-run all jobs of the run)");
    const want = lower(repo || g.repo);
    let mode = g.mode;
    if (want !== g.repo) {
      const hit = (this.cfg.extra.get(g.repo) ?? []).find((e) => e.repo === want);
      if (!hit || g.mode === "post") throw new Error(`this job may not get a token for ${REPO_RE.test(want) ? want : "that repo"}`);
      if (hit.readOnly) mode = "read";
    }
    const app = appFor(this.cfg, want);
    const granted = narrow(permissionsFor(app, mode), permissions);
    const first = !g.started;
    if (first) {
      // The job has begun: from here it lives as long as the job may, plus an hour for its last steps.
      const expires = this.now() + g.minutes * 60e3 + HOUR;
      for (const x of this.list) if (x.id === g.id) { x.started = true; x.expires = expires; }
      this.save(this.list);
    }
    return { app, repo: want, permissions: granted, started: first, grant: g };
  }

  live(grant) { return this.list.some((g) => g.id === grant.id); }

  /** Ends a job's tickets. busy: another job that has begun works on the same board item. */
  revoke(ticket) {
    this.#prune();
    const g = this.list.find((x) => x.hash === hash(ticket));
    if (g) { this.list = this.list.filter((x) => x.id !== g.id); this.save(this.list); }
    return { revoked: Boolean(g), busy: Boolean(g?.board && this.list.some((x) => x.started && x.board?.url === g.board.url)) };
  }
}
