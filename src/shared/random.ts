const ALPHABET = "23456789abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ";

// shared by link slugs and the unguessable token on uploaded file names
export function randomSlug(length = 6): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  // modulo bias is irrelevant at this scale
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join("");
}
