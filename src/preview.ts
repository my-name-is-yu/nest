export function preview(body: string, limit = 140) {
  const text = body.replace(/\s+/g, " ");
  return {
    preview: text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, ""),
    preview_clipped: text.length > limit,
  };
}
