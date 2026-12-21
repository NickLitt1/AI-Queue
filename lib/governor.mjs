/**
 * Runner governor: pace decides how many of this host's agent runners listen for jobs, and the
 * board header says why. Pure functions here; bin/governor.mjs does the I/O.
 *
 * The pace command (any program; the target repo owns its pacing policy) prints JSON:
 *   { "ais": { "<ai>": { "cap": 0, "tier": "pause", "gap": 0.1,
 *                        "slotAt": "<ISO>"|null, "slotNote": "at reset"|null } } }
 * `cap` is how many jobs that AI may run on this host now. A job dispatched while its runners are
 * stopped waits in GitHub's queue (board: Ready) and starts when a runner comes back.
 */

/**
 * Which units to start and stop. `units` = [{ name, active, busy }] for one AI, `cap` = slots.
 * Busy runners are never stopped (a tier only limits what may start); they count against the cap,
 * so a pause takes effect as running jobs end. Returns { start: [names], stop: [names], want }.
 */
export function plan(units, cap) {
  const want = Math.max(0, Math.min(Number.isFinite(cap) ? Math.floor(cap) : 0, units.length));
  const active = units.filter((u) => u.active);
  const start = [];
  const stop = [];
  if (active.length > want) {
    // Stop idle ones, last first, until active == want (or only busy ones are left).
    let excess = active.length - want;
    for (const u of [...active].reverse()) {
      if (excess <= 0) break;
      if (!u.busy) {
        stop.push(u.name);
        excess--;
      }
    }
  } else if (active.length < want) {
    let missing = want - active.length;
    for (const u of units) {
      if (missing <= 0) break;
      if (!u.active) {
        start.push(u.name);
        missing--;
      }
    }
  }
  return { start, stop, want };
}

const AI_NAMES = { claude: "Claude", grok: "Grok" };
const label = (ai) => AI_NAMES[ai] ?? ai.charAt(0).toUpperCase() + ai.slice(1);
const TIER_WORDS = { pause: "paused", throttle: "throttled", normal: "normal", boost: "boost" };

/** "3:40 PM EST", or "Tue 3:40 PM EST" when it isn't today in that zone. */
export function clock(iso, tz, now = new Date()) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return null;
  const day = (x) => x.toLocaleDateString("en-US", { timeZone: tz });
  const time = d.toLocaleTimeString("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit", timeZoneName: "short" });
  return day(d) === day(now) ? time : `${d.toLocaleDateString("en-US", { timeZone: tz, weekday: "short" })} ${time}`;
}

const signed = (g) => (Number.isFinite(g) ? `${g > 0 ? "+" : g < 0 ? "−" : "±"}${Math.abs(g).toFixed(1)}` : "?");

/**
 * The board header, one line: per AI its gap, tier, when a slot opens (a clock time, so it doesn't
 * go stale) and runners listening/installed; then when it was written.
 *   Claude +0.1 · paused · slot ~4:05 PM EST · runners 0/2 │ Grok −1.3 · normal │ as of 3:31 PM EST
 */
export function headerText(pace, runners, { tz, now = new Date() }) {
  const parts = [];
  for (const [ai, p] of Object.entries(pace?.ais ?? {})) {
    const bits = [`${label(ai)} ${signed(p.gap)}`, TIER_WORDS[p.tier] ?? p.tier ?? "unknown"];
    if (p.cap === 0 || p.tier === "pause") {
      const due = p.slotAt && new Date(p.slotAt) <= now;
      const at = p.slotAt && !due ? clock(p.slotAt, tz, now) : null;
      // A passed estimate: the slot opens at the next pace reading, not at a time already gone.
      bits.push(due ? "slot due" : at ? `slot ~${at}` : p.slotNote ? `slot ${p.slotNote}` : "no slot estimate");
    }
    const r = runners?.[ai];
    if (r) bits.push(`runners ${r.listening}/${r.installed}${r.busy ? `, ${r.busy} busy` : ""}`);
    parts.push(bits.join(" · "));
  }
  if (!parts.length) parts.push("pace unknown");
  parts.push(`as of ${clock(now.toISOString(), tz, now)}`);
  return parts.join(" │ ");
}

/** The GitHub label a runner carries while the governor keeps it stopped for pace. */
export const PAUSED_LABEL = "aiq-paused";

/**
 * Which stopped runners are stopped on purpose (they get PAUSED_LABEL), given the units after this
 * tick's actions and how many may listen. installed - want of them are paused, taken from the
 * stopped ones last-first (the order plan() stops them). A stopped runner beyond that count is one
 * the governor wanted running and couldn't start: it gets no label, so monitoring still pages.
 */
export function pausedUnits(units, want) {
  const paused = Math.max(0, units.length - Math.max(0, want));
  const stopped = units.filter((u) => !u.active);
  return (paused ? stopped.slice(-paused) : []).map((u) => u.name);
}

