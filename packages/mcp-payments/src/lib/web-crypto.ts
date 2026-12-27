/**
 * @file Web Crypto and binary encoding helpers built strictly on Web standard globals (`crypto`, `crypto.subtle`,
 * `TextEncoder`, `TextDecoder`, `Uint8Array`, `atob`, `btoa`) so the core SDK runs in Node, Edge and browsers.
 */

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const CHUNK_SIZE = 0x8000;
const BASE64URL_RE = /^[A-Za-z0-9_-]*$/;
const HEX_LUT = Array.from({length: 256}, (_, i) => i.toString(16).padStart(2, '0'));

function toBufferSource(input: string | Uint8Array): Uint8Array<ArrayBuffer> {
  if (typeof input === 'string') return ENCODER.encode(input);
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  return copy;
}

/** Encodes a UTF-8 string into bytes. */
export function utf8Encode(text: string): Uint8Array<ArrayBuffer> {
  return ENCODER.encode(text);
}

/** Decodes UTF-8 bytes into a string. */
export function utf8Decode(bytes: Uint8Array): string {
  return DECODER.decode(bytes);
}

/** Answers the UTF-8 byte length of `text`. */
export function utf8ByteLength(text: string): number {
  return ENCODER.encode(text).byteLength;
}

/** Encodes bytes as lowercase hexadecimal. */
export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += HEX_LUT[bytes[i]!]!;
  }
  return out;
}

/** Encodes bytes as standard base64. */
export function base64Encode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.byteLength));
    let part = '';
    for (let j = 0; j < chunk.byteLength; j += 1) {
      part += String.fromCharCode(chunk[j]!);
    }
    binary += part;
  }
  return btoa(binary);
}

/** Decodes standard base64 text into bytes. */
export function base64Decode(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/** Encodes a string or bytes as unpadded base64url (RFC 4648 §5). */
export function base64UrlEncode(input: string | Uint8Array): string {
  return base64Encode(typeof input === 'string' ? ENCODER.encode(input) : input)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** Decodes unpadded base64url text into bytes. */
export function base64UrlDecode(text: string): Uint8Array<ArrayBuffer> {
  if (!BASE64URL_RE.test(text) || text.length % 4 === 1) {
    throw new TypeError('invalid base64url encoding');
  }
  const padded = text.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(text.length / 4) * 4, '=');
  return base64Decode(padded);
}

/** Decodes unpadded base64url text into a UTF-8 string. */
export function base64UrlDecodeString(text: string): string {
  return DECODER.decode(base64UrlDecode(text));
}

/** Generates `length` cryptographically random bytes via Web Crypto. */
export function randomBytesWeb(length: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

/** Generates an RFC 4122 v4 UUID via Web Crypto. */
export function randomUuidWeb(): string {
  return globalThis.crypto.randomUUID();
}

/** Constant-time equality comparison over two byte arrays. */
export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

/** Computes the SHA-256 digest of a UTF-8 string or byte array. */
export async function sha256Bytes(input: string | Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', toBufferSource(input));
  return new Uint8Array(digest);
}

/** Computes the lowercase hex SHA-256 digest of a UTF-8 string or byte array. */
export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  return bytesToHex(await sha256Bytes(input));
}

/** Computes the unpadded base64url SHA-256 digest of a UTF-8 string or byte array. */
export async function sha256Base64Url(input: string | Uint8Array): Promise<string> {
  return base64UrlEncode(await sha256Bytes(input));
}

/** Derives an HMAC-SHA256 `CryptoKey` via RFC 5869 HKDF-SHA256. */
export async function hkdfSha256HmacKey(
  ikm: string | Uint8Array,
  salt: string | Uint8Array,
  info: string | Uint8Array,
  lengthBytes = 32,
): Promise<CryptoKey> {
  const baseKey = await globalThis.crypto.subtle.importKey('raw', toBufferSource(ikm), 'HKDF', false, ['deriveBits']);
  const derived = await globalThis.crypto.subtle.deriveBits(
    {name: 'HKDF', hash: 'SHA-256', salt: toBufferSource(salt), info: toBufferSource(info)},
    baseKey,
    lengthBytes * 8,
  );
  return globalThis.crypto.subtle.importKey('raw', derived, {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
}

/** Computes an HMAC-SHA256 tag as raw bytes. */
export async function hmacSha256Bytes(key: Uint8Array | CryptoKey, data: string | Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const hmacKey =
    key instanceof Uint8Array
      ? await globalThis.crypto.subtle.importKey('raw', toBufferSource(key), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign'])
      : key;
  const sig = await globalThis.crypto.subtle.sign('HMAC', hmacKey, toBufferSource(data));
  return new Uint8Array(sig);
}

/** Computes an HMAC-SHA256 tag encoded as standard base64. */
export async function hmacSha256Base64(key: Uint8Array | CryptoKey, data: string | Uint8Array): Promise<string> {
  return base64Encode(await hmacSha256Bytes(key, data));
}

/** Computes an HMAC-SHA256 tag encoded as unpadded base64url. */
export async function hmacSha256Base64Url(key: Uint8Array | CryptoKey, data: string | Uint8Array): Promise<string> {
  return base64UrlEncode(await hmacSha256Bytes(key, data));
}
