export const shortId = (id: string) => {
  const chars = [...id];
  return chars.length > 20 ? `${chars.slice(0, 12).join('')}…` : id;
};
export function relativeTime(at: string, now = Date.now()) {
  const elapsed = Math.max(0, now - Date.parse(at));
  if (!Number.isFinite(elapsed)) return at;
  for (const [size, unit] of [[365 * 86400000, 'year'], [30 * 86400000, 'month'], [86400000, 'day'], [3600000, 'hour'], [60000, 'minute']] as const) {
    const n = Math.floor(elapsed / size);
    if (n) return `${n} ${unit}${n === 1 ? '' : 's'} ago`;
  }
  return 'Just now';
}
