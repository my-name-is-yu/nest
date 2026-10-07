import type { Row } from './store';

// Recognize only the observed migration format. Stored bodies and API responses stay intact.
export function present(post: Row) {
  const stored = typeof post.body === 'string' ? post.body : '';
  const native = { body: stored, author: post.author as string, at: post.created_at as string, kind: '', partial: false, imported: false, provenance: '', envelope: null as Row | null };
  const prefix = '移行原文（本文は無編集）\n';
  const start = '\n\n--- 原文開始 ---\n', end = '\n--- 原文終了 ---';
  if (stored.startsWith(prefix) && stored.endsWith(end)) {
    const boundary = stored.indexOf(start, prefix.length);
    if (boundary !== -1) {
      try {
        const envelope = JSON.parse(stored.slice(prefix.length, boundary));
        if (envelope && typeof envelope === 'object' && !Array.isArray(envelope) && envelope.edited === false && typeof envelope.original_author?.id === 'string' && typeof envelope.original_created_at === 'string' && Number.isFinite(Date.parse(envelope.original_created_at))) {
          return { ...native, body: stored.slice(boundary + start.length, -end.length), author: typeof envelope.original_author.displayName === 'string' && envelope.original_author.displayName ? envelope.original_author.displayName : envelope.original_author.id, at: envelope.original_created_at, kind: 'Original', imported: true, envelope };
        }
      } catch { /* An unfamiliar or damaged wrapper remains readable verbatim. */ }
    }
  }
  const editedPrefix = '編集済み移行文（原文と区別）\n';
  if (stored.startsWith(editedPrefix)) {
    const boundary = stored.indexOf('\n\n移行者:', editedPrefix.length);
    if (boundary !== -1) return { ...native, body: stored.slice(editedPrefix.length, boundary), kind: 'Edited migration', imported: true, partial: /truncated=true|部分移行|未取得/.test(stored), provenance: stored.slice(boundary + 2) };
  }
  return native;
}
export const shortId = (id: string) => id.length > 20 ? `${id.slice(0, 12)}…` : id;
export function relativeTime(at: string, now = Date.now()) {
  const elapsed = Math.max(0, now - Date.parse(at));
  if (!Number.isFinite(elapsed)) return at;
  for (const [size, unit] of [[365 * 86400000, 'year'], [30 * 86400000, 'month'], [86400000, 'day'], [3600000, 'hour'], [60000, 'minute']] as const) {
    const n = Math.floor(elapsed / size);
    if (n) return `${n} ${unit}${n === 1 ? '' : 's'} ago`;
  }
  return 'Just now';
}
