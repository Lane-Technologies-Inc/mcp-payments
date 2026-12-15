/**
 * @file Line item definitions, hashing, wire conversions, the `LaneLineItems` contract and `HttpLineItems` over
 * `LineItemService`.
 */

import {createHash} from 'node:crypto';
import type {JsonObject, MessageInitShape} from '@bufbuild/protobuf';
import type {Transport} from '@connectrpc/connect';
import type {LineItemPriceSchema} from '@getonlane/mcp-payments-proto/common/v1';
import type {
  AddQuoteLineRequest,
  CreateLineItemRequest,
  CreateLineItemRequestSchema,
  Fulfillment as ProtoFulfillment,
  FulfillmentSchema,
  LineItemDefinition as ProtoLineItemDefinition,
  LineItemDefinitionSchema,
  LineItemInput as ProtoLineItemInput,
  LineItemInputSchema,
  LineItemMetadataSchema,
  LineItemRecord,
  LineItemSyncResult as ProtoLineItemSyncResult,
  LineItemUpload,
  LineItemUploadSchema,
  UpdateLineItemRequest as ProtoLineItemPatch,
} from '@getonlane/mcp-payments-proto/merchant/v1';
import {normalizeJsonExtensions, stableJson, type JsonExtensions} from '../lib/json.js';
import {
  WireError,
  buyerFieldCodec,
  jsonObject,
  lineItemSyncModeCodec,
  type BuyerField,
  type LineItemSyncMode,
} from '../lib/proto.js';
import {LanePaymentsError, answerOf, processorClients, type ProcessorClients} from '../transport/connect.js';
import {BasePrice, DiscountPrice, priceOf, type LineItem, type LineItemPrice} from './prices.js';

/**
 * Merchant-private string values of a line item definition, for example an internal SKU. A cart mandate does not carry
 * them, and `lineItemHash` leaves them out.
 */
export type LineItemMetadata = Readonly<Record<string, string>>;

/** The fulfillment rules of a line item definition: the buyer fields that the wallet must disclose. */
export type LineItemFulfillment = {
  /** Buyer fields this line item needs; committed into `CartMandate.requested_buyer_fields` and verified on `OpenPaymentMandate.buyer`. */
  requiredBuyerFields?: readonly BuyerField[];
};

/**
 * A line item definition as a merchant writes it. `defineLineItem` checks it, trims its text fields and fills the
 * defaults.
 */
export type LineItemDefinitionInput = {
  /** Unique, stable line item identifier. */
  id: string;
  /** Human-readable line item title shown in approval UI (defaults to `id` when `extensions` is provided). */
  title?: string;
  /** Optional plain-language description of what the buyer receives. */
  description?: string;
  /**
   * Free-form structured JSON data extensions (nested objects/arrays/primitives) preserved on
   * `CartMandate.line_items[].extensions` and in Lane's store so merchants can define line items and quotes
   * freely and Lane Pay can parse them server-side.
   */
  extensions?: JsonExtensions;
  /** The buyer fields that the wallet must disclose. */
  fulfillment?: LineItemFulfillment;
  /**
   * Merchant-private key-value metadata (e.g. internal ERP/warehouse SKU).
   * NEVER exposed in buyer-facing `CartMandate`.
   */
  metadata?: LineItemMetadata;
  /** Monotonic line item version (defaults to `1`). */
  version?: number;
};

/**
 * A discount or promotion line item input. `new DiscountLineItem(...)` validates it and binds it to the target line
 * item `appliesToLineItemId`.
 */
export type DiscountLineItemInput = LineItemDefinitionInput & {
  /** Line item identifier in the quote that this discount or promotion applies to. */
  appliesToLineItemId: string;
};

/**
 * A checked line item definition, as `defineLineItem` answers it. Every field has its value or its default. A
 * definition carries no price: each quote entry carries its own.
 */
export type LineItemDefinition = {
  readonly id: string;
  readonly version: number;
  readonly title: string;
  readonly description?: string;
  readonly extensions?: JsonExtensions;
  readonly fulfillment: LineItemFulfillment;
  readonly metadata?: LineItemMetadata;
};

