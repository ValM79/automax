// Picks WHERE to crop a photo so the important part (usually the car) stays in
// the card, instead of always cutting the middle.
//
// Pure functions on raw RGBA pixels -- no DOM, no canvas -- so the exact same
// code runs in the browser (photoUpload.js, when someone posts an ad) and in
// Node (backend/scripts/backfill-card-thumbs.mjs, for ads that already exist).
//
// How it chooses: build a "where is the detail" map (edge strength + colour
// saturation, both blurred), then slide a window of the card's shape over the
// photo and keep the position that holds the most detail. A mild pull toward
// the centre stops it from latching onto, say, gravel at the very bottom.

export const CARD_ASPECT = 4 / 3;
export const PROXY_MAX = 400; // callers downscale the photo to at most this many px before calling

function boxBlur(src, w, h, radius, passes) {
  let a = src;
  let b = new Float32Array(w * h);
  for (let p = 0; p < passes; p++) {
    // horizontal
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let sum = 0;
      for (let x = -radius; x <= radius; x++) sum += a[row + Math.min(w - 1, Math.max(0, x))];
      for (let x = 0; x < w; x++) {
        b[row + x] = sum / (2 * radius + 1);
        sum += a[row + Math.min(w - 1, x + radius + 1)] - a[row + Math.max(0, x - radius)];
      }
    }
    // vertical
    const c = new Float32Array(w * h);
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let y = -radius; y <= radius; y++) sum += b[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (let y = 0; y < h; y++) {
        c[y * w + x] = sum / (2 * radius + 1);
        sum += b[Math.min(h - 1, y + radius + 1) * w + x] - b[Math.max(0, y - radius) * w + x];
      }
    }
    a = c;
  }
  return a;
}

function detailMap(rgba, w, h) {
  const gray = new Float32Array(w * h);
  const sat = new Float32Array(w * h);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
    gray[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    sat[i] = mx === 0 ? 0 : ((mx - mn) / mx) * 255;
  }
  const edge = new Float32Array(w * h);
  let maxEdge = 1e-6;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = -gray[i - w - 1] + gray[i - w + 1] - 2 * gray[i - 1] + 2 * gray[i + 1] - gray[i + w - 1] + gray[i + w + 1];
      const gy = -gray[i - w - 1] - 2 * gray[i - w] - gray[i - w + 1] + gray[i + w - 1] + 2 * gray[i + w] + gray[i + w + 1];
      const m = Math.hypot(gx, gy);
      edge[i] = m;
      if (m > maxEdge) maxEdge = m;
    }
  }
  const e = boxBlur(edge, w, h, 3, 2);
  const s = boxBlur(sat, w, h, 3, 2);
  let maxE = 1e-6;
  for (let i = 0; i < e.length; i++) if (e[i] > maxE) maxE = e[i];
  const out = new Float32Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = e[i] / maxE + 0.3 * (s[i] / 255);
  return out;
}

function bestOffset(profile, windowLen, centrePull) {
  const n = profile.length;
  if (windowLen >= n) return 0;
  const cs = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) cs[i + 1] = cs[i] + profile[i];
  let best = 0, bestScore = -Infinity;
  for (let o = 0; o + windowLen <= n; o++) {
    const mid = o + windowLen / 2;
    const score = (cs[o + windowLen] - cs[o]) * (1 - centrePull * (Math.abs(mid - n / 2) / (n / 2)));
    if (score > bestScore) { bestScore = score; best = o; }
  }
  return best;
}

/**
 * rgba: Uint8(Clamped)Array of w*h*4 pixels (a downscaled copy of the photo).
 * Returns the crop window as FRACTIONS of the photo { x, y, w, h } (each 0..1),
 * shaped `aspect` (width / height). A photo that already has that shape comes
 * back as the whole photo.
 */
export function pickCropWindow(rgba, w, h, aspect = CARD_ASPECT) {
  const photoAspect = w / h;
  if (Math.abs(photoAspect / aspect - 1) < 0.03) return { x: 0, y: 0, w: 1, h: 1 };
  const map = detailMap(rgba, w, h);
  if (photoAspect < aspect) {
    // tall photo: keep the full width, choose which band of rows to keep
    const winH = Math.min(h, Math.round(w / aspect));
    const rows = new Float64Array(h);
    for (let y = 0; y < h; y++) { let s = 0; for (let x = 0; x < w; x++) s += map[y * w + x]; rows[y] = s; }
    const y0 = bestOffset(rows, winH, 0.25);
    return { x: 0, y: y0 / h, w: 1, h: winH / h };
  }
  // wide photo: keep the full height, choose which band of columns to keep
  const winW = Math.min(w, Math.round(h * aspect));
  const cols = new Float64Array(w);
  for (let x = 0; x < w; x++) { let s = 0; for (let y = 0; y < h; y++) s += map[y * w + x]; cols[x] = s; }
  const x0 = bestOffset(cols, winW, 0.25);
  return { x: x0 / w, y: 0, w: winW / w, h: 1 };
}
