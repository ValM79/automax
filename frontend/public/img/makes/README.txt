Make logos shown in "Browse by Make" (src/components/automarket/CarListings.jsx).
Copied on 2026-11-02 from the "thumb" set (text under or beside the badge removed, empty margins cropped, max 200 px; Chrysler, Dodge, Daimler, Hummer, Isuzu, Jeep, McLaren, Nissan and Saab have no separate badge in the set, so they stay as the logo itself) of https://github.com/filippofilip95/car-logos-dataset (package.json and README say MIT; the repository has no LICENSE file).
That dataset in turn collected the images from carlogos.org. All logos are trademarks of their respective owners; they are used here only to identify the make of a vehicle.
Not in the set (kept as before): DFSK, GWM, INEOS, KGM, LDV, Skywell - see CarListings.jsx.
The home page shows small copies from public/img/small/makes: after adding or replacing a logo, run python scripts/make_small_pictures.py.
