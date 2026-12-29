// the json /api sends and accepts, shared by the worker and the cli
// types only, so the cli can import it under node's type stripping

export type LinkRecord = {
  slug: string;
  // the target
  url: string;
  // https://eriz.cc/<slug>
  short: string;
  created: string | null;
  expires: string | null;
};

export type FileRecord = {
  name: string;
  url: string;
  size: number;
  created: string;
  expires: string | null;
};

export type ListResponse = {
  email: string;
  links: LinkRecord[];
  files: FileRecord[];
  maxUploadBytes: number;
  partBytes: number;
  maxViewBytes: number;
};

export type CreateLinkRequest = { url: string; slug?: string; ttl?: number };
// a ttl of null clears the expiry, and an absent field is left alone
export type EditLinkRequest = {
  url?: string;
  slug?: string;
  ttl?: number | null;
};
export type LinkResponse = {
  slug: string;
  url: string;
  short: string;
  expires: string | null;
};
export type FileResponse = {
  name: string;
  url: string;
  expires: string | null;
};
// etag is the replaced file's, which complete takes back as ?etag, and null for a new file
export type StartUploadResponse = {
  name: string;
  uploadId: string;
  etag: string | null;
  expires: string | null;
};
export type UploadedPart = { partNumber: number; etag: string };
export type ErrorResponse = { error: string };
