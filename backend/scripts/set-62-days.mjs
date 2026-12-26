// One-off: put every EXISTING free ad on the 62-day rule, counted from the ad's own date, so each one renews when its own 62 days are up
// (user decision 2026-12-26). Replaces the first version of this script, which had given every ad 62 days from the day of the change and
// so would have renewed them all together. An ad already past 62 days is renewed by the next daily run of lambda/adLifecycle.
//
//   cd backend/scripts && npm install
//   node set-62-days.mjs            # DRY RUN: lists what would change, writes nothing
//   node set-62-days.mjs --apply    # sets listingDays on those ads
//
// Touches only 'active' or 'sold' ads with a Free package and more than 62 listing days; each update checks the value is still what was
// read. Safe to re-run. The ad's date, and so its place in the lists, does not change.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

const APPLY = process.argv.includes('--apply');
const TABLE = 'Automax-UserAd';
const PERIOD = 62;
const DAY_MS = 24 * 60 * 60 * 1000;
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'eu-west-1' }));

let key, seen = 0, changed = 0;
const renewals = new Map(); // day -> how many ads renew that day
do {
  const page = await ddb.send(new ScanCommand({ TableName: TABLE, ExclusiveStartKey: key, ProjectionExpression: 'id, title, #s, packageName, listingDays, created_date', ExpressionAttributeNames: { '#s': 'status' } }));
  for (const ad of page.Items || []) {
    seen++;
    if (!['active', 'sold'].includes(ad.status) || ad.packageName !== 'Free' || !(Number(ad.listingDays) > PERIOD)) continue;
    const listed = Date.parse(ad.created_date);
    if (!Number.isFinite(listed)) { console.log(`SKIPPED (no date) ${ad.id} ${ad.title}`); continue; }
    const age = Math.floor((Date.now() - listed) / DAY_MS);
    // the daily job runs at 03:30 UTC and renews an ad in its last day
    let run = new Date(listed + (PERIOD - 1) * DAY_MS);
    const at = new Date(Date.UTC(run.getUTCFullYear(), run.getUTCMonth(), run.getUTCDate(), 3, 30));
    if (at < run) at.setUTCDate(at.getUTCDate() + 1);
    const day = at.getTime() < Date.now() ? 'next run' : at.toISOString().slice(0, 10);
    if (ad.status === 'active') renewals.set(day, (renewals.get(day) || 0) + 1);
    console.log(`${APPLY ? 'SET' : 'would set'} ${ad.id}  ${ad.status}  ${age} days old: ${ad.listingDays} -> ${PERIOD}  renews ${day}  ${ad.title}`);
    if (APPLY) {
      await ddb.send(new UpdateCommand({
        TableName: TABLE, Key: { id: ad.id },
        UpdateExpression: 'SET listingDays = :n', ConditionExpression: 'listingDays = :old AND packageName = :free',
        ExpressionAttributeValues: { ':n': PERIOD, ':old': ad.listingDays, ':free': 'Free' },
      }));
    }
    changed++;
  }
  key = page.LastEvaluatedKey;
} while (key);
console.log('\nActive ads renewing, by date:');
for (const [day, n] of [...renewals].sort()) console.log(`  ${day}: ${n}`);
console.log(`${seen} ads read, ${changed} ${APPLY ? 'updated' : 'would be updated (dry run, nothing written)'}`);
