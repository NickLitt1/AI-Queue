// Which board items to move to Done: the work is finished (issue closed, PR merged or closed) but
// the Agent column still shows an earlier state (In review, Running, Needs human...). Items with
// no Agent value aren't AI-Queue's and are left alone, as are ones already Done.

export const DONE = "Done";

/** @returns {string|null} the value to set, or null to leave the item. */
export function sweepValue(item) {
  const agent = item?.fieldValueByName?.name;
  const state = item?.content?.state;
  if (!agent || agent === DONE || !state) return null;
  return state === "CLOSED" || state === "MERGED" ? DONE : null;
}

/** Board numbers to sweep: the default board plus every per-repo board, once each. */
export function boardsToSweep(defaultNumber, projectsJson) {
  let map = {};
  try {
    map = JSON.parse(projectsJson || "{}") ?? {};
  } catch {
    map = {};
  }
  const all = [defaultNumber, ...Object.values(map)].map((n) => String(n ?? "").trim()).filter((n) => /^\d+$/.test(n));
  return [...new Set(all)];
}
