import {create, createRegistry, ScalarType, type DescField, type DescMessage} from '@bufbuild/protobuf';
import {file_google_protobuf_empty, file_google_protobuf_struct, file_google_protobuf_timestamp, timestampFromMs} from '@bufbuild/protobuf/wkt';
import {file_mcp_payments_processor_v1_billing} from '@getonlane/mcp-payments-proto/processor/v1';
import {file_mcp_payments_processor_v1_cart} from '@getonlane/mcp-payments-proto/processor/v1';
import {file_mcp_payments_processor_v1_line_item} from '@getonlane/mcp-payments-proto/processor/v1';
import {file_mcp_payments_processor_v1_checkout} from '@getonlane/mcp-payments-proto/processor/v1';
import {file_mcp_payments_common_v1_common} from '@getonlane/mcp-payments-proto/common/v1';
import {file_mcp_payments_processor_v1_dispute} from '@getonlane/mcp-payments-proto/processor/v1';
import {file_mcp_payments_processor_v1_identity} from '@getonlane/mcp-payments-proto/processor/v1';
import {file_mcp_payments_processor_v1_mandate_signing} from '@getonlane/mcp-payments-proto/processor/v1';
import {file_mcp_payments_processor_v1_merchant} from '@getonlane/mcp-payments-proto/processor/v1';
import {file_mcp_payments_processor_v1_payment_method} from '@getonlane/mcp-payments-proto/processor/v1';
import {file_mcp_payments_processor_v1_payment_processor} from '@getonlane/mcp-payments-proto/processor/v1';
import {file_mcp_payments_processor_v1_wallet} from '@getonlane/mcp-payments-proto/processor/v1';
import {file_mcp_payments_registry_v1_registry} from '@getonlane/mcp-payments-proto/registry/v1';
import {file_mcp_payments_webhook_v1_webhook} from '@getonlane/mcp-payments-proto/webhook/v1';

export const LANE_FILES = [
  file_mcp_payments_common_v1_common,
  file_mcp_payments_processor_v1_cart,
  file_mcp_payments_processor_v1_line_item,
  file_mcp_payments_processor_v1_checkout,
  file_mcp_payments_processor_v1_billing,
  file_mcp_payments_processor_v1_identity,
  file_mcp_payments_processor_v1_payment_method,
  file_mcp_payments_processor_v1_dispute,
  file_mcp_payments_processor_v1_mandate_signing,
  file_mcp_payments_processor_v1_merchant,
  file_mcp_payments_processor_v1_payment_processor,
  file_mcp_payments_processor_v1_wallet,
  file_mcp_payments_registry_v1_registry,
  file_mcp_payments_webhook_v1_webhook,
];

export const registry = createRegistry(file_google_protobuf_empty, file_google_protobuf_struct, file_google_protobuf_timestamp, ...LANE_FILES);

export const laneMessages = (): DescMessage[] =>
  [...registry].filter((d): d is DescMessage => d.kind === 'message' && d.typeName.startsWith('mcp_payments.'));

export const laneEnums = () => [...registry].flatMap((d) => (d.kind === 'enum' && d.typeName.startsWith('mcp_payments.') ? [d] : []));

function sampleOf(f: Pick<DescField, 'scalar' | 'enum' | 'message'>, depth: number): unknown {
  if (f.message) return sampleMessage(f.message, depth + 1);
  if (f.enum) return f.enum.values.find((v) => v.number !== 0)!.number;
  switch (f.scalar) {
    case ScalarType.INT64:
      return 1500n;
    case ScalarType.STRING:
      return 'text';
    case ScalarType.BOOL:
      return true;
    case ScalarType.BYTES:
      return new Uint8Array([1, 2, 255]);
    default:
      return 7;
  }
}

/** A message of `desc` with every field set: the first member of each oneof, one item in each list and map. */
export function sampleMessage(desc: DescMessage, depth = 0): unknown {
  if (desc.typeName === 'google.protobuf.Timestamp') return timestampFromMs(Date.UTC(2026, 11, 8, 12, 0, 0, 250));
  if (desc.typeName === 'google.protobuf.Struct') return {a: 1, b: ['x', null, true], c: {d: 1.5}};
  const init: Record<string, unknown> = {};
  for (const m of desc.members) {
    if (m.kind === 'oneof') init[m.localName] = {case: m.fields[0]!.localName, value: sampleOf(m.fields[0]!, depth)};
    else if (m.fieldKind === 'list') init[m.localName] = [sampleOf(m, depth)];
    else if (m.fieldKind === 'map') init[m.localName] = {k: sampleOf(m, depth)};
    else init[m.localName] = sampleOf(m, depth);
  }
  return create(desc, init as never);
}
