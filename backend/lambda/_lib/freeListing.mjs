// Free launch offer: while FREE_LISTINGS is true, an ad can be made live without paying (publishFreeAd). The paid packages, Stripe
// checkout and Apple purchase code are all still in place; set this to false and deploy to turn paid listings back on.
//
// This server copy is the one that counts: the browser only says which ad, never how long it runs or how many photos it may have.
// Keep FREE_LISTINGS in step with frontend/src/lib/freeListings.js.
export const FREE_LISTINGS = true;

const DAY_MS = 24 * 60 * 60 * 1000;

// How long a free ad runs. User decision 2026-12-26: 62 days, and then it is renewed automatically, free, and moved back to the top of
// the lists (lambda/adLifecycle does that; lambda/adExpiryNotice emails the seller a few days before). This replaced the "no time limit"
// of 2026-12-20, under which ads carried NO_LIMIT_DAYS (10 years); hasNoEnd still recognises that value.
// Ads that existed on the day of the change were given 62 more days by backend/scripts/set-62-days.mjs.
// Keep in step with frontend/src/lib/freeListings.js.
export const FREE_PACKAGE_NAME = 'Free';
export const NO_LIMIT_DAYS = 3650;
export const FREE_ADS_HAVE_NO_END = false;
export const FREE_PERIOD_DAYS = 62;
export const FREE_AUTO_RENEW = true;
export const FREE_LISTING_DAYS = FREE_ADS_HAVE_NO_END ? NO_LIMIT_DAYS : FREE_PERIOD_DAYS;
export const hasNoEnd = (days) => Number(days) >= NO_LIMIT_DAYS;
// True for an ad that the daily job renews by itself. Only free ads, and only while ads are free: a paid ad still ends when its time is up.
export const autoRenews = (ad) => FREE_LISTINGS && FREE_AUTO_RENEW && ad?.packageName === FREE_PACKAGE_NAME;

// Live free ads one account may have at a time. No limit for now (user decision 2026-11-10); to bring a cap back, set these to numbers
// (they were 3 for private sellers and 20 for business accounts) and keep freeLimitText in frontend/src/lib/freeListings.js in step.
export const FREE_LIMIT_PRIVATE = Infinity;
export const FREE_LIMIT_BUSINESS = Infinity;
const BUSINESS_TYPES = ['trader', 'dealership', 'dealer'];
export const freeLimitFor = (sellerType) => (BUSINESS_TYPES.includes(sellerType) ? FREE_LIMIT_BUSINESS : FREE_LIMIT_PRIVATE);

// True while a free ad is live: active, and its period (counted from created_date) has not run out.
export const isLiveFreeAd = (ad, now = Date.now()) => !!ad
  && ad.status === 'active'
  && ad.packageName === FREE_PACKAGE_NAME
  && Date.parse(ad.created_date) + Number(ad.listingDays) * DAY_MS > now;
