#!/usr/bin/env node
// local stand-in for cloudflare access, so /admin and /api work under
// `wrangler dev` without weakening src/auth/auth.ts.
//
// serves a jwks on PORT and mints a matching token. the worker verifies it the
// same way it verifies a real access token: signature, kid, iss, aud, exp.
//
// once, `cp .dev.vars.example .dev.vars` so the worker trusts this jwks instead
// of the real access app. then run this in one terminal and `npm run dev` in another.

import { createServer } from "node:http";

const PORT = 9999;
const ISSUER = `http://localhost:${PORT}`;
const AUDIENCE = "dev-audience";
const EMAIL = "dev@localhost";
const KID = "dev-key";
const DAYS = 30;

function b64url(bytes) {
  return Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

const { publicKey, privateKey } = await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
);

const jwk = await crypto.subtle.exportKey("jwk", publicKey);
const jwks = {
  keys: [
    { kid: KID, kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", use: "sig" },
  ],
};

const now = Math.floor(Date.now() / 1000);
const header = b64url(JSON.stringify({ alg: "RS256", kid: KID, typ: "JWT" }));
const payload = b64url(
  JSON.stringify({
    iss: ISSUER,
    aud: [AUDIENCE],
    email: EMAIL,
    iat: now,
    exp: now + DAYS * 24 * 3600,
  }),
);
const signature = b64url(
  await crypto.subtle.sign(
    { name: "RSASSA-PKCS1-v1_5" },
    privateKey,
    new TextEncoder().encode(`${header}.${payload}`),
  ),
);
const token = `${header}.${payload}.${signature}`;

const server = createServer((request, response) => {
  if (request.url === "/cdn-cgi/access/certs") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(jwks));
    return;
  }
  response.writeHead(404).end("not found");
});

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(
      `port ${PORT} is already in use; stop the other process first`,
    );
    process.exit(1);
  }
  throw error;
});

server.listen(PORT, () => {
  console.log(`jwks serving on ${ISSUER}/cdn-cgi/access/certs`);
  console.log(`identity: ${EMAIL}, valid ${DAYS} days\n`);
  console.log(
    "1. leave this running, and start the worker in another terminal:",
  );
  console.log("     npm run dev\n");
  console.log(
    "2. open http://localhost:8787, then paste this into the console:\n",
  );
  console.log(`document.cookie = "CF_Authorization=${token}; path=/"\n`);
  console.log("3. reload http://localhost:8787/admin\n");
  console.log("for the cli, the same token:\n");
  console.log(`ERIZ_ACCESS_JWT=${token}\n`);
  console.log("the key is regenerated on every start, so restarting this");
  console.log("invalidates the old cookie. re-paste the new one.");
});
