/**
 * @file Delivery proof hashing (`computeProofHash`), the byte-exact `PROOF_EVIDENCE` protobuf helper, and dispute
 * submission types and protobuf conversions (`DisputeEvidenceFile`, `DisputeContest`, `SubmitDisputeEvidenceInput`,
 * `SubmitDisputeEvidenceResult`).
 */

import {createHash} from 'node:crypto';
import type {MessageInitShape} from '@bufbuild/protobuf';
import type {SubmitDisputeEvidenceRequestSchema} from '@getonlane/mcp-payments-proto/merchant/v1';
import type {
  DisputeEvidenceReceipt as ProtoDisputeEvidenceReceipt,
  DisputeEvidenceReceiptSchema,
  DisputeFile as ProtoDisputeFile,
  DisputeFileSchema,
  ProofEvidence as ProtoProofEvidence,
  ProofEvidenceSchema,
} from '@getonlane/mcp-payments-proto/processor/v1';
import type {Instant} from '../lib/instant.js';
import {canonicalJson, type JsonValue} from '../lib/json.js';
import {
  WireError,
  attributionStatusCodec,
  disputeEvidenceStatusCodec,
  disputeFileContentTypeCodec,
  instantFromProto,
  instantToProto,
  type AttributionStatus,
  type DisputeEvidenceStatus,
  type DisputeFileContentType,
} from '../lib/proto.js';

/**
 * The evidence of a delivery that the merchant keeps and hashes into a proof hash: the bytes of the delivered file, the
 * tool output, a carrier tracking number, a booking or confirmation reference, or an execution log. Bytes, a string,
 * or a plain JSON object or array.
 */
export type ProofEvidence = Uint8Array | string | {readonly [key: string]: JsonValue} | readonly JsonValue[];

/**
 * Answers the bytes that a proof hash covers and that a dispute sends: bytes as they are, a string as UTF-8, and JSON
 * as its RFC 8785 canonical text in UTF-8. Throws `TypeError` that names the path of a value that is not plain JSON,
 * and for a string with a lone surrogate.
 */
export function proofEvidenceText(evidence: Exclude<ProofEvidence, Uint8Array>): string {
  const canonical = canonicalJson(evidence);
  return typeof evidence === 'string' ? evidence : canonical;
}

/**
 * Answers the `sha256:<64 lowercase hex>` proof hash of `evidence`, which `closeCheckout`, `withReceipt` and
 * `updateCheckoutReceipt` take as `proofHash`. It hashes bytes as they are, a string as UTF-8, and a JSON object or
 * array as its RFC 8785 canonical text, the bytes that a dispute sends for the same evidence. Throws `TypeError` that
 * names the path of a value that is not plain JSON (a `Date`, a `Map`, a `Set`, a class instance, `undefined`, a
 * `bigint`, a function, a symbol, a number that is not finite, a lone surrogate).
 */
export function computeProofHash(evidence: ProofEvidence): string {
  const hash = createHash('sha256');
  if (evidence instanceof Uint8Array) hash.update(evidence);
  else hash.update(proofEvidenceText(evidence), 'utf8');
  return `sha256:${hash.digest('hex')}`;
}

/** One entry of the charge proof list of a checkout: a charge receipt id and the proof hash that the receipt carries. */
export type ChargeProof = {readonly charge_receipt_id: string; readonly proof_hash: string};

/**
 * Answers the charge proof list of `receipts`, in their order: one entry per receipt that carries a `proof_hash`. A
 * close without a proof hash on a checkout whose list is not empty delivers with `computeProofHash(list)`, and the
 * list is the evidence of that close in a dispute.
 */
export function chargeProofList(receipts: readonly {readonly id: string; readonly proof_hash?: string}[]): ChargeProof[] {
  return receipts.flatMap((r) => (r.proof_hash === undefined ? [] : [{charge_receipt_id: r.id, proof_hash: r.proof_hash}]));
}

/**
 * Converts evidence to the proto `ProofEvidence`: bytes as `data`, a string as `text`, JSON as its RFC 8785 canonical text,
 * the bytes that `computeProofHash` hashes. Throws `TypeError` for evidence that is not plain JSON.
 */
function toProto(evidence: ProofEvidence): MessageInitShape<typeof ProofEvidenceSchema> {
  if (evidence instanceof Uint8Array) return {content: {case: 'data', value: evidence}};
  return {content: {case: typeof evidence === 'string' ? 'text' : 'canonicalJson', value: proofEvidenceText(evidence)}};
}

/**
 * Reads a proto `ProofEvidence` back to local evidence that `computeProofHash` hashes to the hash of the bytes that
 * crossed the wire. Throws `WireError` for evidence with no member, and for `canonical_json` that is not the sorted-key
 * JSON text of an object or an array.
 */
function fromProto(evidence: ProtoProofEvidence | undefined, field: string): ProofEvidence {
  switch (evidence?.content.case) {
    case 'data':
      return new Uint8Array(evidence.content.value);
    case 'text':
      return evidence.content.value;
    case 'canonicalJson': {
      const text = evidence.content.value;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        throw new WireError(`${field}.canonical_json is not JSON`, {cause: err});
      }
      if (parsed === null || typeof parsed !== 'object' || canonicalJson(parsed) !== text) {
        throw new WireError(`${field}.canonical_json must be the sorted-key JSON text of an object or an array, as computeProofHash writes it`);
      }
      return parsed as ProofEvidence;
    }
    default:
      throw new WireError(`${field} needs exactly one of data, text and canonical_json`);
  }
}