function normalizeBaseLineItem(input: LineItemDefinition | LineItemDefinitionInput): LineItemDefinition {
  if (!input || typeof input !== 'object') throw new TypeError('line item definition must be an object');

  const id = typeof input.id === 'string' ? input.id.trim() : '';
  if (!id) throw new TypeError('lineItem.id must be a non-empty string');
  const extensions = normalizeJsonExtensions(input.extensions, `line item "${id}" extensions`);
  const rawTitle = typeof input.title === 'string' ? input.title.trim() : '';
  const title = rawTitle || (extensions ? id : '');
  if (!title) throw new TypeError(`line item "${id}" requires a non-empty title`);
  const description =
    typeof input.description === 'string' && input.description.trim() !== ''
      ? input.description.trim()
      : undefined;

  const metadata = normalizeMetadata(input.metadata);

  const requiredBuyerFields = input.fulfillment?.requiredBuyerFields
    ? [...new Set(input.fulfillment.requiredBuyerFields)]
    : undefined;
  if (requiredBuyerFields) {
    for (const field of requiredBuyerFields) {
      if (!(buyerFieldCodec.values as readonly unknown[]).includes(field)) {
        throw new RangeError(`line item "${id}" unknown requiredBuyerField: ${String(field)}`);
      }
    }
  }

  const version = input.version ?? 1;
  if (!Number.isInteger(version) || version < 1) {
    throw new RangeError(`line item "${id}" version must be a positive integer`);
  }

  const fulfillment: LineItemDefinition['fulfillment'] = requiredBuyerFields ? {requiredBuyerFields} : {};

  return {
    id,
    version,
    title,
    ...(description ? {description} : {}),
    ...(extensions ? {extensions} : {}),
    fulfillment,
    ...(metadata ? {metadata} : {}),
  };
}

/**
 * A discount or promotion line item definition that carries `appliesToLineItemId`. Only a `DiscountLineItem` can be
 * paired with a `DiscountPrice` on a quote line, and a `DiscountLineItem` accepts only a `DiscountPrice`.
 */
export class DiscountLineItem implements LineItemDefinition {
  readonly #discount = true;
  declare readonly id: string;
  declare readonly version: number;
  declare readonly title: string;
  declare readonly description?: string;
  declare readonly extensions?: JsonExtensions;
  declare readonly fulfillment: LineItemFulfillment;
  declare readonly metadata?: LineItemMetadata;
  /** Line item identifier on the quote that this discount applies to. */
  readonly appliesToLineItemId: string;

  constructor(input: DiscountLineItem | DiscountLineItemInput) {
    void this.#discount;
    const base = normalizeBaseLineItem(input);
    const target = typeof input.appliesToLineItemId === 'string' ? input.appliesToLineItemId.trim() : '';
    if (!target) {
      throw new TypeError(`discount line item "${base.id}" requires a non-empty appliesToLineItemId`);
    }
    if (target === base.id) {
      throw new RangeError(`discount line item "${base.id}" cannot apply to itself`);
    }
    Object.assign(this, base);
    this.appliesToLineItemId = target;
    Object.freeze(this);
  }
}

/** Answers `true` when `lineItem` is a constructed `DiscountLineItem`. */
export function isDiscountLineItem(lineItem: unknown): lineItem is DiscountLineItem {
  return lineItem instanceof DiscountLineItem;
}

/**
 * One quote or checkout line item: a catalog `lineItemId`, an inline `LineItemDefinition` /
 * `DiscountLineItem`, or an ad-hoc line item definition.
 */
