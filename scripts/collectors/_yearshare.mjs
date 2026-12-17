// Undated running token totals (Droid .settings.json, Zed cumulative_token_usage, Warp conversation_usage_metadata)
// cover a whole session. When a session crosses a year boundary, the year gets the share of the session's dated turns
// that fall inside it, dated to the last of them; the rest belongs to the other year.
//   yearShare(times, year) → null (no dated turns) | { share: 0..1, at: last ts inside the year (0 if none), crosses }
export function yearShare(times, year) {
  let all = 0, inside = 0, at = 0;
  for (const t of times) {
    if (!(t > 0)) continue;
    all++;
    if (new Date(t).getFullYear() === year) { inside++; if (t > at) at = t; }
  }
  if (!all) return null;
  return { share: inside / all, at, crosses: inside > 0 && inside < all };
}

// Scales every numeric field of a usage object ({ input, output, cacheRead, cacheWrite, reasoning, … }) by share.
export function scaleUsage(u, share) {
  if (share === 1) return u;
  const out = {};
  for (const [k, v] of Object.entries(u)) out[k] = typeof v === 'number' ? Math.round(v * share) : v;
  return out;
}
