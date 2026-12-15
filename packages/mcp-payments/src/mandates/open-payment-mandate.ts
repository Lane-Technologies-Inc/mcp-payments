/**
 * @file The user-signed open payment mandate that the buyer's wallet issues, and the readers of its claims.
 */

import type {PaymentEnvironment} from '../definitions.js';
import type {RecurrenceFrequency} from '../lib/proto.js';
import type {Instant} from '../lib/instant.js';
import {type BuyerInfo, normalizeBuyerInfo} from '../lib/buyer-fields.js';
import {decodeSdJwtClaims} from '../lib/sd-jwt.js';

/** The AP2 v0.2 constraints of an open payment mandate, keyed by constraint type. Every amount is integer cents. */
export type OpenPaymentMandateConstraints = {
  /** The most the processor bills under the mandate. The merchant never reads it. */
  'payment.budget': {max: number; currency: string};
  /** The schedule of the cart's recurring line; absent on a cart without one. */
  'payment.agent_recurrence'?: {frequency: RecurrenceFrequency; max_occurrences?: number};
  /** The range of one payment. */
  'payment.amount_range'?: {currency: string; max: number; min?: number};
  /** The merchant resources the processor may pay; the merchant refuses a mandate that does not name it. */
  'payment.allowed_payees': {allowed: readonly string[]};
  /** The `cart_hash` of the cart mandate the buyer approved. */
  'payment.reference': {conditional_transaction_id: string};
  /** The window in which the processor may execute a payment. */
  'payment.execution_date'?: {not_before: Instant; not_after: Instant};
};

/**
 * A user-signed AP2 v0.2 open payment mandate. The processor named by `aud` executes payments under its
 * constraints until `exp`. Nothing refreshes it: a new user-signed open mandate replaces it, and the processor
 * accepts the replacement only with the rejection receipt it issued for this one.
 */
export type OpenPaymentMandate = {
  vct: 'mandate.payment.open.1';
  iss: string;
  sub: string;
  /** The client id of the processor that executes payments under the mandate. */
  aud: string;
  jti: string;
  iat: number;
  exp: number;
  checkout_id: string;
  environment?: PaymentEnvironment;
  /** The top-up that this mandate approves; a mandate for a top-up names it, and any other mandate omits it. */
  reauthorization_id?: string;
  constraints: OpenPaymentMandateConstraints;
  /** Persistent, zero-PII pairwise merchant-scoped buyer ID (`sha256:<64-hex>`). */
  buyer_id?: string;
  /** SD-JWT key confirmation (`cnf.jwk`) of a passkey-bound wallet. */
  cnf?: {jwk?: Record<string, unknown>};
  /** Buyer fields the wallet disclosed, inline or through RFC 9901 SD-JWT selective disclosure. */
  buyer?: BuyerInfo;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/** Reads an `OpenPaymentMandate` from the claims of a mandate whose shape was checked, with the disclosed buyer fields. */
export function openPaymentMandateFromClaims(payload: Record<string, unknown>): OpenPaymentMandate {
  const p = payload as Record<string, unknown> & OpenPaymentMandate;
  const buyer = normalizeBuyerInfo(payload);
  return {
    vct: p.vct,
    iss: p.iss,
    sub: p.sub,
    aud: p.aud,
    jti: p.jti,
    iat: p.iat,
    exp: p.exp,
    checkout_id: p.checkout_id,
    ...(p.environment === 'sandbox' || p.environment === 'live' ? {environment: p.environment} : {}),
    ...(isText(p.reauthorization_id) ? {reauthorization_id: p.reauthorization_id} : {}),
    constraints: p.constraints,
    ...(isText(p.buyer_id) ? {buyer_id: p.buyer_id} : {}),
    ...(isRecord(p.cnf) ? {cnf: p.cnf} : {}),
    ...(buyer ? {buyer} : {}),
  };
}

/** Decodes an open payment mandate that Lane already verified, without a signature check. */
export function decodeOpenPaymentMandate(jws: string): OpenPaymentMandate {
  return openPaymentMandateFromClaims(decodeSdJwtClaims(jws));
}