export type LineItemInput = {
  /** Registered line item identifier to resolve from `LineItemService`. */
  lineItemId?: string;
  /** Inline `LineItemDefinition`, `LineItemDefinitionInput`, `DiscountLineItem`, or catalog line item id string. */
  item?: string | LineItemDefinition | LineItemDefinitionInput | DiscountLineItem;
  /** Ad-hoc line item identifier when not referencing a catalog line item or passing `item`. */
  id?: string;
  /** Ad-hoc line item title shown in buyer approval UI (defaults to `id` when `extensions` is provided). */
  title?: string;
  /** Optional ad-hoc line item description. */
  description?: string;
  /** Monotonic version for an ad-hoc line item (defaults to `1`). */
  version?: number;
  /** Fulfillment requirements for an ad-hoc line item. */
  fulfillment?: LineItemFulfillment;
  /** Quantity of this line item (defaults to `1`). The buyer sees it; it does not multiply `price`. */
  quantity?: number;
  /**
   * The price of the whole line for its `quantity`, not a unit price: integer cents for a fixed price (`500`), or a
   * `price.variable`, `price.recurring`, `price.discount` or `price.fixed` builder. Three seats at $5 each are
   * `{quantity: 3, price: 1500}`. Give exactly one of `price` and `priceId`.
   */
  price?: number | LineItemPrice;
  /**
   * The id (`price_...`) of a stored active price of the catalog line item in `lineItemId`, as the Lane console shows
   * it. Lane bills its unit amount for each unit of `quantity`, and refuses an unknown or inactive price. Give exactly
   * one of `price` and `priceId`.
   */
  priceId?: string;
  /** Free-form structured JSON data extensions attached to this line item. */
  extensions?: JsonExtensions;
};

/**
 * Answers the inline price of a line, or the stored price id. Throws `TypeError` unless the line gives exactly one
 * of `price` and `priceId`, and when `priceId` comes without a catalog line item id.
 */
export function linePriceOf(l: Pick<LineItemInput, 'lineItemId' | 'item' | 'price' | 'priceId'>): {price: LineItemPrice} | {priceId: string} {
  if ((l.price === undefined) === (l.priceId === undefined)) {
    throw new TypeError('line item needs exactly one of price and priceId');
  }
  if (l.price !== undefined) return {price: priceOf(l.price)};
  const priceId = typeof l.priceId === 'string' ? l.priceId.trim() : '';
  if (!priceId) throw new TypeError('line item priceId must be a non-empty string');
  if (l.lineItemId === undefined && typeof l.item !== 'string') {
    throw new TypeError('line item priceId needs the lineItemId of a catalog line item');
  }
  return {priceId};
}

/**
 * A line item after the engine resolved it: the `LineItemDefinition` and the `LineItem` snapshot that the
 * cart mandate signs. The engine's line item resolver produces it.
 */
export type ResolvedLineItem = {
  lineItem: LineItemDefinition;
  snapshot: LineItem;
};

/**
 * The query of `LaneLineItems.list`: a cursor and a limit. The engine's store reads `cursor` as a decimal offset into
 * the list sorted by id.
 */
export type ListLineItemsQuery = {
  cursor?: string;
  limit?: number;
};

/**
 * The answer of `LaneLineItems.sync`: the mode and the counts of the line items that it created, updated, and archived.
 */
export type LineItemSyncResult = {
  mode: LineItemSyncMode;
  created: number;
  updated: number;
  archived: number;
  /** The ids that the sync left unchanged because the Lane console owns the line item. Absent when a processor reports none. */
  refusedLineItemIds?: string[];
};

/**
 * Answers a copy of the merchant-private metadata, or `undefined` when there is none. Throws `TypeError` when `raw`
 * is not a plain object or when a value is not a string.
 */
export function normalizeMetadata(raw: LineItemMetadata | undefined): LineItemMetadata | undefined {
  if (!raw) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('lineItem.metadata must be a string key-value object');
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string') {
      throw new TypeError(`lineItem.metadata["${k}"] must be a string`);
    }
    out[k] = v;
  }
  return out;
}

/**
 * Computes a deterministic `sha256:<hex>` hash over the canonical public fields of
 * a `LineItemDefinition` (excluding merchant-private `metadata`).
 */
