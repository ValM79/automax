// One-off: give every EXISTING ad a card-sized photo copy (smart-cropped 800x600,
// sharpened) like new ads now get at upload time. Run by hand:
//
//   cd backend/scripts && npm install
//   node backfill-card-thumbs.mjs            # DRY RUN: writes previews to ./thumb-preview, changes nothing in AWS
//   node backfill-card-thumbs.mjs --apply    # uploads the copies to S3 and sets photoThumbs on each ad
//
// Safe to re-run: photos that already have a copy are skipped, and the ad update only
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

const items = [];
let startKey;
do {
  const r = await ddb.send(new ScanCommand({ TableName: TABLE, ExclusiveStartKey: startKey }));
  items.push(...(r.Items || []));
  startKey = r.LastEvaluatedKey;
} while (startKey);

console.log(`${items.length} ads in ${TABLE}. Mode: ${APPLY ? 'APPLY (writes to S3 + DynamoDB)' : 'DRY RUN (local previews only)'}`);
fs.mkdirSync(OUT, { recursive: true });

let made = 0, skipped = 0, failed = 0, adsUpdated = 0;
for (const ad of items) {
  const photos = Array.isArray(ad.photos) ? ad.photos.filter((u) => typeof u === 'string') : [];
  if (photos.length === 0) continue;
  const thumbs = { ...(ad.photoThumbs || {}) };
  let changed = false;
  for (const url of photos) {
    if (thumbs[url]) { skipped++; continue; }
    if (!url.startsWith(CDN + 'ads/')) { skipped++; continue; } // not one of ours
    const key = url.slice(CDN.length);
    const thumbKey = key.replace(/\.[^./]+$/, '') + '_card.jpg';
    try {
      const out = await makeThumb(await download(key));
      fs.writeFileSync(path.join(OUT, `${ad.id.slice(0, 8)}_${path.basename(thumbKey)}`), out);
      if (APPLY) {
        await s3.send(new PutObjectCommand({
          Bucket: BUCKET, Key: thumbKey, Body: out, ContentType: 'image/jpeg',
          CacheControl: 'public, max-age=31536000, immutable',
        }));
      }
      thumbs[url] = CDN + thumbKey;
      changed = true;
      made++;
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
        UpdateExpression: 'SET photoThumbs = :t',
        ConditionExpression: 'attribute_exists(id) AND photos = :p',
        ExpressionAttributeValues: { ':t': thumbs, ':p': ad.photos },
      }));
      adsUpdated++;
    } catch (err) {
      failed++;
      console.warn(`  could not update ad ${ad.id} (${err.name}) - it changed while running; re-run to retry`);
    }
  }
  console.log(`${ad.id.slice(0, 8)}  ${String(ad.title || '').slice(0, 40).padEnd(40)}  photos ${photos.length}  new copies ${changed ? Object.keys(thumbs).length - Object.keys(ad.photoThumbs || {}).length : 0}`);
}
console.log(`\nDone. copies made: ${made}, skipped: ${skipped}, failed: ${failed}${APPLY ? `, ads updated: ${adsUpdated}` : ' (dry run - nothing written to AWS)'}`);
console.log(`Previews saved in ${OUT}`);
