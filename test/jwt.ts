// helpers for minting access-shaped jwts in tests. keys are generated per run
// with webcrypto, so no fixtures and no network.

const encoder = new TextEncoder();

export function b64url(data: string | ArrayBuffer | Uint8Array): string {
  const bytes =
    typeof data === "string"
      ? encoder.encode(data)
      : data instanceof Uint8Array
        ? data
        : new Uint8Array(data);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export interface TestKey {
  kid: string;
  privateKey: CryptoKey;
  jwk: JsonWebKey & { kid: string };
}

export async function makeKey(kid: string): Promise<TestKey> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;

  // exportKey is typed as ArrayBuffer | JsonWebKey; "jwk" always yields the latter
  const jwk = (await crypto.subtle.exportKey(
    "jwk",
    pair.publicKey,
  )) as JsonWebKey;
  return {
    kid,
    privateKey: pair.privateKey,
    jwk: { ...jwk, kid, alg: "RS256", use: "sig" },
  };
}

export async function signJwt(
  key: TestKey,
  payload: Record<string, unknown>,
  header: Record<string, unknown> = {},
): Promise<string> {
  const head = { alg: "RS256", typ: "JWT", kid: key.kid, ...header };
  const input = `${b64url(JSON.stringify(head))}.${b64url(JSON.stringify(payload))}`;
  const signature = await crypto.subtle.sign(
    { name: "RSASSA-PKCS1-v1_5" },
    key.privateKey,
    encoder.encode(input),
  );
  return `${input}.${b64url(signature)}`;
}

// an unsigned token whose header claims a different algorithm
export function unsignedJwt(
  payload: Record<string, unknown>,
  header: Record<string, unknown>,
): string {
  return `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}.`;
}

export interface StubFetch {
  fetcher: typeof fetch;
  calls: () => number;
  setKeys: (keys: JsonWebKey[]) => void;
}

// a fetcher that serves a jwks document and counts how many times it was hit
export function jwksFetcher(url: string, keys: JsonWebKey[]): StubFetch {
  let current = keys;
  let calls = 0;
  const fetcher: typeof fetch = async (input) => {
    const requested = input instanceof Request ? input.url : String(input);
    if (requested !== url)
      return new Response("unexpected url", { status: 404 });
    calls++;
    return new Response(JSON.stringify({ keys: current }), {
      headers: { "content-type": "application/json" },
    });
  };

  return { fetcher, calls: () => calls, setKeys: (k) => (current = k) };
}
