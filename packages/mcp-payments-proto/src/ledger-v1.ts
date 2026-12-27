/**
 * @file Generated `mcp_payments.ledger.v1` protobuf schemas and service descriptors: the quote ledger calls that a
 * merchant makes to the processor, and the calls that a wallet makes at the URL of one revision.
 */

import {QuoteLedgerService, RevisionService} from './gen/mcp_payments/ledger/v1/ledger_pb.js';

export * from './gen/mcp_payments/ledger/v1/ledger_pb.js';

/** The two services of `proto/mcp_payments/ledger/v1/ledger.proto`. */
export const LEDGER_SERVICES = Object.freeze({
  quote: QuoteLedgerService,
  revision: RevisionService,
});
