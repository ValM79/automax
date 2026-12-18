import React, { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react';
import { Camera, X, ChevronLeft, ChevronRight, ZoomIn, ZoomOut } from 'lucide-react';

// images: the full-size photos (used by the full-screen viewer). displayImages / thumbImages
// are optional lists, parallel to images, with a sharpened gallery-size copy (big photo) and
// a card-size copy (small tiles). Missing entries fall back to the full photo, so older ads
// work unchanged.
// displaySets (optional, parallel to images): { small, medium, large } = exact-size copies at
// 700 / 1000 / 1400 px wide. When present the big photo gets a srcset so the browser picks the
// copy closest to the size it really draws (no second big shrink = no jagged thin lines).
// One slide of the big photo. A photo close to landscape fills the frame (object-cover). A tall (phone held
// upright) or very wide photo would be cropped to a thin middle slice and look zoomed in, so it is shown whole
// (object-contain) over a soft blurred copy of itself that fills the rest of the frame.
function Slide({ src, srcSet, sizes, alt }) {
  const [whole, setWhole] = useState(false);
  const imgRef = useRef(null);
  const judge = (img) => {
    if (!img || !img.naturalWidth || !img.naturalHeight) return;
    const ratio = img.naturalWidth / img.naturalHeight;
    setWhole(ratio < 1.15 || ratio > 2.1);
  };
  useLayoutEffect(() => { if (imgRef.current?.complete) judge(imgRef.current); }, [src]);
  return (
    <div className="relative w-full h-full flex-[0_0_100%] overflow-hidden">
      {whole && (
        <img src={src} alt="" aria-hidden="true" draggable={false}
          className="absolute inset-0 w-full h-full object-cover scale-110 blur-2xl opacity-70" />
      )}
      <img
        ref={imgRef}
        src={src}
        srcSet={srcSet}
        sizes={sizes}
        alt={alt}
        onLoad={(e) => judge(e.currentTarget)}
        className={`relative w-full h-full ${whole ? 'object-contain' : 'object-cover'}`}
        draggable={false}
      />
    </div>
  );
}

const MAIN_SIZES = '(min-width: 1280px) 698px, (min-width: 1024px) 480px, 100vw';

function srcSetOf(set) {
  if (!set) return undefined;
  const parts = [];
  if (set.small) parts.push(`${set.small} 700w`);
  if (set.medium) parts.push(`${set.medium} 1000w`);
  if (set.large) parts.push(`${set.large} 1400w`);
  return parts.length > 1 ? parts.join(', ') : undefined;
}

export default function ImageGallery({ images = [], displayImages = [], displaySets = [], thumbImages = [], title = '' }) {
  const photos = images.length > 0 ? images : [];
  const shown = photos.map((p, i) => displayImages[i] || p);
  const srcSets = photos.map((_, i) => srcSetOf(displaySets[i]));
  const tiles = photos.map((p, i) => thumbImages[i] || p);
  // Looping strip: [last, ...photos, first]. activeIndex is logical (0..n-1, or
  // -1 / n for the one step onto a clone before it snaps back), so the strip
  // position is activeIndex + 1.
  const loops = photos.length > 1;
  const extendedPhotos = loops ? [shown[shown.length - 1], ...shown, shown[0]] : shown;
  const extendedSets = loops ? [srcSets[srcSets.length - 1], ...srcSets, srcSets[0]] : srcSets;
  const stripOffset = loops ? 1 : 0;
  const photoCountRef = useRef(photos.length);
  photoCountRef.current = photos.length;
  const [activeIndex, setActiveIndex] = useState(0);
  const [noTransition, setNoTransition] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });
  const thumbnailRef = useRef(null);
  const lastTapRef = useRef(0);
  const touchStartRef = useRef({ x: 0, y: 0, panX: 0, panY: 0 });
  const hasMovedRef = useRef(false);

  const displayIndex = photos.length > 0 ? ((activeIndex % photos.length) + photos.length) % photos.length : 0;

  // Re-enable transitions after a no-transition jump
  useEffect(() => {
    if (noTransition) {
      const id = requestAnimationFrame(() => setNoTransition(false));
      return () => cancelAnimationFrame(id);
    }
  }, [noTransition]);

  // Auto-scroll active thumbnail into view
  useEffect(() => {
    if (thumbnailRef.current && thumbnailRef.current.children[displayIndex]) {
      thumbnailRef.current.children[displayIndex].scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }
  }, [displayIndex]);

  const openLightbox = (index) => {
    setNoTransition(false);
    setActiveIndex(index);
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setLightboxOpen(true);
  };

  const closeLightbox = () => {
    setLightboxOpen(false);
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  // Stepping is ignored while sitting on a clone (activeIndex -1 or n) so fast
  // clicks can never run past the strip; the snap-back below clears it.
  const nextImage = useCallback(() => {
    setNoTransition(false);
    setActiveIndex(prev => (prev >= 0 && prev < photoCountRef.current ? prev + 1 : prev));
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const prevImage = useCallback(() => {
    setNoTransition(false);
    setActiveIndex(prev => (prev >= 0 && prev < photoCountRef.current ? prev - 1 : prev));
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const handleTransitionEnd = () => {
    if (activeIndex >= photos.length) {
      setNoTransition(true);
      setActiveIndex(activeIndex - photos.length);
    } else if (activeIndex < 0) {
      setNoTransition(true);
      setActiveIndex(activeIndex + photos.length);
    }
  };

  // transitionend isn't guaranteed (hidden tab, interrupted transition), and
  // without the snap-back the carousel would stay stuck on a clone.
  useEffect(() => {
    if (!loops || (activeIndex >= 0 && activeIndex < photos.length)) return;
    const id = setTimeout(handleTransitionEnd, 400);
    return () => clearTimeout(id);
  }, [activeIndex]);

  const zoomIn = () => setZoom(z => Math.min(z + 0.5, 4));
  const zoomOut = () => {
    setZoom(z => {
      const newZoom = Math.max(z - 0.5, 1);
      if (newZoom === 1) setPan({ x: 0, y: 0 });
      return newZoom;
    });
  };

  const handleMouseDown = (e) => {
    if (zoom > 1) {
      setIsDragging(true);
      setDragStart({ x: e.clientX - pan.x, y: e.clientY - pan.y });
    }
  };

  const handleMouseMove = (e) => {
    if (isDragging && zoom > 1) {
      setPan({ x: e.clientX - dragStart.x, y: e.clientY - dragStart.y });
    }
  };

  const handleMouseUp = () => setIsDragging(false);

  const handleDoubleTap = () => {
    if (zoom === 1) {
      setZoom(2);
    } else {
      setZoom(1);
      setPan({ x: 0, y: 0 });
    }
  };

  const handleTouchStart = (e) => {
    if (e.touches.length !== 1) return;
    const touch = e.touches[0];
    const now = Date.now();
    if (now - lastTapRef.current < 300) {
      handleDoubleTap();
      lastTapRef.current = 0;
      return;
    }
    lastTapRef.current = now;
    hasMovedRef.current = false;
    touchStartRef.current = { x: touch.clientX, y: touch.clientY, panX: pan.x, panY: pan.y };
    if (zoom > 1) setIsDragging(true);
  };

  const handleTouchMove = (e) => {
    if (e.touches.length !== 1 || !isDragging || zoom <= 1) return;
    hasMovedRef.current = true;
    const touch = e.touches[0];
    const dx = touch.clientX - touchStartRef.current.x;
    const dy = touch.clientY - touchStartRef.current.y;
    setPan({ x: touchStartRef.current.panX + dx, y: touchStartRef.current.panY + dy });
  };

  const handleTouchEnd = () => {
    setIsDragging(false);
  };

  useEffect(() => {
    if (!lightboxOpen) return;
    const handleKey = (e) => {
      if (e.key === 'Escape') closeLightbox();
      if (e.key === 'ArrowRight') nextImage();
      if (e.key === 'ArrowLeft') prevImage();
      if (e.key === '+' || e.key === '=') zoomIn();
      if (e.key === '-') zoomOut();
    };
    document.addEventListener('keydown', handleKey);
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', handleKey);
      document.body.style.overflow = '';
    };
  }, [lightboxOpen, nextImage, prevImage]);

  if (photos.length === 0) {
    return (
      <div className="overflow-hidden bg-secondary aspect-[4/3] flex items-center justify-center">
        <span className="text-muted-foreground">No photos available</span>
      </div>
    );
  }

  // Desktop (lg+) swaps the below-strip layout for a side column:
  // up to 3 slots next to the main photo, the last becoming a "+N" tile once
  // there are more photos than fit. Below lg there's no room for a side column
  // next to a full-width hero, so that breakpoint keeps the horizontal strip.
  const extraCount = photos.length - 1;
  const showOverlay = extraCount > 3;
  const thumbSlots = Math.min(extraCount, 3);
  const selectPhoto = (i) => { setNoTransition(false); setActiveIndex(i); };

  return (
    <>
      <div className="block">
      <div className="lg:flex lg:gap-0.5">
      {/* Desktop thumbnail column -- placed before the main photo in both DOM
          and visual order (lg:flex default), so it renders on the left, the
          mirror of the usual main-left / thumbs-right arrangement, so our
          layout has a look of its own. */}
      {photos.length > 1 && (
        <div className="hidden lg:flex lg:flex-col lg:w-[220px] lg:h-[420px] xl:w-[240px] xl:h-[520px] gap-0.5 flex-shrink-0">
          {Array.from({ length: thumbSlots }).map((_, i) => {
            const photoIndex = i + 1;
            const isOverlayTile = showOverlay && i === thumbSlots - 1;
            return (
              <button
                key={photoIndex}
                onClick={() => isOverlayTile ? openLightbox(photoIndex) : selectPhoto(photoIndex)}
                className="relative flex-1 min-h-0 overflow-hidden"
              >
                <img src={tiles[photoIndex]} alt={`Thumbnail ${photoIndex + 1}`} className="w-full h-full object-cover" />
                {isOverlayTile && (
                  <div className="absolute inset-0 bg-black/60 flex items-center justify-center">
                    <span className="text-white text-2xl font-bold">+{photos.length - 4}</span>
                  </div>
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* Infinite carousel */}
      <div
        className="relative overflow-hidden bg-foreground aspect-[4/3] lg:aspect-auto lg:flex-1 lg:h-[420px] xl:h-[520px] cursor-pointer"
        onClick={() => openLightbox(displayIndex)}
      >
        <div
          className={`flex h-full ${noTransition ? '' : 'transition-transform duration-300 ease-in-out'}`}
          style={{ transform: `translateX(-${(activeIndex + stripOffset) * 100}%)` }}
          onTransitionEnd={handleTransitionEnd}
        >
          {extendedPhotos.map((photo, i) => (
            <Slide
              key={i}
              src={photo}
              srcSet={extendedSets[i]}
              sizes={extendedSets[i] ? MAIN_SIZES : undefined}
              alt={`${title} - photo ${(i % photos.length) + 1}`}
            />
          ))}
        </div>

        {/* Photo count */}
        <div className="absolute bottom-2 left-2 flex items-center gap-1 bg-black/60 text-white text-xs px-2 py-0.5 rounded">
          <Camera className="w-3 h-3" /> {photos.length}
        </div>

        {/* Dot pagination */}
        {photos.length > 1 && (
          <div className="absolute bottom-2 left-1/2 -translate-x-1/2 flex items-center gap-1.5">
            {photos.map((_, i) => (
              <button
                key={i}
                onClick={(e) => { e.stopPropagation(); selectPhoto(i); }}
                aria-label={`Go to photo ${i + 1}`}
                className={`rounded-full transition-all ${
                  i === displayIndex ? 'w-2 h-2 bg-white' : 'w-1.5 h-1.5 bg-white/50 hover:bg-white/75'
                }`}
              />
            ))}
          </div>
        )}

        {/* Nav arrows */}
        {photos.length > 1 && (
          <>
            <button
              onClick={(e) => { e.stopPropagation(); prevImage(); }}
              className="absolute left-2 top-1/2 -translate-y-1/2 w-10 h-10 bg-black/50 hover:bg-black/70 text-white rounded-full flex items-center justify-center transition-colors"
            >
              <ChevronLeft className="w-5 h-5" />
            </button>
            <button
              onClick={(e) => { e.stopPropagation(); nextImage(); }}
              className="absolute right-2 top-1/2 -translate-y-1/2 w-10 h-10 bg-black/50 hover:bg-black/70 text-white rounded-full flex items-center justify-center transition-colors"
            >
              <ChevronRight className="w-5 h-5" />
            </button>
          </>
        )}
      </div>
      </div>

      {/* Horizontal thumbnails -- mobile/tablet only; lg+ uses the column above */}
      {photos.length > 1 && (
        <div ref={thumbnailRef} className="lg:hidden flex overflow-x-auto scroll-smooth [&::-webkit-scrollbar]:hidden [-ms-overflow-style:none] [scrollbar-width:none]">
          {photos.map((photo, i) => (
            <button
              key={i}
              onClick={() => selectPhoto(i)}
              className={`flex-shrink-0 w-20 h-16 sm:w-28 sm:h-[84px] overflow-hidden relative ${
                i === displayIndex ? 'border-b-2 border-primary' : ''
              }`}
            >
              <img src={tiles[i]} alt={`Thumbnail ${i + 1}`} className="w-full h-full object-cover" />
            </button>
          ))}
        </div>
      )}
      </div>

      {/* Lightbox */}
      {lightboxOpen && (
        <div
          className="fixed inset-0 z-[100] bg-black/90 flex items-center justify-center"
          onClick={closeLightbox}
        >
          <div
            className="absolute top-0 left-0 right-0 flex items-center justify-between px-4 pb-4 z-10"
            style={{ paddingTop: 'calc(env(safe-area-inset-top) + 1rem)' }}
            onClick={e => e.stopPropagation()}
          >
            <span className="text-white text-sm font-medium">
              {displayIndex + 1} / {photos.length}
            </span>
            <div className="flex items-center gap-2">
              <button
                onClick={zoomOut}
                disabled={zoom <= 1}
                className="w-10 h-10 bg-card/10 hover:bg-card/20 text-white rounded-full flex items-center justify-center transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
              >
                <ZoomOut className="w-5 h-5" />
              </button>
              <span className="text-white text-xs w-12 text-center">{Math.round(zoom * 100)}%</span>
              <button
                onClick={zoomIn}
                disabled={zoom >= 4}
                className="w-10 h-10 bg-card/10 hover:bg-card/20 text-white rounded-full flex items-center justify-center transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
              >
                <ZoomIn className="w-5 h-5" />
              </button>
              <button
                onClick={closeLightbox}
                className="w-10 h-10 bg-card/10 hover:bg-card/20 text-white rounded-full flex items-center justify-center transition-colors ml-2"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>

          <div
            className="flex items-center justify-center w-full h-full overflow-hidden"
            onClick={e => { if (hasMovedRef.current) e.stopPropagation(); else e.stopPropagation(); }}
            onMouseDown={handleMouseDown}
            onMouseMove={handleMouseMove}
            onMouseUp={handleMouseUp}
            onMouseLeave={handleMouseUp}
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
          >
            <img
              src={photos[displayIndex]}
              alt={`${title} - photo ${displayIndex + 1}`}
              className="max-w-[90vw] max-h-[85vh] object-contain transition-transform duration-100 select-none"
              style={{
                transform: `scale(${zoom}) translate(${pan.x / zoom}px, ${pan.y / zoom}px)`,
                cursor: zoom > 1 ? (isDragging ? 'grabbing' : 'grab') : 'default',
              }}
              draggable={false}
            />
          </div>

          {photos.length > 1 && (
            <>
              <button
                onClick={(e) => { e.stopPropagation(); prevImage(); }}
                className="absolute left-4 top-1/2 -translate-y-1/2 w-12 h-12 bg-card/10 hover:bg-card/20 text-white rounded-full flex items-center justify-center transition-colors"
              >
                <ChevronLeft className="w-6 h-6" />
              </button>
              <button
                onClick={(e) => { e.stopPropagation(); nextImage(); }}
                className="absolute right-4 top-1/2 -translate-y-1/2 w-12 h-12 bg-card/10 hover:bg-card/20 text-white rounded-full flex items-center justify-center transition-colors"
              >
                <ChevronRight className="w-6 h-6" />
              </button>
            </>
          )}

          {zoom === 1 && (
            <div
              className="absolute left-1/2 -translate-x-1/2 bg-card/10 text-white/80 text-xs px-3 py-1.5 rounded-full"
              style={{ bottom: 'calc(env(safe-area-inset-bottom) + 1rem)' }}
            >
              Double-tap to zoom · Drag to pan · Esc to close
            </div>
          )}
        </div>
      )}
    </>
  );
}