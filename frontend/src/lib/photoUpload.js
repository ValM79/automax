import { api } from '@/api/apiClient';
import { pickCropWindow, CARD_ASPECT, PROXY_MAX } from '@/lib/smartCrop';

// Phone cameras routinely produce 4000px+, multi-MB JPEGs, and store portrait
// shots with the pixel buffer in landscape plus an EXIF orientation tag --
// iPhone always does this, and many Android phones do too. Resizing via a
// plain <img> + canvas.drawImage ignores that tag inconsistently across
// browser engines, so a portrait phone photo can come out sideways after
// resize. createImageBitmap's `imageOrientation: 'from-image'` applies the
// embedded orientation during decode itself, so the bitmap (and anything
// drawn from it) is already correctly rotated -- no manual EXIF parsing
// needed, and it works the same for Android and iPhone photos alike.
async function decodeWithOrientation(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch {
      // Some older engines choke on the option itself -- fall through to
      // the <img>-based path below.
    }
  }
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read image')); };
    img.src = url;
  });
}

// Downscales to a 2000px long edge and re-encodes as JPEG at 85% quality --
// sharp at any size the app ever displays (including the full-screen
// lightbox), while cutting typical phone-camera file size by roughly 10x so
// uploading many photos in parallel actually succeeds instead of timing out.
export async function resizeImageForUpload(file, maxDimension = 2000, quality = 0.85) {
  const source = await decodeWithOrientation(file);
  let width = source.width;
  let height = source.height;
  if (width > maxDimension || height > maxDimension) {
    if (width > height) {
      height = Math.round((height / width) * maxDimension);
      width = maxDimension;
    } else {
      width = Math.round((width / height) * maxDimension);
      height = maxDimension;
    }
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d').drawImage(source, 0, 0, width, height);
  if (typeof source.close === 'function') source.close(); // release ImageBitmap memory
  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Could not process image'))),
      'image/jpeg',
      quality
    );
  });
  return new File([blob], 'photo.jpg', { type: 'image/jpeg' });
}

// Card thumbnail --------------------------------------------------------------
// The listing cards show a small 4:3 picture (about 320x240, up to ~400px wide
// on phones). Handing the browser the full 2000px photo and letting it shrink
// it ~6x gives soft, noisy cards, and cutting the exact middle of a tall phone
// photo often chops the car. So at upload time we also make a purpose-built
// card copy: cropped around the detail (see smartCrop.js), shrunk in steps and
// lightly sharpened. 800x600 keeps it crisp on 2x/3x phone screens.
const THUMB_W = 800;
const THUMB_H = 600;

function drawScaled(source, sx, sy, sw, sh, dw, dh) {
  // Halve repeatedly until within 2x of the target: far better quality than one big jump.
  let canvas = document.createElement('canvas');
  canvas.width = Math.round(sw);
  canvas.height = Math.round(sh);
  let ctx = canvas.getContext('2d');
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  while (canvas.width / 2 >= dw && canvas.height / 2 >= dh) {
    const next = document.createElement('canvas');
    next.width = Math.round(canvas.width / 2);
    next.height = Math.round(canvas.height / 2);
    const nctx = next.getContext('2d');
    nctx.imageSmoothingQuality = 'high';
    nctx.drawImage(canvas, 0, 0, next.width, next.height);
    canvas = next;
  }
  const out = document.createElement('canvas');
  out.width = dw;
  out.height = dh;
  const octx = out.getContext('2d');
  octx.imageSmoothingQuality = 'high';
  octx.drawImage(canvas, 0, 0, dw, dh);
  return out;
}

function sharpen(canvas, amount = 0.3) {
  const ctx = canvas.getContext('2d');
  const { width: w, height: h } = canvas;
  const src = ctx.getImageData(0, 0, w, h);
  const dst = ctx.createImageData(w, h);
  const a = src.data, b = dst.data;
  const k = amount;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const up = (Math.max(0, y - 1) * w + x) * 4, dn = (Math.min(h - 1, y + 1) * w + x) * 4;
      const lf = (y * w + Math.max(0, x - 1)) * 4, rt = (y * w + Math.min(w - 1, x + 1)) * 4;
      for (let c = 0; c < 3; c++) {
        const v = a[i + c] * (1 + 4 * k) - k * (a[up + c] + a[dn + c] + a[lf + c] + a[rt + c]);
        b[i + c] = v < 0 ? 0 : v > 255 ? 255 : v;
      }
      b[i + 3] = 255;
    }
  }
  ctx.putImageData(dst, 0, 0);
}

// Gallery copy -----------------------------------------------------------------
// The big photo on the ad page is shown ~700px wide. Letting the browser shrink the
// 2000px original ~3x leaves it slightly soft, so we also keep a sharpened 1400px
// copy (uncropped) for the page itself; the full-screen viewer still opens the
// original. Photos already <= 1500px need no extra copy.
const GALLERY_MAX = 1400;

export async function makeGalleryCopy(file) {
  const source = await decodeWithOrientation(file);
  const sw = source.width;
  const sh = source.height;
  if (Math.max(sw, sh) <= GALLERY_MAX * 1.07) {
    if (typeof source.close === 'function') source.close();
    return null;
  }
  const k = GALLERY_MAX / Math.max(sw, sh);
  const dw = Math.round(sw * k);
  const dh = Math.round(sh * k);
  const canvas = drawScaled(source, 0, 0, sw, sh, dw, dh);
  if (typeof source.close === 'function') source.close();
  sharpen(canvas, 0.3);
  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Could not process gallery copy'))),
      'image/jpeg',
      0.84
    );
  });
  return new File([blob], 'gallery.jpg', { type: 'image/jpeg' });
}

