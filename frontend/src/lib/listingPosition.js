// Remembers where a person was in a listing page (which page of results, how far down) when they open an ad, and puts them back
// there when they come back with "Back to listings" or the browser's back button.
//
// - useListingPage(signature) replaces useState(1) for a listing page's current page number. `signature` should change whenever
//   the person filters or searches (JSON of the filters + search text).
// - ListingCard calls rememberListingPosition() when an ad is opened.
// The position is only restored when the list had NOT been filtered or searched (otherwise "page 3" would be a different list), only
// for the page that was left, only once, and only for a few minutes. Kept in sessionStorage, so it is gone when the tab closes.
import { useEffect, useRef, useState, useCallback } from 'react';
import { useLocation } from 'react-router-dom';

const RETURN_KEY = 'automax:listReturn';
const MAX_AGE_MS = 15 * 60 * 1000;
// Listing pages reset themselves to page 1 while they set up (their filter panels report "no filters" on first render). Resets in
// this window are ignored when a position is being restored.
const SETTLE_MS = 1500;

let current = null; // { key, page, pristine } of the listing page on screen now

function readReturn() {
  try {
    const raw = sessionStorage.getItem(RETURN_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

export function rememberListingPosition() {
  if (!current) return;
  try {
    sessionStorage.setItem(RETURN_KEY, JSON.stringify({ ...current, y: window.scrollY, ts: Date.now() }));
  } catch { /* storage full or blocked: the list just opens at the top, as before */ }
}

export function useListingPage(signature = '') {
  const { pathname, search } = useLocation();
  const key = pathname + search;
  const mountedAt = useRef(Date.now());
  const ret = useRef(null);
  if (ret.current === null) {
    const r = readReturn();
    ret.current = r && r.key === key && r.pristine && Date.now() - r.ts < MAX_AGE_MS ? r : false;
  }
  const [page, setPageState] = useState(() => (ret.current ? ret.current.page : 1));

  // The signature right after setup is the "no filters" baseline; any later change means the person filtered or searched.
  const baseline = useRef(signature);
  if (Date.now() - mountedAt.current < SETTLE_MS) baseline.current = signature;
  const pristine = signature === baseline.current;

  current = { key, page, pristine };
  useEffect(() => { current = { key, page, pristine }; }, [key, page, pristine]);
  useEffect(() => () => { current = null; }, []);

  const setPage = useCallback((n) => {
    if (n === 1 && ret.current && Date.now() - mountedAt.current < SETTLE_MS) return;
    setPageState(n);
  }, []);

  // Put the scroll position back once the ads are on screen (they may take a moment on a cold load); stop if the person scrolls.
  useEffect(() => {
    const r = ret.current;
    if (!r) return undefined;
    sessionStorage.removeItem(RETURN_KEY);
    let cancelled = false;
    const stop = () => { cancelled = true; };
    window.addEventListener('wheel', stop, { passive: true, once: true });
    window.addEventListener('touchmove', stop, { passive: true, once: true });
    const timers = [120, 450, 1000, 2000].map((ms) => setTimeout(() => {
      if (!cancelled && document.documentElement.scrollHeight >= r.y + window.innerHeight * 0.5) window.scrollTo(0, r.y);
    }, ms));
    return () => { timers.forEach(clearTimeout); window.removeEventListener('wheel', stop); window.removeEventListener('touchmove', stop); };
  }, []);

  return [page, setPage];
}
