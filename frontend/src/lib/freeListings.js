// Free launch offer: while this is true, Place Ad and "Upload your Ad" make the ad live without payment (the server function
// publishFreeAd does it and enforces the limits). The paid packages, Stripe checkout and iPhone purchase code are all still in
// place; set this to false, set FREE_LISTINGS to false in backend/lambda/_lib/freeListing.mjs, and deploy to bring payments back.
export const FREE_LISTINGS = true;

// No time limit on free ads for now (user decision 2026-12-20; see the long note in backend/lambda/_lib/freeListing.mjs). A "no end" ad
// carries NO_LIMIT_DAYS (10 years) as its listingDays, and screens show that as "no time limit". To bring the 60-day limit back, set
// FREE_ADS_HAVE_NO_END to false here AND in the backend file, and deploy both.
export const NO_LIMIT_DAYS = 3650;
export const FREE_ADS_HAVE_NO_END = true;
export const hasNoEnd = (days) => Number(days) >= NO_LIMIT_DAYS;
export const listingLengthText = (days) => (hasNoEnd(days) ? 'No time limit' : `${days} day listing`);

// The "package" a free ad uses: no time limit (or 60 days when FREE_ADS_HAVE_NO_END is false), up to 12 photos, no bumps or spotlight.
// The length and photo count shown here are display only; the server (FREE_LISTING_DAYS in backend/lambda/_lib/freeListing.mjs) decides
// what is saved.
export const FREE_PACKAGE = { name: 'Free', price: 'Free', listingDays: FREE_ADS_HAVE_NO_END ? NO_LIMIT_DAYS : 60, maxPhotos: 12, bumps: 0, bumpIntervalWeeks: null, spotlightDays: 0 };

// Live free ads one account may have: matches freeLimitFor in backend/lambda/_lib/freeListing.mjs (shown in the card text only).
// null = no limit (user decision 2026-11-10); it was 3 for private sellers and 20 for business accounts.
export const freeLimitText = (sellerType) => null;
