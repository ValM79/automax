// The small copy of a picture in public/img, for places that draw it only a few dozen pixels wide.
// The copies are made by scripts/make_small_pictures.py.
export function smallPicture(path) {
  return path.replace('/img/', '/img/small/').replace(/\.(png|jpg)$/, '.webp');
}