/** The special case of the delivery evidence: a proto `ProofEvidence` and the local `ProofEvidence`, byte-exact. */
export const PROOF_EVIDENCE = {fromProto, toProto};

/** One supporting file of a contested dispute: the SDK form of the proto `DisputeFile`, with its bytes as `data`. */
export type DisputeEvidenceFile = {
  name: string;
  contentType: DisputeFileContentType;
  data: Uint8Array;
};

/**
 * A contest of a dispute: the SDK form of the proto `SubmitDisputeEvidenceRequest` without `disputeId` and
 * `idempotencyKey`. It holds a summary of 1 to 2000 characters, the evidence that the committed proof hash was made
 * from, and at most seven supporting files.
 */
export type DisputeContest = {
  summary: string;
  evidence: ProofEvidence;
  files?: readonly DisputeEvidenceFile[];
};

/**
 * The merchant's answer to a dispute: `contest` with a summary, the evidence that the committed proof hash was made
 * from, and files, or `accept` to concede it and return the funds. `lane.disputes.submitEvidence` takes it.
 */
export type SubmitDisputeEvidenceInput =
  | ({action: 'contest'} & DisputeContest)
  | {action: 'accept'; reason?: string};

/**
 * Lane's receipt of a dispute answer: the SDK form of the proto `DisputeEvidenceReceipt`. `attributionStatus` is
 * `verified` when `submittedProofHash`, the hash of the submitted evidence, matches `committedProofHash`, `mismatch`
 * when it does not, and `unverified` when the checkout committed no proof hash.
 */
export type SubmitDisputeEvidenceResult = {
  disputeId: string;
  status: DisputeEvidenceStatus;
  attributionStatus: AttributionStatus;
  submittedProofHash?: string;
  committedProofHash?: string;
  receivedAt?: Instant;
};

/** Converts a `DisputeEvidenceFile` to a proto `DisputeFile` init shape. */
export function disputeFileToProto(file: DisputeEvidenceFile, field = 'file'): MessageInitShape<typeof DisputeFileSchema> {
  return {
    name: file.name,
    contentType: disputeFileContentTypeCodec.toProto(file.contentType, `${field}.content_type`),
    data: file.data,
  };
}

/** Converts a proto `DisputeFile` to a `DisputeEvidenceFile`. */
export function disputeFileFromProto(file: ProtoDisputeFile, field = 'file'): DisputeEvidenceFile {
  return {
    name: file.name,
    contentType: disputeFileContentTypeCodec.fromProto(file.contentType, `${field}.content_type`),
    data: new Uint8Array(file.data),
  };
}

/** Converts a `DisputeContest` to a proto `SubmitDisputeEvidenceRequest` init shape. */
export function disputeContestToProto(
  disputeId: string,
  contest: DisputeContest,
  idempotencyKey?: string,
): MessageInitShape<typeof SubmitDisputeEvidenceRequestSchema> {
  return {
    disputeId,
    ...(idempotencyKey !== undefined ? {idempotencyKey} : {}),
    summary: contest.summary,
    evidence: PROOF_EVIDENCE.toProto(contest.evidence),
    files: (contest.files ?? []).map((f, i) => disputeFileToProto(f, `files[${i}]`)),
  };
}

/** Converts a proto `DisputeEvidenceReceipt` to a `SubmitDisputeEvidenceResult`. */
export function disputeReceiptFromProto(p: ProtoDisputeEvidenceReceipt, field = 'receipt'): SubmitDisputeEvidenceResult {
  return {
    disputeId: p.disputeId,
    status: disputeEvidenceStatusCodec.fromProto(p.status, `${field}.status`),
    attributionStatus: attributionStatusCodec.fromProto(p.attributionStatus, `${field}.attribution_status`),
    ...(p.submittedProofHash !== undefined ? {submittedProofHash: p.submittedProofHash} : {}),
    ...(p.committedProofHash !== undefined ? {committedProofHash: p.committedProofHash} : {}),
    ...(p.receivedAt ? {receivedAt: instantFromProto(p.receivedAt, `${field}.received_at`)} : {}),
  };
}

/** Converts a `SubmitDisputeEvidenceResult` to a proto `DisputeEvidenceReceipt` init shape. */
export function disputeReceiptToProto(r: SubmitDisputeEvidenceResult): MessageInitShape<typeof DisputeEvidenceReceiptSchema> {
  return {
    disputeId: r.disputeId,
    status: disputeEvidenceStatusCodec.toProto(r.status, 'receipt.status'),
    attributionStatus: attributionStatusCodec.toProto(r.attributionStatus, 'receipt.attribution_status'),
    ...(r.submittedProofHash !== undefined ? {submittedProofHash: r.submittedProofHash} : {}),
    ...(r.committedProofHash !== undefined ? {committedProofHash: r.committedProofHash} : {}),
    ...(r.receivedAt !== undefined ? {receivedAt: instantToProto(r.receivedAt, 'receipt.received_at')} : {}),
  };
}
