// A software WebAuthn authenticator for tests and live checks. It performs the
// same cryptography a passkey does: a P-256 key pair, a challenge signed together
// with the origin, a counter, and the user-verified flag. The server verifies
// every byte with the real library. It is NOT a browser or password manager
// passkey, and its private key exists only in memory for the length of a test run.
import type { Http } from "./http-types";

export type SoftwareAuthenticator = {
  credentialId: Uint8Array;
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  userId: string;
  counter: number;
};

const encoder = new TextEncoder();
const FLAG_UP = 0x01; // user present
const FLAG_UV = 0x04; // user verified (PIN or biometric in a real device)
const FLAG_AT = 0x40; // attested credential data included

export function bytesToB64u(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64uToBytes(text: string): Uint8Array {
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "=");
  return Uint8Array.from(atob(b64), (char) => char.charCodeAt(0));
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(parts.reduce((sum, part) => sum + part.length, 0)));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data));
}

// Minimal CBOR (RFC 8949) encoder: unsigned and negative integers, byte strings,
// text strings and maps. That is all a "none" attestation and a COSE key need.
type Cbor = number | string | Uint8Array | Array<[Cbor, Cbor]>;

function head(major: number, value: number): Uint8Array {
  if (value < 24) return Uint8Array.of((major << 5) | value);
  if (value < 0x100) return Uint8Array.of((major << 5) | 24, value);
  return Uint8Array.of((major << 5) | 25, value >> 8, value & 0xff);
}

function cbor(value: Cbor): Uint8Array {
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === "string") {
    const bytes = encoder.encode(value);
    return concat(head(3, bytes.length), bytes);
  }
  if (value instanceof Uint8Array) return concat(head(2, value.length), value);
  const parts: Uint8Array[] = [head(5, value.length)];
  for (const [key, item] of value) parts.push(cbor(key), cbor(item));
  return concat(...parts);
}

async function coseEs256Key(publicKey: CryptoKey): Promise<Uint8Array> {
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", publicKey)) as ArrayBuffer);
  return cbor([
    [1, 2], // kty: EC2
    [3, -7], // alg: ES256
    [-1, 1], // crv: P-256
    [-2, raw.slice(1, 33)], // x
    [-3, raw.slice(33, 65)], // y
  ]);
}

function authenticatorData(rpId: string, flags: number, counter: number, extra = new Uint8Array(0)): Promise<Uint8Array> {
  return sha256(encoder.encode(rpId)).then((rpIdHash) =>
    concat(
      rpIdHash,
      Uint8Array.of(flags),
      Uint8Array.of((counter >>> 24) & 0xff, (counter >>> 16) & 0xff, (counter >>> 8) & 0xff, counter & 0xff),
      extra,
    ),
  );
}

// WebAuthn signatures are DER-encoded; WebCrypto returns raw r || s.
function derFromRaw(raw: Uint8Array): Uint8Array {
  const integer = (half: Uint8Array): Uint8Array => {
    let start = 0;
    while (start < half.length - 1 && half[start] === 0) start += 1;
    let body = half.slice(start);
    if (body[0] & 0x80) body = concat(Uint8Array.of(0), body);
    return concat(Uint8Array.of(0x02, body.length), body);
  };
  const r = integer(raw.slice(0, 32));
  const s = integer(raw.slice(32));
  return concat(Uint8Array.of(0x30, r.length + s.length), r, s);
}

export async function newAuthenticator(userId: string): Promise<SoftwareAuthenticator> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return {
    credentialId: crypto.getRandomValues(new Uint8Array(32)),
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    userId,
    counter: 0,
  };
}

