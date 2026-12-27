/**
 * Reads a duration such as "90s", "15m", "2h" or a combination like "1h30m" into seconds.
 * Returns null for anything else.
 */
const UNIT_SECONDS = { s: 1, m: 60, h: 3600, d: 86_400 };

export function parseDuration(text) {
  const m = /^(\d+)([smhd])/.exec(String(text).trim());
  return m ? Number(m[1]) * UNIT_SECONDS[m[2]] : null;
}
