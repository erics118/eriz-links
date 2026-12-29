// for text and double-quoted attribute contexts
// '&' goes first so it does not double-escape the others
export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// fresh per response: a nonce reused across responses is no better than
// 'unsafe-inline'
export function makeNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes));
}

// css and js are spliced into inline style/script blocks
// a literal closing tag would end the block early and spill the rest into the document
// our own bundled files, so a hit is an authoring mistake: refuse to start
export function assertInlinable(
  name: string,
  content: string,
  closing: string,
): void {
  if (content.toLowerCase().includes(closing)) {
    throw new Error(
      `${name} contains ${closing}, which would escape its inline block`,
    );
  }
}
