/**
 * @file The derivation of the pairwise `buyerId` from a verified open payment mandate and payment receipt.
 */

import {BUYER_ID_DOMAIN} from '../definitions.js';
import {sha256Base64Url, sha256Hex} from '../lib/web-crypto.js';
import type {ExtractBuyerIdInput} from './identities.js';

const SHA256_HASH_RE = /^sha256:[0-9a-f]{64}$/;

function normalizeIssuer(issuer: string): string {
  const trimmed = issuer.trim();
  let end = trimmed.length;
  while (end > 0 && trimmed.charCodeAt(end - 1) === 47) end -= 1;
  return trimmed.slice(0, end).toLowerCase();
}

async function computeJwkThumbprint(jwk: unknown): Promise<string | null> {
  if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk)) return null;
  const obj = jwk as Record<string, unknown>;
  const kty = typeof obj.kty === 'string' ? obj.kty : undefined;
  let canonical: Record<string, string> | undefined;
  if (kty === 'EC' && typeof obj.crv === 'string' && typeof obj.x === 'string' && typeof obj.y === 'string') {
    canonical = {crv: obj.crv, kty: 'EC', x: obj.x, y: obj.y};
  } else if (kty === 'OKP' && typeof obj.crv === 'string' && typeof obj.x === 'string') {
    canonical = {crv: obj.crv, kty: 'OKP', x: obj.x};
  } else if (kty === 'RSA' && typeof obj.e === 'string' && typeof obj.n === 'string') {
    canonical = {e: obj.e, kty: 'RSA', n: obj.n};
  } else if (kty === 'oct' && typeof obj.k === 'string') {
    canonical = {k: obj.k, kty: 'oct'};
  }
  if (!canonical) return null;
  return sha256Base64Url(JSON.stringify(canonical));
}

/**
 * Answers the persistent, pairwise, merchant-scoped `buyerId` (`sha256:<64-hex>`) of a verified AP2
 * `OpenPaymentMandate`, `PaymentReceipt`, or both, with no network call and no PII.
 *
 * - The processor-stamped `buyer_id` of the receipt wins, then the `buyer_id` of a mandate from the same issuer.
 * - When `mandate.iss` differs from `receipt.iss`, it hashes the wallet's `buyer_id` under `(merchantOrigin, iss)`,
 *   so an external wallet cannot spoof the `buyer_id` of another wallet or the processor.
 * - Otherwise it derives one from `(merchantOrigin, iss, sub)`, then from the RFC 7638 thumbprint of `cnf.jwk`.
 *   It answers `null` for a guest mandate with no buyer identifier.
 */
export async function extractBuyerId(input: ExtractBuyerIdInput): Promise<string | null> {
  const receiptId = input.receipt?.buyer_id?.trim();
  if (receiptId && SHA256_HASH_RE.test(receiptId)) return receiptId;

  const iss = input.mandate?.iss?.trim();
  const receiptIss = input.receipt?.iss?.trim();
  const isExternalWallet = Boolean(iss && receiptIss && normalizeIssuer(iss) !== normalizeIssuer(receiptIss));

  const audience = typeof input.receipt?.aud === 'string' ? input.receipt.aud : input.receipt?.aud?.[0];
  const merchant = input.merchantOrigin ?? (audience ? URL.parse(audience) : null);
  const origin = merchant && merchant.origin !== 'null' ? merchant.origin : null;

  const mandateBuyerId = input.mandate?.buyer_id?.trim();
  if (mandateBuyerId && SHA256_HASH_RE.test(mandateBuyerId)) {
    if (!isExternalWallet) return mandateBuyerId;
    if (!iss || !origin) return null;
    const normIss = normalizeIssuer(iss);
    const hex = await sha256Hex(`${BUYER_ID_DOMAIN}:${origin}:${normIss}:wallet-hash:${mandateBuyerId}`);
    return `sha256:${hex}`;
  }

  if (!iss || !origin) return null;
  const normIss = normalizeIssuer(iss);

  const sub = input.mandate?.sub?.trim();
  if (sub) {
    const normSub = !isExternalWallet && sub.includes('@') ? sub.toLowerCase() : sub;
    const hex = await sha256Hex(`${BUYER_ID_DOMAIN}:${origin}:${normIss}:${normSub}`);
    return `sha256:${hex}`;
  }

  const jkt = await computeJwkThumbprint(input.mandate?.cnf?.jwk);
  if (jkt) {
    const hex = await sha256Hex(`${BUYER_ID_DOMAIN}:${origin}:${normIss}:cnf:${jkt}`);
    return `sha256:${hex}`;
  }

  return null;
}
