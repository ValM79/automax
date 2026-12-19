import React from 'react';
import { Skeleton } from '@/components/ui/skeleton';

// Placeholder rows shown while a category page's ads are still loading, so people never see an empty-looking
// page (or a "No ... found" message) for the few seconds before the ads arrive.
export default function ListingsLoading({ count = 4 }) {
  return (
    <div className="flex flex-col gap-4" aria-busy="true" aria-label="Loading ads">
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} className="flex bg-card border border-border rounded-xl overflow-hidden">
          <Skeleton className="w-40 sm:w-72 h-32 sm:h-48 rounded-none flex-shrink-0" />
          <div className="flex-1 p-4 flex flex-col gap-3">
            <Skeleton className="h-3 w-20" />
            <Skeleton className="h-5 w-3/5" />
            <Skeleton className="h-3 w-4/5" />
            <Skeleton className="h-6 w-24 mt-auto" />
          </div>
        </div>
      ))}
    </div>
  );
}