function cookieHeader(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

/** The JSON a browser's navigator.credentials.create() would send to the server. */
export async function attestNone(
  auth: SoftwareAuthenticator,
  options: { challenge: string; rp: { id?: string } },
  origin: string,
): Promise<Record<string, unknown>> {
  const clientData = encoder.encode(
    JSON.stringify({ type: "webauthn.create", challenge: options.challenge, origin, crossOrigin: false }),
  );
  const attested = concat(
    new Uint8Array(16), // AAGUID: zero for an unknown authenticator
    Uint8Array.of(0, auth.credentialId.length),
    auth.credentialId,
    await coseEs256Key(auth.publicKey),
  );
  const authData = await authenticatorData(options.rp.id ?? "", FLAG_UP | FLAG_UV | FLAG_AT, 0, attested);
  const attestationObject = cbor([
    ["fmt", "none"],
    ["attStmt", []],
    ["authData", authData],
  ]);
  return {
    id: bytesToB64u(auth.credentialId),
    rawId: bytesToB64u(auth.credentialId),
    type: "public-key",
    response: {
      clientDataJSON: bytesToB64u(clientData),
      attestationObject: bytesToB64u(attestationObject),
      transports: ["internal"],
    },
    clientExtensionResults: {},
    authenticatorAttachment: "platform",
  };
}

/** The JSON a browser's navigator.credentials.get() would send to the server. */
export async function assertion(
  auth: SoftwareAuthenticator,
  options: { challenge: string; rpId: string },
  origin: string,
): Promise<Record<string, unknown>> {
  auth.counter += 1;
  const clientData = encoder.encode(
    JSON.stringify({ type: "webauthn.get", challenge: options.challenge, origin, crossOrigin: false }),
  );
  const data = await authenticatorData(options.rpId, FLAG_UP | FLAG_UV, auth.counter);
  const signed = concat(data, await sha256(clientData));
  const raw = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, auth.privateKey, signed),
  );
  return {
    id: bytesToB64u(auth.credentialId),
    rawId: bytesToB64u(auth.credentialId),
    type: "public-key",
    response: {
      clientDataJSON: bytesToB64u(clientData),
      authenticatorData: bytesToB64u(data),
      signature: bytesToB64u(derFromRaw(raw)),
      userHandle: bytesToB64u(encoder.encode(auth.userId)),
    },
    clientExtensionResults: {},
    authenticatorAttachment: "platform",
  };
}

const JSON_HEADERS = (origin: string, cookie: string): Record<string, string> => ({
  "content-type": "application/json",
  accept: "application/json",
  origin,
  ...(cookie ? { cookie } : {}),
});

/**
 * Passkey sign-up: the server creates the account only after the signature is
 * verified. Returns the session cookie and the new user's id.
 */
export async function signUpWithPasskey(
  http: Http,
  origin: string,
  details: { email: string; name: string },
): Promise<{ cookie: string; userId: string; auth: SoftwareAuthenticator }> {
  const context = encodeURIComponent(JSON.stringify(details));
  const optionsResponse = await http(`/api/auth/passkey/generate-register-options?context=${context}`);
  if (optionsResponse.status !== 200) {
    throw new Error(`passkey options failed: HTTP ${optionsResponse.status} ${await optionsResponse.text()}`);
  }
  // The server keeps the challenge in a signed cookie; the verify call must send it back.
  const challengeCookie = cookieHeader(optionsResponse);
  const options = (await optionsResponse.json()) as { challenge: string; rp: { id?: string }; user: { id: string } };
  const auth = await newAuthenticator(options.user.id);
  const credential = await attestNone(auth, options, origin);
  const verify = await http("/api/auth/passkey/verify-registration", {
    method: "POST",
    headers: JSON_HEADERS(origin, challengeCookie),
    body: JSON.stringify({ response: credential, name: "Test passkey", createSession: true }),
  });
  if (verify.status !== 200) {
    throw new Error(`passkey sign-up failed: HTTP ${verify.status} ${await verify.text()}`);
  }
  const data = (await verify.json()) as { user?: { id: string } };
  return { cookie: cookieHeader(verify), userId: data.user?.id ?? options.user.id, auth };
}

/** Passkey sign-in with a known authenticator. Returns the session cookie. */
export async function signInWithPasskey(http: Http, origin: string, auth: SoftwareAuthenticator): Promise<string> {
  const optionsResponse = await http("/api/auth/passkey/generate-authenticate-options");
  if (optionsResponse.status !== 200) {
    throw new Error(`passkey sign-in options failed: HTTP ${optionsResponse.status}`);
  }
  const challengeCookie = cookieHeader(optionsResponse);
  const options = (await optionsResponse.json()) as { challenge: string; rpId: string };
  const credential = await assertion(auth, options, origin);
  const verify = await http("/api/auth/passkey/verify-authentication", {
    method: "POST",
    headers: JSON_HEADERS(origin, challengeCookie),
    body: JSON.stringify({ response: credential }),
  });
  if (verify.status !== 200) {
    throw new Error(`passkey sign-in failed: HTTP ${verify.status} ${await verify.text()}`);
  }
  return cookieHeader(verify);
}
