// One-off: give every EXISTING live ad "no time limit" (listingDays = 3650, the NO_LIMIT_DAYS value in
// backend/lambda/_lib/freeListing.mjs), so the ads placed before 2026-12-20 stop counting down to their 60-day end.
// (New ads get this value automatically once the backend change is deployed.)
//
//   cd backend/scripts && npm install
//   node set-no-ad-expiry.mjs            # DRY RUN: lists what would change, writes nothing
//   node set-no-ad-expiry.mjs --apply    # sets listingDays on those ads
//
// Touches only ads that are 'active' or 'sold' with a Free package and a shorter listingDays; each update checks the
// value is still what it was when read. Safe to re-run. To undo later: set listingDays back to 60 on those ads (and think about
// ads older than 60 days: they would expire at the next daily lifecycle run).
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

const APPLY = process.argv.includes('--apply');
const TABLE = 'Automax-UserAd';
const NO_LIMIT_DAYS = 3650;
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'eu-west-1' }));

let key, seen = 0, changed = 0;
do {
  const page = await ddb.send(new ScanCommand({ TableName: TABLE, ExclusiveStartKey: key, ProjectionExpression: 'id, title, #s, packageName, listingDays, created_date', ExpressionAttributeNames: { '#s': 'status' } }));
  for (const ad of page.Items || []) {
    seen++;
    if (!['active', 'sold'].includes(ad.status) || ad.packageName !== 'Free') continue;
    if (!Number.isFinite(Number(ad.listingDays)) || Number(ad.listingDays) >= NO_LIMIT_DAYS) continue;
    console.log(`${APPLY ? 'SET' : 'would set'} ${ad.id}  ${ad.status}  ${ad.listingDays} -> ${NO_LIMIT_DAYS}  ${ad.title}`);
    if (APPLY) {
      await ddb.send(new UpdateCommand({
        TableName: TABLE, Key: { id: ad.id },
        UpdateExpression: 'SET listingDays = :n', ConditionExpression: 'listingDays = :old AND packageName = :free',
        ExpressionAttributeValues: { ':n': NO_LIMIT_DAYS, ':old': ad.listingDays, ':free': 'Free' },
      }));
    }
    changed++;
  }
  key = page.LastEvaluatedKey;
} while (key);
console.log(`${seen} ads read, ${changed} ${APPLY ? 'updated' : 'would be updated (dry run, nothing written)'}`);
