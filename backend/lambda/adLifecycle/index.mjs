// Scheduled (EventBridge, daily). Three sweeps over the UserAd table:
//
// 1. Abandoned drafts: ads saved as 'pending' before checkout and never paid for
//    (still 'pending', or flipped to 'expired' by stripeWebhook when the Stripe
//    session lapsed) are deleted after ABANDONED_AD_MAX_AGE_DAYS. Every
//    activation path (Stripe webhook, Apple verify) stamps packageName, so an ad
//    without one was never paid.
// 2. Free-ad renewal: a live free ad that would run out before the next daily run is renewed: a new period starts now,
//    and because every list is newest first it moves back to the top. This repeats until the seller marks it sold or removes it.
// 3. Paid-period expiry: 'active' ads past created_date + listingDays are marked
//    'expired', so My Ads shows the right badge and Renew button. The public
//    listings already hide them client-side; this just makes the data agree.
//    Ads without listingDays (seeded/legacy) are never touched.
//
// Scan rather than a GSI query: byStatusSubsection is sparse (items missing
// `subsection` aren't indexed) and this table is small, so a daily scan is both
// cheap and complete.
import { DeleteCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ddb, TABLES } from '../_lib/common.mjs';
import { autoRenews, FREE_LISTING_DAYS } from '../_lib/freeListing.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_AGE_DAYS = parseInt(process.env.ABANDONED_AD_MAX_AGE_DAYS || '7', 10);

async function scanAll(params, onItem) {
  let lastKey;
  do {
    const res = await ddb.send(new ScanCommand({ TableName: TABLES.UserAd, ...params, ExclusiveStartKey: lastKey }));
    for (const item of res.Items || []) await onItem(item);
    lastKey = res.LastEvaluatedKey;
  } while (lastKey);
}

async function deleteAbandoned(now) {
  const cutoffIso = new Date(now - MAX_AGE_DAYS * DAY_MS).toISOString();
  let deleted = 0;
  await scanAll(
    {
      FilterExpression:
        '#status IN (:pending, :expired) AND attribute_not_exists(packageName) AND created_date < :cutoff',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':pending': 'pending', ':expired': 'expired', ':cutoff': cutoffIso },
      ProjectionExpression: 'id',
    },
    async (item) => {
      try {
        // Re-check at delete time so an ad activated by a late webhook after the
        // scan is never removed.
        await ddb.send(
          new DeleteCommand({
            TableName: TABLES.UserAd,
            Key: { id: item.id },
            ConditionExpression: '#status IN (:pending, :expired) AND attribute_not_exists(packageName)',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: { ':pending': 'pending', ':expired': 'expired' },
          })
        );
        deleted++;
      } catch (err) {
        if (err.name !== 'ConditionalCheckFailedException') throw err;
      }
    }
  );
  return deleted;
}

// True when the daily job should renew this ad now: it renews by itself and its period ends before the next run (or already has).
export function dueForRenewal(ad, now = Date.now()) {
  if (ad.status !== 'active' || !autoRenews(ad)) return false;
  const endsAt = Date.parse(ad.created_date) + Number(ad.listingDays) * DAY_MS;
  return Number.isFinite(endsAt) && endsAt <= now + DAY_MS;
}

async function renewFreeAds(now) {
  let renewed = 0;
  await scanAll(
    {
      FilterExpression: '#status = :active AND attribute_exists(listingDays) AND attribute_exists(created_date)',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':active': 'active' },
      ProjectionExpression: 'id, #status, packageName, created_date, listingDays',
    },
    async (item) => {
      if (!dueForRenewal(item, now)) return;
      try {
        await ddb.send(
          new UpdateCommand({
            TableName: TABLES.UserAd,
            Key: { id: item.id },
            // not if the seller sold it or renewed it since the scan
            ConditionExpression: '#status = :active AND created_date = :old',
            // every right-hand side sees the values from before this update, so originalCreatedDate keeps the old date
            UpdateExpression:
              'SET created_date = :now, listingDays = :days, originalCreatedDate = if_not_exists(originalCreatedDate, created_date), renewCount = if_not_exists(renewCount, :zero) + :one',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: { ':active': 'active', ':old': item.created_date, ':now': new Date(now).toISOString(), ':days': FREE_LISTING_DAYS, ':zero': 0, ':one': 1 },
          })
        );
        renewed++;
      } catch (err) {
        if (err.name !== 'ConditionalCheckFailedException') throw err;
      }
    }
  );
  return renewed;
}

async function expirePaidAds(now) {
  let expired = 0;
  await scanAll(
    {
      FilterExpression: '#status = :active AND attribute_exists(listingDays) AND attribute_exists(created_date)',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':active': 'active' },
      ProjectionExpression: 'id, created_date, listingDays, packageName',
    },
    async (item) => {
      if (autoRenews(item)) return; // renewed above, never expired
      const expiresAt = Date.parse(item.created_date) + Number(item.listingDays) * DAY_MS;
      if (!Number.isFinite(expiresAt) || expiresAt >= now) return;
      try {
        await ddb.send(
          new UpdateCommand({
            TableName: TABLES.UserAd,
            Key: { id: item.id },
            ConditionExpression: '#status = :active',
            UpdateExpression: 'SET #status = :expired',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: { ':active': 'active', ':expired': 'expired' },
          })
        );
        expired++;
      } catch (err) {
        if (err.name !== 'ConditionalCheckFailedException') throw err;
      }
    }
  );
  return expired;
}

export const handler = async () => {
  const now = Date.now();
  const deleted = await deleteAbandoned(now);
  const renewed = await renewFreeAds(now);
  const expired = await expirePaidAds(now);
  console.log(`Ad lifecycle: deleted ${deleted} abandoned unpaid ad(s) older than ${MAX_AGE_DAYS}d, renewed ${renewed} free ad(s), marked ${expired} paid ad(s) expired`);
  return { deleted, renewed, expired };
};
