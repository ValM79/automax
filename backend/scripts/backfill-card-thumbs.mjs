// One-off: give every EXISTING ad the extra photo copies new ads get at upload time:
//   - card copy   (smart-cropped 800x600, sharpened)      -> ad.photoThumbs  (key <photo>_card.jpg)
//   - gallery copy (uncropped, 1400px long edge, sharpened) -> ad.photoLarge   (key <photo>_lg.jpg)
//   - exact-size copies, 700 and 1000 px wide, sharpened   -> ad.photoSizes   (keys <photo>_700.jpg, _1000.jpg)
// Run by hand:
//
//   cd backend/scripts && npm install
//   node backfill-card-thumbs.mjs            # DRY RUN: writes previews to ./thumb-preview, changes nothing in AWS
//   node backfill-card-thumbs.mjs --apply    # uploads the copies to S3 and sets photoThumbs on each ad
//
// Safe to re-run: photos that already have a given copy are skipped, and the ad update only
// succeeds if the ad's photo list has not changed since it was read.
import { S3Client, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import sharp from 'sharp';
import fs from 'node:fs';
import path from 'node:path';
import { pickCropWindow, CARD_ASPECT, PROXY_MAX } from '../../frontend/src/lib/smartCrop.js';

const APPLY = process.argv.includes('--apply');
const REGION = 'eu-west-1';
const TABLE = 'Automax-UserAd';
const BUCKET = 'automax-photos-620893829175-eu-west-1';
const CDN = 'https://d2c6stukmp31m1.cloudfront.net/';
const OUT = path.resolve('thumb-preview');
const W = 800, H = 600;
const LARGE_MAX = 1400;
const SIZE_WIDTHS = [700, 1000];
// Same 3x3 sharpen (strength 0.5) the website's uploader applies to new ads, so old and new look alike.
const SHARPEN_KERNEL = { width: 3, height: 3, kernel: [0, -0.5, 0, -0.5, 3, -0.5, 0, -0.5, 0], scale: 1, offset: 0 };

const s3 = new S3Client({ region: REGION });
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));

async function download(key) {
  const r = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  return Buffer.from(await r.Body.transformToByteArray());
}

async function makeThumb(buf) {
  const base = sharp(buf, { failOn: 'none' }).rotate(); // apply EXIF orientation
  const meta = await base.clone().toBuffer({ resolveWithObject: true });
  const full = sharp(meta.data);
  const { width, height } = await full.metadata();
  const k = Math.min(1, PROXY_MAX / Math.max(width, height));
  const pw = Math.max(1, Math.round(width * k)), ph = Math.max(1, Math.round(height * k));
  const proxy = await sharp(meta.data).resize(pw, ph).ensureAlpha().raw().toBuffer();
  const win = pickCropWindow(proxy, pw, ph, CARD_ASPECT);
  const left = Math.round(win.x * width), top = Math.round(win.y * height);
  const cw = Math.min(width - left, Math.round(win.w * width)), ch = Math.min(height - top, Math.round(win.h * height));
  return sharp(meta.data)
    .extract({ left, top, width: cw, height: ch })
    .resize(W, H, { kernel: 'lanczos3' })
    .sharpen({ sigma: 0.7, m1: 0.6, m2: 0.6 })
    .jpeg({ quality: 84, mozjpeg: true })
    .toBuffer();
}

async function makeLarge(buf) {
  const base = sharp(buf, { failOn: 'none' }).rotate();
  const meta = await base.clone().toBuffer({ resolveWithObject: true });
  const { width, height } = await sharp(meta.data).metadata();
  if (Math.max(width, height) <= LARGE_MAX * 1.07) return null; // already small enough: no extra copy
  return sharp(meta.data)
    .resize(LARGE_MAX, LARGE_MAX, { fit: 'inside', withoutEnlargement: true, kernel: 'lanczos3' })
    .sharpen({ sigma: 0.7, m1: 0.6, m2: 0.6 })
    .jpeg({ quality: 84, mozjpeg: true })
    .toBuffer();
}

// Exact-size copies: made straight from the original with a Lanczos shrink and the same
// sharpening as the uploader, so thin lines (stitching, panel gaps) stay continuous on the page.
async function makeSizes(buf) {
  const base = await sharp(buf, { failOn: 'none' }).rotate().toBuffer();
  const { width } = await sharp(base).metadata();
  const out = {};
  for (const w of SIZE_WIDTHS) {
    if (width <= w * 1.07) continue;
    out[w] = await sharp(base)
      .resize({ width: w, kernel: 'lanczos3' })
      .convolve(SHARPEN_KERNEL)
      .jpeg({ quality: 88, mozjpeg: true })
      .toBuffer();
  }
  return out;
}

