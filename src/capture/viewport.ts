/** The CSS viewport the recorder films at. The crawl uses the same one, so
 *  what the director sees (which controls exist, which are hidden, how big a
 *  region is) is the layout that is filmed, not a narrower breakpoint. */
export const CAPTURE_VIEWPORT = { width: 1280, height: 720 } as const;
/** device pixels per CSS pixel: 3840x2160 frames, sharp at the closest zoom */
export const CAPTURE_DPR = 3;
