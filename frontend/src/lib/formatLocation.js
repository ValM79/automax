// Is this something a visitor can read as a place? It needs a letter or a number, and the list's own
// "Other" entry (or its internal value) does not count.
export function isPlace(value) {
  const v = String(value || '').trim();
  return /[\p{L}\p{N}]/u.test(v) && !/^(other|__other__)$/i.test(v);
}

// Ads store their place as "area, county" (e.g. "West Dublin, Dublin"). People read it better the other
// way round: the county first, then the area or town. This only changes how it is shown; the stored
// value is not touched. The last part is the county, everything before it is the area (which may itself
// contain a comma if the seller typed one).
// The word "Other" from the lists is never shown; with nothing else to show it says "Ireland".
export function formatLocation(location) {
  const parts = String(location || '').split(',').map((p) => p.trim()).filter(isPlace);
  if (parts.length < 2) return parts[0] || 'Ireland';
  const county = parts.pop();
  return `${county}, ${parts.join(', ')}`;
}