// Exact-size copies for the big photo ---------------------------------------------
// Thin detail (stitching, panel lines) turns into jagged dashes when the browser shrinks a
// big image a second time (e.g. our 1400px copy down to the ~700px the page shows). So we
// also keep copies made at the sizes the page really displays: 700 px wide (normal desktop
// screens) and 1000 px wide (in-between phones). The page lists them in a srcset and the
// browser picks the closest, so it never has to shrink much. Keyed by width in pixels.
const GALLERY_WIDTHS = [700, 1000];

export async function makeGallerySizes(file) {
  const source = await decodeWithOrientation(file);
  const sw = source.width;
  const sh = source.height;
  const out = {};
  for (const w of GALLERY_WIDTHS) {
    if (sw <= w * 1.07) continue; // photo is already about that small: no extra copy
    const dh = Math.round(sh * (w / sw));
    const canvas = drawScaled(source, 0, 0, sw, sh, w, dh);
    sharpen(canvas, 0.5);
    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('Could not process gallery size'))),
        'image/jpeg',
        0.88
      );
    });
    out[w] = new File([blob], `gallery-${w}.jpg`, { type: 'image/jpeg' });
  }
  if (typeof source.close === 'function') source.close();
  return out;
}

// Builds the card copy from an already-resized upload (orientation is already
// baked in, and it is small, so decoding it again is cheap).
export async function makeCardThumbnail(file) {
  const source = await decodeWithOrientation(file);
  const sw = source.width;
  const sh = source.height;
  // small proxy for the crop-picking maths
  const k = Math.min(1, PROXY_MAX / Math.max(sw, sh));
  const pw = Math.max(1, Math.round(sw * k));
  const ph = Math.max(1, Math.round(sh * k));
  const proxy = document.createElement('canvas');
  proxy.width = pw;
  proxy.height = ph;
  const pctx = proxy.getContext('2d', { willReadFrequently: true });
  pctx.drawImage(source, 0, 0, pw, ph);
  const win = pickCropWindow(pctx.getImageData(0, 0, pw, ph).data, pw, ph, CARD_ASPECT);
  const canvas = drawScaled(source, win.x * sw, win.y * sh, win.w * sw, win.h * sh, THUMB_W, THUMB_H);
  if (typeof source.close === 'function') source.close();
  sharpen(canvas, 0.3);
  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Could not process thumbnail'))),
      'image/jpeg',
      0.84
    );
  });
  return new File([blob], 'card.jpg', { type: 'image/jpeg' });
}

// Resizes and uploads every photo in photoList (each { file: File }), plus a
// card-sized copy and a sharpened gallery copy of each. Returns { urls, thumbs, larges, sizes }:
// thumbs / larges map each full photo URL to its card / 1400px gallery copy; sizes maps it to
// { 700: url, 1000: url } exact-size copies. A failed copy is
// skipped on purpose (the page then falls back to the full photo); a failed photo still
// throws, as below.
// Throws with a specific message if any upload fails, rather than silently
// returning a partial list -- callers should let that error surface to the
// user instead of saving a listing with fewer photos than they chose.
export async function uploadPhotosWithThumbs(photoList) {
  const results = await Promise.all(
    photoList.map(async (p) => {
      try {
        const resized = await resizeImageForUpload(p.file);
        const thumbPromise = makeCardThumbnail(resized)
          .then((t) => api.integrations.Core.UploadFile({ file: t }))
          .then((r) => r.file_url)
          .catch(() => null);
        const largePromise = makeGalleryCopy(resized)
          .then((g) => (g ? api.integrations.Core.UploadFile({ file: g }) : null))
          .then((r) => (r ? r.file_url : null))
          .catch(() => null);
        const sizesPromise = makeGallerySizes(resized)
          .then(async (files) => {
            const entries = await Promise.all(
              Object.entries(files).map(async ([w, f]) => [w, (await api.integrations.Core.UploadFile({ file: f })).file_url])
            );
            return Object.fromEntries(entries);
          })
          .catch(() => ({}));
        const [result, thumbUrl, largeUrl, sizeUrls] = await Promise.all([
          api.integrations.Core.UploadFile({ file: resized }),
          thumbPromise,
          largePromise,
          sizesPromise,
        ]);
        return { url: result.file_url, thumbUrl, largeUrl, sizeUrls };
      } catch (err) {
        return { error: err?.message || 'Upload failed' };
      }
    })
  );
  const failedCount = results.filter((r) => r.error).length;
  if (failedCount > 0) {
    throw new Error(
      failedCount === photoList.length
        ? 'All photos failed to upload. Please check your connection and try again.'
        : `${failedCount} of ${photoList.length} photos failed to upload. Please try again.`
    );
  }
  const thumbs = {};
  const larges = {};
  const sizes = {};
  results.forEach((r) => {
    if (r.thumbUrl) thumbs[r.url] = r.thumbUrl;
    if (r.largeUrl) larges[r.url] = r.largeUrl;
    if (r.sizeUrls && Object.keys(r.sizeUrls).length) sizes[r.url] = r.sizeUrls;
  });
  return { urls: results.map((r) => r.url), thumbs, larges, sizes };
}

// Original helper, kept for any caller that only wants the photo URLs.
export async function uploadPhotos(photoList) {
  return (await uploadPhotosWithThumbs(photoList)).urls;
}

// The card copy for an ad's first photo, or null for ads made before card
// copies existed (the card then shows the full photo).
export function cardThumbFor(ad) {
  const first = ad?.photos?.[0];
  return (first && ad?.photoThumbs?.[first]) || null;
}
