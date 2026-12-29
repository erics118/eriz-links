import { LANGUAGES } from "./languages";

const MIME: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  json: "application/json",
  zip: "application/zip",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  flac: "audio/flac",
};

// the lowercased extension, shared by content type, markdown and grammar lookup
// dot <= 0 covers both extensionless names and dotfiles, as validate.ts tokenize does
export function extensionOf(name: string): string | null {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? null : name.slice(dot + 1).toLowerCase();
}

// code and plain text with no registered type, served as text so a browser or
// curl shows it instead of downloading it
const PLAIN = new Set(["txt", "log", ...LANGUAGES.keys()]);

export function contentType(name: string): string {
  const ext = extensionOf(name);
  if (ext === null) return "application/octet-stream";
  // own keys only, so an extension such as 'constructor' cannot reach the prototype
  if (Object.hasOwn(MIME, ext)) return MIME[ext]!;
  return PLAIN.has(ext)
    ? "text/plain; charset=utf-8"
    : "application/octet-stream";
}

// what the viewer can show: any text but html, which runs as a page instead
export function isText(name: string): boolean {
  const type = contentType(name);
  return (
    (type.startsWith("text/") && !type.startsWith("text/html")) ||
    type === "application/json"
  );
}