export function lineItemHash(lineItem: LineItemDefinition): string {
  const canonical = stableJson({
    ...(isDiscountLineItem(lineItem) ? {applies_to_line_item_id: lineItem.appliesToLineItemId} : {}),
    ...(lineItem.description ? {description: lineItem.description} : {}),
    ...(lineItem.extensions ? {extensions: lineItem.extensions} : {}),
    fulfillment: lineItem.fulfillment,
    id: lineItem.id,
    title: lineItem.title,
    version: lineItem.version,
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Validates and normalizes a declarative `LineItemDefinition` (free-form structured JSON `extensions`, fulfillment
 * rules, and merchant-private `metadata`). Preserves a `DiscountLineItem` instance.
 */
export function defineLineItem(input: LineItemDefinition | LineItemDefinitionInput): LineItemDefinition {
  if (input instanceof DiscountLineItem) return new DiscountLineItem(input);
  if (
    input &&
    typeof input === 'object' &&
    'appliesToLineItemId' in input &&
    (input as {appliesToLineItemId?: unknown}).appliesToLineItemId !== undefined
  ) {
    throw new TypeError('use new DiscountLineItem(...) to define a discount line item');
  }
  return normalizeBaseLineItem(input);
}

const fulfillmentFromProto = (f: ProtoFulfillment | undefined, field: string): LineItemFulfillment =>
  f && f.requiredBuyerFields.length > 0
    ? {requiredBuyerFields: f.requiredBuyerFields.map((bf, i) => buyerFieldCodec.fromProto(bf, `${field}.required_buyer_fields[${i}]`))}
    : {};

const fulfillmentToProto = (f: LineItemFulfillment | undefined) =>
  f?.requiredBuyerFields?.length ? {requiredBuyerFields: f.requiredBuyerFields.map((bf) => buyerFieldCodec.toProto(bf))} : {};

/** Converts a `LineItemDefinition` to the proto `LineItemUpload` / `CreateLineItemRequest` init shape with its `line_item_hash`. */
export function lineItemFields(p: LineItemDefinition): MessageInitShape<typeof LineItemUploadSchema> & MessageInitShape<typeof CreateLineItemRequestSchema> {
  return {
    id: p.id,
    version: p.version,
    title: p.title,
    ...(p.description !== undefined ? {description: p.description} : {}),
    ...(p.extensions ? {extensions: jsonObject(p.extensions, 'extensions')} : {}),
    fulfillment: fulfillmentToProto(p.fulfillment),
    ...(p.metadata ? {metadata: {entries: {...p.metadata}}} : {}),
    lineItemHash: lineItemHash(p),
    ...(isDiscountLineItem(p) ? {appliesToLineItemId: p.appliesToLineItemId} : {}),
  };
}

/** Converts a proto `LineItemRecord`, `LineItemUpload`, or `CreateLineItemRequest` to a `LineItemDefinition` (or `DiscountLineItem`). */
export function lineItemOf(
  p: Pick<LineItemRecord | LineItemUpload | CreateLineItemRequest, 'id' | 'version' | 'title' | 'description' | 'extensions' | 'fulfillment' | 'metadata' | 'appliesToLineItemId'>,
  field = 'lineItem',
): LineItemDefinition {
  const base: LineItemDefinitionInput = {
    id: p.id,
    version: p.version,
    title: p.title,
    ...(p.description !== undefined ? {description: p.description} : {}),
    ...(p.extensions ? {extensions: p.extensions as JsonExtensions} : {}),
    fulfillment: fulfillmentFromProto(p.fulfillment, `${field}.fulfillment`),
    ...(p.metadata ? {metadata: {...p.metadata.entries}} : {}),
  };
  return p.appliesToLineItemId !== undefined
    ? new DiscountLineItem({...base, appliesToLineItemId: p.appliesToLineItemId})
    : defineLineItem(base);
}

/** Converts a partial `LineItemDefinitionInput` patch to the proto `UpdateLineItemRequest` fields (without `lineItemId`). */
export function patchFields(patch: Partial<LineItemDefinitionInput> & {appliesToLineItemId?: string}): {
  title?: string;
  description?: string;
  extensions?: JsonObject;
  fulfillment?: MessageInitShape<typeof FulfillmentSchema>;
  metadata?: MessageInitShape<typeof LineItemMetadataSchema>;
  appliesToLineItemId?: string;
} {
  return {
    ...(patch.title !== undefined ? {title: patch.title} : {}),
    ...(patch.description !== undefined ? {description: patch.description} : {}),
    ...(patch.extensions !== undefined ? {extensions: jsonObject(patch.extensions, 'extensions')} : {}),
    ...(patch.fulfillment !== undefined ? {fulfillment: fulfillmentToProto(patch.fulfillment)} : {}),
    ...(patch.metadata !== undefined ? {metadata: {entries: {...patch.metadata}}} : {}),
    ...(patch.appliesToLineItemId !== undefined ? {appliesToLineItemId: patch.appliesToLineItemId} : {}),
  };
}

/** Reads a partial `LineItemDefinitionInput` patch from a proto `UpdateLineItemRequest`. */
export function patchOf(
  p: Omit<ProtoLineItemPatch, 'lineItemId' | '$typeName' | '$unknown'>,
  field = 'lineItem',
): Partial<LineItemDefinitionInput> & {appliesToLineItemId?: string} {
  return {
    ...(p.title !== undefined ? {title: p.title} : {}),
    ...(p.description !== undefined ? {description: p.description} : {}),
    ...(p.extensions !== undefined ? {extensions: p.extensions as JsonExtensions} : {}),
    ...(p.fulfillment !== undefined ? {fulfillment: fulfillmentFromProto(p.fulfillment, `${field}.fulfillment`)} : {}),
    ...(p.metadata !== undefined ? {metadata: {...p.metadata.entries}} : {}),
    ...(p.appliesToLineItemId !== undefined ? {appliesToLineItemId: p.appliesToLineItemId} : {}),
  };
}

/** Converts an inline line item definition to the proto `LineItemDefinition` init shape without `metadata`. */
export function definitionFields(
  input: LineItemDefinition | LineItemDefinitionInput,
): MessageInitShape<typeof LineItemDefinitionSchema> {
  const p = defineLineItem(input);
  return {
    id: p.id,
    version: p.version,
    title: p.title,
    ...(p.description !== undefined ? {description: p.description} : {}),
    ...(p.extensions ? {extensions: jsonObject(p.extensions, 'extensions')} : {}),
    fulfillment: fulfillmentToProto(p.fulfillment),
    ...(isDiscountLineItem(p) ? {appliesToId: p.appliesToLineItemId} : {}),
  };
}

/** Reads a `LineItemDefinitionInput` (or `DiscountLineItem`) from a proto `LineItemDefinition`. */
export function definitionOf(p: ProtoLineItemDefinition, field = 'item'): LineItemDefinitionInput | DiscountLineItem {
  const base: LineItemDefinitionInput = {
    id: p.id,
    ...(p.version !== undefined ? {version: p.version} : {}),
    ...(p.title !== undefined ? {title: p.title} : {}),
    ...(p.description !== undefined ? {description: p.description} : {}),
    ...(p.extensions !== undefined ? {extensions: p.extensions as JsonExtensions} : {}),
    ...(p.fulfillment !== undefined ? {fulfillment: fulfillmentFromProto(p.fulfillment, `${field}.fulfillment`)} : {}),
  };
  return p.appliesToId !== undefined ? new DiscountLineItem({...base, appliesToLineItemId: p.appliesToId}) : base;
}

/** Verifies that an inline line item and price respect the `DiscountLineItem` <-> `DiscountPrice` attachment invariant. */
export function assertLineItemPrice(
  item: string | LineItemDefinition | LineItemDefinitionInput | undefined,
  price: LineItemPrice,
): void {
  if (item === undefined || typeof item === 'string') return;
  if (price instanceof DiscountPrice && !isDiscountLineItem(item)) {
    throw new TypeError(`DiscountPrice can only be attached to a DiscountLineItem (got item "${item.id}")`);
  }
  if (isDiscountLineItem(item) && !(price instanceof DiscountPrice)) {
    throw new TypeError(`DiscountLineItem "${item.id}" requires a DiscountPrice`);
  }
}

function inlineItemOf(l: LineItemInput): string | LineItemDefinition | LineItemDefinitionInput | DiscountLineItem | undefined {
  if (l.lineItemId !== undefined && (l.item !== undefined || l.id !== undefined)) {
    throw new TypeError('line item cannot specify both lineItemId and an inline item');
  }
  if (l.item !== undefined && l.id !== undefined) {
    throw new TypeError('line item cannot specify both item and id');
  }
  if (l.item !== undefined) return l.item;
  if (l.id === undefined) return undefined;
  return {
    id: l.id,
    ...(l.title !== undefined ? {title: l.title} : {}),
    ...(l.description !== undefined ? {description: l.description} : {}),
    ...(l.version !== undefined ? {version: l.version} : {}),
    ...(l.fulfillment !== undefined ? {fulfillment: l.fulfillment} : {}),
    ...(l.extensions !== undefined ? {extensions: l.extensions} : {}),
  };
}

/**
 * Converts a line item selector (`lineItemId` or `item`) to the proto `item_ref` oneof init shape, or `undefined`
 * when neither is named.
 */
export function itemRef(
  lineItemId: string | undefined,
  item: string | LineItemDefinition | LineItemDefinitionInput | undefined,
): MessageInitShape<typeof LineItemInputSchema>['itemRef'] {
  if (lineItemId !== undefined) return {case: 'lineItemId', value: lineItemId};
  if (typeof item === 'string') return {case: 'lineItemId', value: item};
  return item === undefined ? undefined : {case: 'item', value: definitionFields(item)};
}

/** Converts one line item input to the shared proto `LineItemInput` / `AddQuoteLineRequest` line fields. */
export function lineFields(l: LineItemInput): {
  itemRef?: MessageInitShape<typeof LineItemInputSchema>['itemRef'];
  quantity?: number;
  price?: MessageInitShape<typeof LineItemPriceSchema>;
  priceId?: string;
  extensions?: JsonObject;
} {
  const inline = inlineItemOf(l);
  const chosen = linePriceOf({...l, item: inline});
  if ('price' in chosen) assertLineItemPrice(inline, chosen.price);
  return {
    itemRef: itemRef(l.lineItemId, inline),
    ...(l.quantity !== undefined ? {quantity: l.quantity} : {}),
    ...('price' in chosen ? {price: chosen.price.toProto()} : chosen),
    ...(l.extensions ? {extensions: jsonObject(l.extensions, 'extensions')} : {}),
  };
}

/** The fields that proto `LineItemInput` and `AddQuoteLineRequest` share. */
type ProtoLineFields = Pick<ProtoLineItemInput | AddQuoteLineRequest, 'itemRef' | 'quantity' | 'price' | 'priceId' | 'extensions'>;

/**
 * Reads one proto line item input into a `LineItemInput`. Throws `WireError` when the item reference or price is absent
 * or malformed.
 */
export function lineOf(line: ProtoLineFields, field: string): LineItemInput {
  const ref = line.itemRef;
  if (ref.case === undefined) throw new WireError(`${field} needs exactly one of line_item_id and item`);
  if ((line.price === undefined) === (line.priceId === undefined)) {
    throw new WireError(`${field} needs exactly one of price and price_id`);
  }
  if (line.priceId !== undefined && (ref.case !== 'lineItemId' || line.priceId.trim() === '')) {
    throw new WireError(`${field}.price_id must be a non-empty price id, with the line_item_id of a registered line item`);
  }
  const price = line.price === undefined ? undefined : BasePrice.fromProto(line.price, `${field}.price`);
  const item = ref.case === 'item' ? definitionOf(ref.value, `${field}.item`) : undefined;
  if (item !== undefined && price !== undefined) assertLineItemPrice(item, price);
  return {
    ...(ref.case === 'lineItemId' ? {lineItemId: ref.value} : {item}),
    ...(line.quantity !== undefined ? {quantity: line.quantity} : {}),
    ...(price !== undefined ? {price} : {priceId: line.priceId!.trim()}),
    ...(line.extensions ? {extensions: line.extensions as JsonExtensions} : {}),
  };
}

/** Reads a proto `LineItemSyncResult` into the SDK `LineItemSyncResult`. */
export function lineItemSyncResultFromProto(r: ProtoLineItemSyncResult, field = 'result'): LineItemSyncResult {
  return {
    mode: lineItemSyncModeCodec.fromProto(r.mode, `${field}.mode`),
    created: r.created,
    updated: r.updated,
    archived: r.archived,
    refusedLineItemIds: [...r.refusedLineItemIds],
  };
}

/**
 * The registered line items of one merchant. A line item definition carries no price; each quote line carries
 * its own. The merchant receives it as `lane.lineItems`, and never constructs or implements it. `freeze`
 * and `Quote.add` call `get` when a line names a registered item by id, and refuse an id that `get` does not
 * find. An archived line item does not exist for reads: `get` answers `null` for it, and `list` omits it.
 *
 * `get` answers `null` and `list` answers `[]` when nothing matches, never `undefined`; `update` and `archive` throw
 * when the line item does not exist.
 */
export interface LaneLineItems {
  /**
   * Stores a line item definition and answers it. When the id exists and the input has no `version`, the engine's
   * store stores the next version.
   */
  create(input: LineItemDefinitionInput | LineItemDefinition): Promise<LineItemDefinition>;
  /** Answers the line item definition with `id`, or `null` when there is none or it is archived. */
  get(id: string): Promise<LineItemDefinition | null>;
  /**
   * Answers the line item definitions that are not archived, from the offset in `query.cursor`, cut to `query.limit`.
   * The engine's store sorts them by id.
   */
  list(query?: ListLineItemsQuery): Promise<LineItemDefinition[]>;
  /**
   * Applies `patch` to the line item definition with `id`, stores the next version and answers it. Throws when the
   * line item does not exist.
   */
  update(
    id: string,
    patch: Partial<LineItemDefinitionInput> & {appliesToLineItemId?: string},
  ): Promise<LineItemDefinition>;
  /** Archives the line item definition with `id`. Throws when it does not exist or is archived. */
  archive(id: string): Promise<void>;
  /**
   * Stores each line item definition in `items` and answers the counts of created, updated and archived items. Mode
   * `upsert`, the default, archives nothing. Mode `replace` also archives each stored item that `items` does not name.
   * The thin client throws `RangeError` when `items` names one id twice.
   */
  sync(
    items: readonly (LineItemDefinition | LineItemDefinitionInput)[],
    options?: {mode?: LineItemSyncMode},
  ): Promise<LineItemSyncResult>;
}

/**
 * `LaneLineItems` over Lane's hosted line item service: each method is one `LineItemService` call (`CreateLineItem`,
 * `GetLineItem`, …) over `transport`, the channel to the processor. `lane.lineItems` of the thin client answers it.
 * A refusal or a failed request throws `LanePaymentsError`; `get` answers `null` for `not_found`.
 */
export class HttpLineItems implements LaneLineItems {
  readonly #lane: ProcessorClients['lineItem'];

  constructor(transport: Transport) {
    this.#lane = processorClients(transport).lineItem;
  }

  async create(input: LineItemDefinitionInput | LineItemDefinition): Promise<LineItemDefinition> {
    return lineItemOf(answerOf((await this.#lane.createLineItem(lineItemFields(defineLineItem(input)))).outcome).value);
  }

  async get(id: string): Promise<LineItemDefinition | null> {
    try {
      return lineItemOf(answerOf((await this.#lane.getLineItem({lineItemId: id})).outcome).value);
    } catch (err) {
      if (err instanceof LanePaymentsError && err.code === 'not_found') return null;
      throw err;
    }
  }

  async list(query?: ListLineItemsQuery): Promise<LineItemDefinition[]> {
    const {cursor, limit} = query ?? {};
    return answerOf((await this.#lane.listLineItems({cursor, limit})).outcome).value.lineItems.map((p, i) =>
      lineItemOf(p, `lineItems[${i}]`),
    );
  }

  async update(
    id: string,
    patch: Partial<LineItemDefinitionInput> & {appliesToLineItemId?: string},
  ): Promise<LineItemDefinition> {
    return lineItemOf(answerOf((await this.#lane.updateLineItem({...patchFields(patch), lineItemId: id})).outcome).value);
  }

  async archive(id: string): Promise<void> {
    answerOf((await this.#lane.archiveLineItem({lineItemId: id})).outcome);
  }

  async sync(
    items: readonly (LineItemDefinition | LineItemDefinitionInput)[],
    options?: {mode?: LineItemSyncMode},
  ): Promise<LineItemSyncResult> {
    const seen = new Set<string>();
    const records = items.map((raw) => {
      const p = defineLineItem(raw);
      if (seen.has(p.id)) throw new RangeError(`duplicate line item id in line item sync: "${p.id}"`);
      seen.add(p.id);
      return lineItemFields(p);
    });
    const res = answerOf(
      (await this.#lane.syncLineItems({mode: lineItemSyncModeCodec.toProto(options?.mode ?? 'upsert'), lineItems: records}))
        .outcome,
    ).value;
    return lineItemSyncResultFromProto(res);
  }
}
