// shared by the worker and the cli
// no imports, so node's type stripping can load it as written

// decimal, not mib: matches cloudflare's 100 mb edge cap on the free plan so an
// oversize upload hits this guard instead of a generic edge 413
export const MAX_UPLOAD_BYTES = 100 * 1000 * 1000;

// a bigger file goes up in parts of this size
// r2 wants every part but the last the same size, and half the cap leaves room
export const PART_BYTES = 50 * 1000 * 1000;

// the most text the viewer or the markdown renderer takes
// a larger file is served raw, so nothing huge is rendered line by line
export const MAX_VIEW_BYTES = 512 * 1024;

// kv rejects an expiration less than 60 seconds away
export const MIN_TTL_SECONDS = 60;

// ten years, far inside what a date can hold
export const MAX_TTL_SECONDS = 10 * 365 * 24 * 60 * 60;
