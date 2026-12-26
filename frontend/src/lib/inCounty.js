import { IRISH_COUNTIES } from './counties';
import { IRISH_TOWNS } from './irishTowns';

// Is an ad's stored place ("area, county") in what the buyer picked in the Location filter?
// For a county, only the last part of the place counts, and only as a whole word: "meath" is inside
// "Westmeath" and "clare" is inside "Belclare, Galway", but neither is a match. Some sellers typed a town
// where the county goes, so a town of the picked county counts too.
// A place the buyer typed by hand under "Other" matches any part.
export function inCounty(location, chosen) {
  const wanted = String(chosen || '').replace('Co. ', '').trim().toLowerCase();
  const text = String(location || '').toLowerCase();
  const county = IRISH_COUNTIES.find((c) => c.toLowerCase() === wanted);
  if (!county) return text.includes(wanted);
  const last = text.split(',').map((p) => p.trim()).filter(Boolean).pop() || '';
  if (IRISH_COUNTIES.some((c) => new RegExp(`\\b${c}\\b`, 'i').test(last))) return new RegExp(`\\b${county}\\b`, 'i').test(last);
  return IRISH_TOWNS[county].some((town) => town.toLowerCase() === last);
}
