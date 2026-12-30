"""Small copies of the little pictures on the home page (category icons and make logos).

The originals are up to 1920 px wide but are drawn about 40 px wide, so downloading them held up the top
banner for several seconds on a first visit. Run this after adding or replacing one of those pictures:

    python scripts/make_small_pictures.py        (needs Pillow)

It reads the picture paths used in BrowseByCategory.jsx and CarListings.jsx and writes
public/img/small/... (see src/lib/smallPicture.js). The originals are not changed.
"""
import re
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SOURCES = {  # file that names the pictures -> longest side of the small copy (about 4x the size on screen)
    'src/components/automarket/BrowseByCategory.jsx': 240,
    'src/components/automarket/CarListings.jsx': 128,
}

for source, side in SOURCES.items():
    text = (ROOT / source).read_text(encoding='utf-8')
    for path in sorted(set(re.findall(r'/img/[\w/.-]+?\.(?:png|jpg)', text))):
        image = Image.open(ROOT / 'public' / path.lstrip('/'))
        image = image.convert('RGBA' if image.mode in ('RGBA', 'LA', 'P') else 'RGB')
        image.thumbnail((side, side), Image.LANCZOS)
        out = ROOT / 'public' / 'img' / 'small' / Path(path[len('/img/'):]).with_suffix('.webp')
        out.parent.mkdir(parents=True, exist_ok=True)
        image.save(out, quality=92, method=6)
        print(out.relative_to(ROOT), image.size, out.stat().st_size)
