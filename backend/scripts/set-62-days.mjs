// One-off: give every EXISTING free ad 62 days from today, replacing the "no time limit" value (3650) they were given on 2026-12-20.
// After those 62 days the daily job (lambda/adLifecycle) renews them like any other free ad. The ad's date, and so its place in the
// lists, does not change. Run it after the backend with the 62-day rule is deployed.
//
//   cd backend/scripts && npm install
//   node set-62-days.mjs            # DRY RUN: lists what would change, writes nothing
//   node set-62-days.mjs --apply    # sets listingDays on those ads
//
// Touches only 'active' or 'sold' ads with a Free package and the 3650 value; each update checks the value is still that. Safe to re-run.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

const APPLY = process.argv.includes('--apply');
const TABLE = 'Automax-UserAd';
const NO_LIMIT_DAYS = 3650;
const DAYS_LEFT = 62;
const DAY_MS = 24 * 60 * 60 * 1000;
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'eu-west-1' }));

let key, seen = 0, changed = 0;
do {
  const page = await ddb.send(new ScanCommand({ TableName: TABLE, ExclusiveStartKey: key, ProjectionExpression: 'id, title, #s, packageName, listingDays, created_date, created_by_id', ExpressionAttributeNames: { '#s': 'status' } }));
  for (const ad of page.Items || []) {
    seen++;
    if (!['active', 'sold'].includes(ad.status) || ad.packageName !== 'Free' || Number(ad.listingDays) < NO_LIMIT_DAYS) continue;
    const age = Math.floor((Date.now() - Date.parse(ad.created_date)) / DAY_MS);
    if (!Number.isFinite(age)) { console.log(`SKIPPED (no date) ${ad.id} ${ad.title}`); continue; }
    const days = age + DAYS_LEFT;
    const who = ad.created_by_id === 'automax-system' ? 'AutoMax listing' : 'member';
    console.log(`${APPLY ? 'SET' : 'would set'} ${ad.id}  ${ad.status}  ${who}  ${age} days old: ${ad.listingDays} -> ${days}  ${ad.title}`);
    if (APPLY) {
      await ddb.send(new UpdateCommand({
        TableName: TABLE, Key: { id: ad.id },
        UpdateExpression: 'SET listingDays = :n', ConditionExpression: 'listingDays = :old AND packageName = :free',
        ExpressionAttributeValues: { ':n': days, ':old': ad.listingDays, ':free': 'Free' },
      }));
    }
    changed++;
  }
  key = page.LastEvaluatedKey;
} while (key);
console.log(`${seen} ads read, ${changed} ${APPLY ? 'updated' : 'would be updated (dry run, nothing written)'}`);
