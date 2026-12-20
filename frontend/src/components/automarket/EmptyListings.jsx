import React from 'react';
import { Link } from 'react-router-dom';
import { FREE_LISTINGS } from '@/lib/freeListings';

// Shown on a category page when there is nothing to list (instead of a "No ... found" message).
//   label  = what the page lists, lowercase plural ("trailers")
//   hasAny = true when the category has ads but the person's search/filters hide them all
export default function EmptyListings({ label, hasAny = false }) {
  return (
    <div className="text-center py-16 px-4 col-span-2">
      {hasAny ? (
        <>
          <p className="text-lg font-semibold text-foreground">Try widening your search</p>
          <p className="text-sm text-muted-foreground mt-1">Change or clear a filter to see more {label}. New ads are added often.</p>
        </>
      ) : (
        <>
          <p className="text-lg font-semibold text-foreground">New ads are coming soon</p>
          <p className="text-sm text-muted-foreground mt-1">Have {label} to sell? {FREE_LISTINGS ? 'Place your ad for free.' : 'Place your ad today.'}</p>
          <Link to="/place-ad" className="inline-block mt-4 bg-primary text-primary-foreground text-sm font-semibold px-5 py-2.5 rounded-lg hover:opacity-90 transition-opacity">Place an ad</Link>
        </>
      )}
    </div>
  );
}
