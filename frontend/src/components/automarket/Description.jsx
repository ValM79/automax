import React, { useState, useRef, useLayoutEffect } from 'react';

// Collapsed height of the description. Roughly eight lines of text-sm copy.
const COLLAPSED_MAX_HEIGHT = 176;

export default function Description({ description, sellerName }) {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const bodyRef = useRef(null);

  const processedDescription = description
    ? description.replace(/kumylife13/gi, sellerName || 'the seller')
    : '';

  const lines = processedDescription
    ? processedDescription.split('\n').map(l => l.trim()).filter(Boolean)
    : [];

  // Decide whether the text is taller than the collapsed box. This is measured
  // on the real rendered height (not by counting lines), so a short list of very
  // long paragraphs gets "Read more" too. It only re-measures while collapsed.
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el || expanded) return undefined;
    const measure = () => setOverflows(el.scrollHeight > COLLAPSED_MAX_HEIGHT + 1);
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [processedDescription, expanded]);

  if (lines.length === 0) return null;

  const clamped = !expanded && overflows;

  return (
    <div className="px-4 py-4">
      <h2 className="text-base font-bold text-foreground mb-4">Description</h2>
      <div
        ref={bodyRef}
        className="flex flex-col gap-2.5"
        style={
          expanded
            ? undefined
            : {
                maxHeight: COLLAPSED_MAX_HEIGHT,
                overflow: 'hidden',
                ...(overflows
                  ? {
                      WebkitMaskImage: 'linear-gradient(to bottom, black 65%, transparent 100%)',
                      maskImage: 'linear-gradient(to bottom, black 65%, transparent 100%)',
                    }
                  : {}),
              }
        }
      >
        {lines.map((line, i) => (
          <p key={i} className="text-sm text-foreground">
            {line}
          </p>
        ))}
      </div>
      {(overflows || expanded) && (
        <button
          onClick={() => setExpanded(v => !v)}
          aria-expanded={!clamped}
          className="text-sm font-bold text-foreground underline mt-4 hover:text-muted-foreground transition-colors"
        >
          {expanded ? 'Read less' : 'Read more'}
        </button>
      )}
    </div>
  );
}
