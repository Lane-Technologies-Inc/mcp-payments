import {existsSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, resolve} from 'node:path';
import {describe, expect, it} from 'vitest';
import {
  MERCHANT_SERVICES,
  PAYMENT_PROCESSOR_SERVICES,
  PROCESSOR_SERVICES,
  SERVICE_CODEGEN,
  SERVICE_DEFINITIONS,
  WALLET_SERVICES,
} from './services.js';

const require = createRequire(import.meta.url);
const PROTO_PKG_DIR = dirname(require.resolve('@getonlane/mcp-payments-proto/package.json'));

describe('service definitions and codegen provenance', () => {
  it('exposes all 13 services across the three domains with matching proto source files', () => {
    expect(Object.keys(MERCHANT_SERVICES)).toHaveLength(8);
    expect(Object.keys(PAYMENT_PROCESSOR_SERVICES)).toHaveLength(4);
    expect(Object.keys(WALLET_SERVICES)).toHaveLength(1);
    expect(Object.keys(PROCESSOR_SERVICES)).toHaveLength(13);
    expect(SERVICE_DEFINITIONS).toHaveLength(13);

    expect(SERVICE_CODEGEN).toEqual({
      packageName: '@getonlane/mcp-payments-proto',
      command: 'buf generate',
      bufConfig: 'buf.yaml',
      genConfig: 'buf.gen.yaml',
      plugin: '@bufbuild/protoc-gen-es',
      protoRoot: 'proto',
      generatedRoot: 'src/gen',
    });

    expect(existsSync(resolve(PROTO_PKG_DIR, SERVICE_CODEGEN.bufConfig))).toBe(true);
    expect(existsSync(resolve(PROTO_PKG_DIR, SERVICE_CODEGEN.genConfig))).toBe(true);

    const byDomain = {merchant: 0, payment_processor: 0, wallet: 0};
    for (const def of SERVICE_DEFINITIONS) {
      byDomain[def.domain] += 1;
      expect(PROCESSOR_SERVICES[def.key]).toBe(def.service);
      expect(def.typeName).toBe(`mcp_payments.processor.v1.${def.name}`);
      expect(def.protoPackage).toBe('mcp_payments.processor.v1');
      expect(def.generatedModule).toBe('@getonlane/mcp-payments-proto/processor/v1');
      expect(existsSync(resolve(PROTO_PKG_DIR, def.protoFile))).toBe(true);
      expect(def.methods.length).toBeGreaterThan(0);
      for (const method of def.methods) {
        expect(method.path).toBe(`/${def.typeName}/${method.name}`);
        expect(method.inputType).toMatch(/^mcp_payments\.processor\.v1\./);
        expect(method.outputType).toMatch(/^mcp_payments\.processor\.v1\./);
        expect(['unspecified', 'no_side_effects', 'idempotent']).toContain(method.idempotency);
      }
    }
    expect(byDomain).toEqual({merchant: 8, payment_processor: 4, wallet: 1});
  });

  it('maps each domain to its protobuf source file and exposes method idempotency', () => {
    const byName = Object.fromEntries(SERVICE_DEFINITIONS.map((d) => [d.name, d]));
    expect(byName['CheckoutService']?.protoFile).toBe('proto/mcp_payments/processor/v1/merchant.proto');
    expect(byName['ProcessorSessionService']?.protoFile).toBe('proto/mcp_payments/processor/v1/payment_processor.proto');
    expect(byName['WalletService']?.protoFile).toBe('proto/mcp_payments/processor/v1/wallet.proto');

    const getCheckout = byName['CheckoutService']?.methods.find((m) => m.name === 'GetCheckout');
    expect(getCheckout).toEqual({
      name: 'GetCheckout',
      localName: 'getCheckout',
      path: '/mcp_payments.processor.v1.CheckoutService/GetCheckout',
      inputType: 'mcp_payments.processor.v1.GetCheckoutRequest',
      outputType: 'mcp_payments.processor.v1.GetCheckoutResponse',
      idempotency: 'no_side_effects',
    });

    const archiveLineItem = byName['LineItemService']?.methods.find((m) => m.name === 'ArchiveLineItem');
    expect(archiveLineItem?.idempotency).toBe('idempotent');
  });
});
