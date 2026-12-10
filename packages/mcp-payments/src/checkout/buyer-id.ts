/**
 * @file The derivation of the pairwise `buyerId` from a verified open payment mandate and payment receipt.
 */

import {createHash} from 'node:crypto';
import {BUYER_ID_DOMAIN} from '../definitions.js';
import type {ExtractBuyerIdInput} from './identities.js';

const SHA256_HASH_RE = /^sha256:[0-9a-f]{64}$/;

function normalizeIssuer(issuer: string): string {
  const trimmed = issuer.trim();
  let end = trimmed.length;
  while (end > 0 && trimmed.charCodeAt(end - 1) === 47) end -= 1;
  return trimmed.slice(0, end).toLowerCase();
}

function computeJwkThumbprint(jwk: unknown): string | null {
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
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('base64url');
}

/**
 * Resolves the persistent, pairwise merchant-scoped `buyerId` (`sha256:<64-hex>`)
 * client-side directly from a verified AP2 `OpenPaymentMandate` and/or `PaymentReceipt`
 * with zero network calls and zero PII.
 *
 * - Prefers the processor-stamped `buyer_id` on `PaymentReceipt` (or a same-issuer open payment mandate).
 * - Namespaces third-party wallet `mandate.buyer_id` claims under `(merchantOrigin, iss)`
 *   when `mandate.iss` differs from `receipt.iss` so external wallets cannot spoof another
 *   wallet's or processor's `buyer_id`.
 * - Falls back to deterministic derivation from `(merchantOrigin, iss, sub)` or RFC 7638
 *   holder-key thumbprint `(merchantOrigin, iss, cnf.jwk)` for offline or third-party wallets,
 *   returning `null` for anonymous guest mandates with no buyer identifier.
 */
export function extractBuyerId(input: ExtractBuyerIdInput): string | null {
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
    const hex = createHash('sha256')
      .update(`${BUYER_ID_DOMAIN}:${origin}:${normIss}:wallet-hash:${mandateBuyerId}`, 'utf8')
      .digest('hex');
    return `sha256:${hex}`;
  }

  if (!iss || !origin) return null;
  const normIss = normalizeIssuer(iss);

  const sub = input.mandate?.sub?.trim();
  if (sub) {
    const normSub = !isExternalWallet && sub.includes('@') ? sub.toLowerCase() : sub;
    const hex = createHash('sha256')
      .update(`${BUYER_ID_DOMAIN}:${origin}:${normIss}:${normSub}`, 'utf8')
      .digest('hex');
    return `sha256:${hex}`;
  }

  const jkt = computeJwkThumbprint(input.mandate?.cnf?.jwk);
  if (jkt) {
    const hex = createHash('sha256')
      .update(`${BUYER_ID_DOMAIN}:${origin}:${normIss}:cnf:${jkt}`, 'utf8')
      .digest('hex');
    return `sha256:${hex}`;
  }

  return null;
}
