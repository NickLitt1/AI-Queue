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