const items = [];
let startKey;
do {
  const r = await ddb.send(new ScanCommand({ TableName: TABLE, ExclusiveStartKey: startKey }));
  items.push(...(r.Items || []));
  startKey = r.LastEvaluatedKey;
} while (startKey);

console.log(`${items.length} ads in ${TABLE}. Mode: ${APPLY ? 'APPLY (writes to S3 + DynamoDB)' : 'DRY RUN (local previews only)'}`);
fs.mkdirSync(OUT, { recursive: true });

let made = 0, madeLarge = 0, madeSizes = 0, skipped = 0, failed = 0, adsUpdated = 0;
const put = (key, body) => s3.send(new PutObjectCommand({
  Bucket: BUCKET, Key: key, Body: body, ContentType: 'image/jpeg',
  CacheControl: 'public, max-age=31536000, immutable',
}));
for (const ad of items) {
  const photos = Array.isArray(ad.photos) ? ad.photos.filter((u) => typeof u === 'string') : [];
  if (photos.length === 0) continue;
  const thumbs = { ...(ad.photoThumbs || {}) };
  const larges = { ...(ad.photoLarge || {}) };
  const sizes = { ...(ad.photoSizes || {}) };
  let changed = false;
  for (const url of photos) {
    if (!url.startsWith(CDN + 'ads/')) { skipped++; continue; } // not one of ours
    const needThumb = !thumbs[url];
    // A photo that was too small for a gallery copy is recorded as "" so it is not retried forever.
    const needLarge = larges[url] === undefined;
    // {} is stored for a photo too small for any exact-size copy, so it is not retried.
    const needSizes = sizes[url] === undefined;
    if (!needThumb && !needLarge && !needSizes) { skipped++; continue; }
    const key = url.slice(CDN.length);
    const stem = key.replace(/\.[^./]+$/, '');
    try {
      const buf = await download(key);
      if (needThumb) {
        const out = await makeThumb(buf);
        fs.writeFileSync(path.join(OUT, `${ad.id.slice(0, 8)}_${path.basename(stem)}_card.jpg`), out);
        if (APPLY) await put(stem + '_card.jpg', out);
        thumbs[url] = CDN + stem + '_card.jpg';
        made++;
        changed = true;
      }
      if (needSizes) {
        const made2 = await makeSizes(buf);
        const urls = {};
        for (const [w, out] of Object.entries(made2)) {
          fs.writeFileSync(path.join(OUT, `${ad.id.slice(0, 8)}_${path.basename(stem)}_${w}.jpg`), out);
          if (APPLY) await put(`${stem}_${w}.jpg`, out);
          urls[w] = `${CDN}${stem}_${w}.jpg`;
          madeSizes++;
        }
        sizes[url] = urls;
        changed = true;
      }
      if (needLarge) {
        const out = await makeLarge(buf);
        if (out) {
          fs.writeFileSync(path.join(OUT, `${ad.id.slice(0, 8)}_${path.basename(stem)}_lg.jpg`), out);
          if (APPLY) await put(stem + '_lg.jpg', out);
          larges[url] = CDN + stem + '_lg.jpg';
          madeLarge++;
        } else {
          larges[url] = '';
        }
        changed = true;
      }
    } catch (err) {
      failed++;
      console.warn(`  FAILED ${key}: ${err.message}`);
    }
  }
  if (changed && APPLY) {
    try {
      await ddb.send(new UpdateCommand({
        TableName: TABLE,
        Key: { id: ad.id },
        UpdateExpression: 'SET photoThumbs = :t, photoLarge = :l, photoSizes = :z',
        ConditionExpression: 'attribute_exists(id) AND photos = :p',
        ExpressionAttributeValues: { ':t': thumbs, ':l': larges, ':z': sizes, ':p': ad.photos },
      }));
      adsUpdated++;
    } catch (err) {
      failed++;
      console.warn(`  could not update ad ${ad.id} (${err.name}) - it changed while running; re-run to retry`);
    }
  }
  console.log(`${ad.id.slice(0, 8)}  ${String(ad.title || '').slice(0, 40).padEnd(40)}  photos ${photos.length}  ${changed ? 'updated' : 'already complete'}`);
}
console.log(`\nDone. card copies: ${made}, gallery copies: ${madeLarge}, exact-size copies: ${madeSizes}, skipped: ${skipped}, failed: ${failed}${APPLY ? `, ads updated: ${adsUpdated}` : ' (dry run - nothing written to AWS)'}`);
console.log(`Previews saved in ${OUT}`);
