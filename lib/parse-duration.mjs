const UNIT_SECONDS = { s: 1, m: 60, h: 3600, d: 86_400 };

/**
 * Reads a duration such as "90s", "15m", "2h" or a combination like "1h30m" into seconds.
 * Returns null for anything else.
 */
export function parseDuration(text) {
  const s = String(text).trim();
  if (!/^(?:\d+[smhd])+$/.test(s)) return null;
  let total = 0;
  for (const m of s.matchAll(/(\d+)([smhd])/g)) total += Number(m[1]) * UNIT_SECONDS[m[2]];
  return total;
}
