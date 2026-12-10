/**
 * @file Reads the prepared mandates of a Connect `SigningRequired` answer, checks each one against the call that the
 * merchant made, and signs them with a local `Signer` (`keySigner` or `hookSigner`).
 */

import type {MessageInitShape} from '@bufbuild/protobuf';
import type {SignedMandateSchema} from '@getonlane/mcp-payments-proto/common/v1';
import {mandateKindCodec, type SignableMandateKind, type SignedMandate, type UnsignedMandate, type WireUnsignedMandate} from '../lib/proto.js';
import {LaneManagedApiError} from '../transport/connect.js';
import type {Signer} from './signers.js';

const TEXT_DECODER = new TextDecoder('utf-8', {fatal: true});

const badAnswer = (message: string) => new LaneManagedApiError(502, message, undefined, {code: 'internal'});

/**
 * Answers, for each mandate kind that one rpc signs, the check of a prepared mandate against the call: the name of
 * the first field that does not match, or `undefined`.
 */
export type PreparedChecks = Partial<Record<SignableMandateKind, (mandate: UnsignedMandate) => string | undefined>>;

/**
 * Decodes the unsigned mandates of a `SigningRequired` answer. Throws `LaneManagedApiError` with status 502 and code
 * `internal` for an empty list, a blank `jwt_type`, or claims that are not UTF-8 JSON of an object.
 */
export function parseUnsignedMandates(mandates: readonly WireUnsignedMandate[], field = 'signing_required'): UnsignedMandate[] {
  if (mandates.length === 0) throw badAnswer(`${field}.mandates must contain at least one mandate`);
  return mandates.map((m, i) => {
    const at = `${field}.mandates[${i}]`;
    const jwtType = m.jwtType.trim();
    if (!jwtType) throw badAnswer(`${at}.jwt_type is required`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(TEXT_DECODER.decode(m.canonicalClaimsJson));
    } catch {
      throw badAnswer(`${at}.canonical_claims_json must be valid UTF-8 JSON`);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw badAnswer(`${at}.canonical_claims_json must encode a JSON object`);
    }
    const kind = typeof m.kind === 'number' ? mandateKindCodec.fromProto(m.kind, `${at}.kind`) : m.kind;
    return {kind, jwtType, claims: parsed as Readonly<Record<string, unknown>>, canonicalClaimsJson: m.canonicalClaimsJson};
  });
}

/** Converts locally signed mandates to proto `SignedMandate` init shapes. */
export function signedMandatesToProto(mandates: readonly SignedMandate[]): MessageInitShape<typeof SignedMandateSchema>[] {
  return mandates.map((m) => ({kind: mandateKindCodec.toProto(m.kind), jws: m.jws}));
}

/**
 * Answers the mandates of the `SigningRequired` answer of `rpc` after it checks every one against the call: each kind
 * in `checks` comes exactly once and no other kind comes, each check passes, and each `checkout_id` claim equals the
 * `checkout_id` of the answer when the answer sets one. A failed check throws `LaneManagedApiError` with status 502
 * and code `internal` that names the field and no claim value.
 */
export function checkPreparedMandates(
  rpc: string,
  answer: {readonly mandates: readonly WireUnsignedMandate[]; readonly checkoutId?: string},
  checks: PreparedChecks,
): UnsignedMandate[] {
  const field = `${rpc}.signing_required`;
  const mandates = parseUnsignedMandates(answer.mandates, field);
  const seen = new Set<SignableMandateKind>();
  for (const [i, m] of mandates.entries()) {
    const check = checks[m.kind];
    if (!check) throw badAnswer(`${field}.mandates[${i}].kind names a mandate that ${rpc} does not sign`);
    if (seen.has(m.kind)) throw badAnswer(`${field}.mandates[${i}].kind repeats a mandate kind`);
    seen.add(m.kind);
    let mismatch: string | undefined;
    try {
      mismatch = check(m) ?? (answer.checkoutId && m.claims.checkout_id !== answer.checkoutId ? 'checkout_id' : undefined);
    } catch {
      throw badAnswer(`${field}.mandates[${i}] prepares claims that do not form a ${m.kind} mandate`);
    }
    if (mismatch) throw badAnswer(`${field}.mandates[${i}] prepares a ${m.kind} mandate whose ${mismatch} does not match the call`);
  }
  const missing = Object.keys(checks).filter((k) => !seen.has(k as SignableMandateKind));
  if (missing.length > 0) throw badAnswer(`${field}.mandates lacks the ${missing.join(', ')} mandate that ${rpc} signs`);
  return mandates;
}

/** Signs each checked mandate with `signer`. Throws `TypeError` when the signer answers an empty JWS. */
export function signMandates(mandates: readonly UnsignedMandate[], signer: Signer): Promise<SignedMandate[]> {
  return Promise.all(
    mandates.map(async (m) => {
      const jws = await signer.sign({jwtType: m.jwtType, toJwtClaims: () => ({...m.claims})});
      if (typeof jws !== 'string' || jws.trim() === '') throw new TypeError(`signer.sign answered an empty JWS for a ${m.kind} mandate`);
      return {kind: m.kind, jws: jws.trim()};
    }),
  );
}