/** Runner counts for the header from the GitHub runners API: every host's runners with the label. */
export function fleetCounts(apiRunners, label) {
  const mine = (apiRunners ?? []).filter((r) => (r.labels ?? []).some((l) => l.name === label));
  return {
    installed: mine.length,
    listening: mine.filter((r) => r.status === "online").length,
    busy: mine.filter((r) => r.status === "online" && r.busy).length,
  };
}

/**
 * The GitHub half of the governor (#46). The governor runs on the runner host with no GitHub
 * token: it records in its state file which runners should carry PAUSED_LABEL, which boards get the
 * header and which AIs' runners to count from GitHub. bin/governor-apply.mjs, run by the control
 * repo's `watch` job (which holds board_token), reads that file and applies it.
 *
 * The file is writable by anything that runs as the host user, agent jobs included, so the applier
 * only does what the governor itself could ask for: PAUSED_LABEL (no other label) on the control
 * repo's runners, fleet counts from the control repo, and the header on the watch job's own boards
 * owner. A stale file (the governor stopped) changes nothing.
 */
export const STATE_MAX_AGE_MIN = 30;

const SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const OWNER = /^[A-Za-z0-9_.-]+$/;

/**
 * What to apply from a governor state document. `control`: this control repo (owner/name);
 * `owner`: the boards owner the watch job is configured with (empty: no header is written).
 * Returns { error } when nothing should be applied, else
 * { labels: [{ ai, unit, repo, id, paused }], fleet: { ai: { repo, label } }, boards: [{ owner, number }], skipped: [reasons] }.
 */
export function applyPlan(state, { control, owner, now = new Date(), maxAgeMin = STATE_MAX_AGE_MIN }) {
  if (!state || typeof state !== "object") return { error: "governor state is not a JSON object" };
  const at = new Date(state.updatedAt);
  if (!Number.isFinite(at.getTime())) return { error: "governor state has no updatedAt" };
  const ageMin = (now - at) / 60_000;
  if (ageMin > maxAgeMin) return { error: `governor state is ${Math.round(ageMin)} min old (over ${maxAgeMin}); is aiq-governor.timer running?` };
  const wants = state.wants;
  if (!wants || typeof wants !== "object") return { error: "governor state has no wants (governor older than #46?)" };
  const skipped = [];
  const labels = [];
  for (const l of Array.isArray(wants.labels) ? wants.labels : []) {
    if (!l || typeof l.repo !== "string" || !Number.isInteger(l.id) || typeof l.paused !== "boolean") {
      skipped.push(`label entry ${JSON.stringify(l)}: malformed`);
    } else if (l.repo !== control) {
      skipped.push(`${l.unit ?? l.id}: runner of ${l.repo}, not this control repo ${control}`);
    } else {
      labels.push({ ai: String(l.ai ?? ""), unit: String(l.unit ?? l.id), repo: l.repo, id: l.id, paused: l.paused });
    }
  }
  const fleet = {};
  for (const [ai, f] of Object.entries(wants.fleet && typeof wants.fleet === "object" ? wants.fleet : {})) {
    if (!f || f.repo !== control || !SLUG.test(f.repo)) skipped.push(`${ai}: fleet repo ${f?.repo} is not this control repo ${control}`);
    else fleet[ai] = { repo: f.repo, label: typeof f.label === "string" && f.label ? f.label : "claude-agent" };
  }
  const boards = [];
  for (const b of Array.isArray(wants.boards) ? wants.boards : []) {
    if (!b || !OWNER.test(String(b.owner ?? "")) || !Number.isInteger(Number(b.number)) || Number(b.number) <= 0) {
      skipped.push(`board ${JSON.stringify(b)}: malformed`);
    } else if (!owner || b.owner.toLowerCase() !== owner.toLowerCase()) {
      skipped.push(`board ${b.owner}/${b.number}: not owned by this watch job's project_owner (${owner || "none"})`);
    } else {
      boards.push({ owner: b.owner, number: Number(b.number) });
    }
  }
  return { labels, fleet, boards, skipped };
}

/**
 * The header for a governor state, with GitHub fleet counts (from applyPlan's fleet) in place of
 * the host's own counts. Times are as of the governor's tick, as when the governor wrote it. One
 * line, at most 1000 characters.
 */
export function wantedHeader(state, fleetRunners = {}) {
  const runners = { ...(state.runners ?? {}), ...fleetRunners };
  let tz = typeof state.timezone === "string" && state.timezone ? state.timezone : "UTC";
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); } catch { tz = "UTC"; }
  const text = headerText(state.pace?.ais && typeof state.pace.ais === "object" ? state.pace : { ais: {} }, runners, { tz, now: new Date(state.updatedAt) });
  return text.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 1000);
}
