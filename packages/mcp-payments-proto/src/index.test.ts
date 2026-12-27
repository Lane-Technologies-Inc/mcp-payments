import {execFileSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {delimiter, join} from 'node:path';
import {create, fromBinary, fromJson, toBinary, toJson} from '@bufbuild/protobuf';
import {MethodOptions_IdempotencyLevel} from '@bufbuild/protobuf/wkt';
import {describe, expect, it} from 'vitest';
import {ProviderSchema, RefusalCode, RefusalSchema} from './index.js';
import {VariablePriceSchema} from './gen/mcp_payments/common/v1/common_pb.js';
import {
  ChargeItemSchema,
  ChargeReceiptSchema,
  EmitChargeRequestSchema,
  FreezeQuoteRequestSchema,
  MERCHANT_SERVICES,
  OpenCheckoutRequestSchema,
  SupportedPaymentMethodsSchema,
  UpdateCheckoutPricingRequestSchema,
} from './merchant-v1.js';
import * as processorV1 from './processor-v1.js';
import {CreateCheckoutRequestSchema, PROCESSOR_SERVICES, UpdateCheckoutPricingRequestSchema as ProcessorUpdateCheckoutPricingRequestSchema} from './processor-v1.js';
import {PaymentInstrumentSchema, WALLET_SERVICES} from './wallet-v1.js';
import {LEDGER_SERVICES} from './ledger-v1.js';

const root = join(__dirname, '..');
const bin = join(root, 'node_modules', '.bin');

const ALL_SERVICES = [
  ...Object.values(MERCHANT_SERVICES),
  ...Object.values(PROCESSOR_SERVICES),
  ...Object.values(WALLET_SERVICES),
];

describe('@getonlane/mcp-payments-proto', () => {
  it('exposes only @bufbuild/protobuf as a runtime dependency', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies)).toEqual(['@bufbuild/protobuf']);
  });

  it('defines 11 focused services and 48 unary RPCs', () => {
    expect(ALL_SERVICES).toHaveLength(11);
    const totalRpcs = ALL_SERVICES.reduce((sum, s) => sum + s.methods.length, 0);
    expect(totalRpcs).toBe(48);
  });

  it('carries the quote ledger in two services: the merchant calls and the wallet calls at the URL of a revision, whose requests name no checkout', () => {
    expect(LEDGER_SERVICES.quote.methods.map((m) => m.name)).toEqual(['PutLine', 'GetQuote', 'Reserve', 'Charge', 'Finish', 'Release', 'CloseQuote', 'CancelQuote', 'CancelSubscription']);
    expect(LEDGER_SERVICES.revision.methods.map((m) => m.name)).toEqual(['GetRevision', 'SubmitWalletUpdate', 'DeclineRevision']);
    for (const m of LEDGER_SERVICES.revision.methods) expect(m.input.fields.map((f) => f.name)).not.toContain('checkout_id');
  });

  it('serves the wallet only through mcp_payments.wallet.v1.CheckoutService, whose requests name no checkout', () => {
    expect(Object.values(WALLET_SERVICES).map((s) => s.typeName)).toEqual(['mcp_payments.wallet.v1.CheckoutService']);
    expect(WALLET_SERVICES.checkout.methods.map((m) => m.name)).toEqual(['GetCheckout', 'SubmitApproval', 'Decline', 'Revoke']);
    for (const m of WALLET_SERVICES.checkout.methods) {
      expect(m.input.fields.map((f) => f.name)).not.toContain('checkout_id');
    }
    expect(PaymentInstrumentSchema.oneofs[0]!.fields.map((f) => f.name)).toEqual(['held_authorization', 'processor_token', 'vaulted_card']);
  });

  it('refuses an unaccepted wallet, a declined instrument, a missing rejection receipt and a declined top-up with their own codes', () => {
    expect(RefusalCode.WALLET_NOT_ACCEPTED).toBe(27);
    expect(RefusalCode.INSTRUMENT_DECLINED).toBe(28);
    expect(RefusalCode.REJECTION_RECEIPT_MISSING).toBe(29);
    expect(RefusalCode.TOP_UP_DECLINED).toBe(31);
    expect(RefusalCode.DISPUTE_OPEN).toBe(30);
    expect(RefusalCode.IDEMPOTENCY_KEY_REUSED).toBe(33);
  });

  it('marks OpenCheckout, CloseCheckout, CancelCheckout and UpdateCheckoutReceipt as IDEMPOTENT', () => {
    const methods = MERCHANT_SERVICES.checkout.method;
    expect(methods.openCheckout.idempotency).toBe(MethodOptions_IdempotencyLevel.IDEMPOTENT);
    expect(methods.closeCheckout.idempotency).toBe(MethodOptions_IdempotencyLevel.IDEMPOTENT);
    expect(methods.cancelCheckout.idempotency).toBe(MethodOptions_IdempotencyLevel.IDEMPOTENT);
    expect(methods.updateCheckoutReceipt.idempotency).toBe(MethodOptions_IdempotencyLevel.IDEMPOTENT);
  });

  it('puts the merchant services in mcp_payments.merchant.v1 and the processor services in mcp_payments.processor.v1', () => {
    expect(Object.values(MERCHANT_SERVICES).map((s) => s.typeName)).toEqual([
      'mcp_payments.merchant.v1.QuoteService',
      'mcp_payments.merchant.v1.LineItemService',
      'mcp_payments.merchant.v1.CheckoutService',
      'mcp_payments.merchant.v1.BillingService',
      'mcp_payments.merchant.v1.IdentityService',
      'mcp_payments.merchant.v1.DisputeService',
      'mcp_payments.merchant.v1.MandateSigningService',
    ]);
    expect(Object.values(PROCESSOR_SERVICES).map((s) => s.typeName)).toEqual([
      'mcp_payments.processor.v1.CheckoutService',
      'mcp_payments.processor.v1.BillingService',
      'mcp_payments.processor.v1.DisputeService',
    ]);
    expect(MERCHANT_SERVICES.quote.method.freezeQuote.name).toBe('FreezeQuote');
    expect(MERCHANT_SERVICES.checkout.method.openCheckout.name).toBe('OpenCheckout');
    expect(PROCESSOR_SERVICES.checkout.method.createCheckout.name).toBe('CreateCheckout');
  });

  it('prices a variable line as exactly one of a metered rate and an open amount with a cap per charge', () => {
    expect(VariablePriceSchema.oneofs.map((o) => [o.name, o.fields.map((f) => f.name)])).toEqual([['kind', ['rate', 'open']]]);
    expect(VariablePriceSchema.fields.map((f) => f.name)).not.toContain('estimated_units');
    expect(VariablePriceSchema.field.rate.message!.fields.map((f) => f.name)).toEqual(['unit', 'unit_price_cents', 'per_units', 'estimated_units']);
    expect(VariablePriceSchema.field.open.message!.fields.map((f) => f.name)).toEqual(['max_cents_per_charge']);
  });

  it('carries the proof hash of a charge on the charge, the batch item and the signed receipt, and replaces it with UpdateChargeReceipt', () => {
    for (const schema of [EmitChargeRequestSchema, ChargeItemSchema, ChargeReceiptSchema]) {
      expect(schema.fields.map((f) => f.name)).toContain('proof_hash');
    }
    expect(ChargeReceiptSchema.fields.map((f) => f.name)).toContain('prior_proof_hashes');
    expect(MERCHANT_SERVICES.billing.methods.map((m) => m.name)).toEqual(['EmitCharge', 'EmitCharges', 'EmitSubscription', 'CancelSubscription', 'UpdateChargeReceipt']);
    expect(MERCHANT_SERVICES.billing.method.updateChargeReceipt.input.fields.map((f) => f.name)).toEqual([
      'checkout_id',
      'actor',
      'charge_receipt_id',
      'proof_hash',
      'client_signing',
      'signed_mandates',
    ]);
  });

  it('freezes a quote with the payment methods that the merchant supports: wallet issuers and the hosted card checkout', () => {
    expect(FreezeQuoteRequestSchema.field.supportedPaymentMethods.number).toBe(16);
    expect(SupportedPaymentMethodsSchema.fields.map((f) => [f.name, f.number])).toEqual([
      ['wallets', 1],
      ['hosted_card', 2],
    ]);
    const req = create(FreezeQuoteRequestSchema, {quoteId: 'q', supportedPaymentMethods: {wallets: ['https://id.getonlane.com'], hostedCard: true}});
    const decoded = fromBinary(FreezeQuoteRequestSchema, toBinary(FreezeQuoteRequestSchema, req));
    expect(decoded.supportedPaymentMethods).toMatchObject({wallets: ['https://id.getonlane.com'], hostedCard: true});
    expect(create(FreezeQuoteRequestSchema, {quoteId: 'q'}).supportedPaymentMethods).toBeUndefined();
  });

  it('names the payment methods only in the frozen cart: no approval rails on a checkout, a pricing update or a processor checkout', () => {
    for (const schema of [OpenCheckoutRequestSchema, UpdateCheckoutPricingRequestSchema, CreateCheckoutRequestSchema, ProcessorUpdateCheckoutPricingRequestSchema]) {
      expect(schema.fields.map((f) => f.name)).not.toContain('payment_methods');
    }
    expect(Object.keys(processorV1)).not.toContain('PaymentMethodRail');
  });

  it('has no processor_unavailable refusal and refuses a checkout of an unfrozen quote with quote_not_frozen', () => {
    expect(Object.keys(RefusalCode)).not.toContain('PROCESSOR_UNAVAILABLE');
    expect(RefusalCode.QUOTE_NOT_FROZEN).toBe(26);
  });

  it('round-trips protobuf binary and JSON serialization', () => {
    const req = create(CreateCheckoutRequestSchema, {
      checkoutId: 'chk_proto_test',
      cartMandateJws: 'header.payload.sig',
    });
    const decoded = fromBinary(CreateCheckoutRequestSchema, toBinary(CreateCheckoutRequestSchema, req));
    expect(decoded.checkoutId).toBe('chk_proto_test');
    expect(decoded.cartMandateJws).toBe('header.payload.sig');

    const refusal = create(RefusalSchema, {code: RefusalCode.NOT_FOUND, message: 'missing'});
    const json = toJson(RefusalSchema, refusal);
    const roundTripped = fromJson(RefusalSchema, json);
    expect(roundTripped.code).toBe(RefusalCode.NOT_FOUND);
    expect(roundTripped.message).toBe('missing');

    const provider = fromJson(ProviderSchema, {
      id: 'acme',
      displayName: 'Acme',
      role: 'ROLE_PROCESSOR',
      baseUrl: 'https://pay.acme.example',
      protocol: 'PROTOCOL_CONNECT',
      authScheme: 'AUTH_SCHEME_BEARER_API_KEY',
      apiVersion: '2026-12-08',
      apiVersionHeader: 'mcp-payments-version',
    });
    expect(provider.id).toBe('acme');
  });

  it('passes buf lint and proto:check', () => {
    const env = {...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`};
    execFileSync(join(bin, 'buf'), ['lint'], {cwd: root, env, stdio: 'pipe'});
    const localProtoCheck = join(root, '.github/scripts/proto-check.mjs');
    const protoCheck = existsSync(localProtoCheck)
      ? localProtoCheck
      : join(root, '../../.github/scripts/proto-check.mjs');
    execFileSync(process.execPath, [protoCheck], {cwd: root, env, stdio: 'pipe'});
  });
});
