// Which listing page an ad belongs on (its category page), so "Back to listings" and the breadcrumb on
// the ad page lead to e.g. Commercials for a van, not always Cars For Sale. Keyed by the ad's `subsection`.
const ROUTES = {
  'Cars': ['Cars For Sale', '/cars-for-sale'],
  'New Cars': ['Cars For Sale', '/cars-for-sale'],
  'Dealership Cars': ['Dealership Cars', '/dealership-cars'],
  'Cars from Dealerships': ['Dealership Cars', '/dealership-cars'],
  'Electric & Hybrid Cars': ['Electric & Hybrid Cars', '/electric-hybrid-cars'],
  'Vintage Cars': ['Vintage Cars', '/vintage-cars'],
  'Modified Cars': ['Modified Cars', '/modified-cars'],
  'Rally Cars': ['Rally Cars', '/rally-cars'],
  'Breaking & Repairables': ['Breaking & Repairables', '/breaking-repairables'],
  'Car Parts': ['Car Parts', '/car-parts'],
  'Car Extras': ['Car Extras', '/car-extras'],
  'Trucks': ['Trucks', '/trucks'],
  'Commercials': ['Commercials', '/commercials'],
  'Trailers': ['Trailers', '/trailers'],
  'Campers': ['Campers', '/campers'],
  'Coaches & Buses': ['Coaches & Buses', '/coaches-buses'],
  'Plant Machinery': ['Plant Machinery', '/plant-machinery'],
  'Caravans': ['Caravans', '/caravans'],
  'Motorbike Extras': ['Motorbike Extras', '/motorbike-extras'],
  'Bikes & Bicycles': ['Bikes & Bicycles', '/bikes-bicycles'],
  'Motorbikes': ['Motorbikes', '/motorbikes'],
  'Vintage Bikes': ['Vintage Bikes', '/vintage-bikes'],
  'Scooters': ['Scooters', '/scooters'],
  'Quads': ['Quads', '/quads'],
  'Boats & Jet Skis': ['Boats & Jet Skis', '/boats'],
  'Boat Extras': ['Boat Extras', '/boat-extras'],
  'Other items': ['Other Motor', '/other-motor'],
};

// ad: the raw ad (or a normalised one carrying `subsection`). Unknown or missing category -> Cars For Sale.
export function listingTargetFor(ad) {
  const hit = ROUTES[ad?.subsection];
  return hit ? { label: hit[0], path: hit[1] } : { label: 'Cars For Sale', path: '/cars-for-sale' };
}
