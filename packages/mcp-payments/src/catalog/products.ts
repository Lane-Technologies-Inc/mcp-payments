/**
 * @file Product definitions, hashing, wire conversions, the `LaneProducts` contract and `HttpProducts` over
 * `CatalogService`.
 */

import {createHash} from 'node:crypto';
import type {JsonObject, MessageInitShape} from '@bufbuild/protobuf';
import type {Transport} from '@connectrpc/connect';
import type {LineItemPriceSchema} from '@getonlane/mcp-payments-proto/common/v1';
import type {
  AddCartLineRequest,
  CatalogSyncResult as ProtoCatalogSyncResult,
  CreateProductRequest,
  CreateProductRequestSchema,
  Fulfillment as ProtoFulfillment,
  FulfillmentSchema,
  LineItemDefinition,
  LineItemDefinitionSchema,
  LineItemInput as ProtoLineItemInput,
  LineItemInputSchema,
  ProductMetadataSchema,
  ProductRecord,
  ProductUpload,
  ProductUploadSchema,
  UpdateProductRequest as ProtoProductPatch,
} from '@getonlane/mcp-payments-proto/processor/v1';
import {normalizeJsonExtensions, stableJson, type JsonExtensions} from '../lib/json.js';
import {
  WireError,
  buyerFieldCodec,
  catalogSyncModeCodec,
  jsonObject,
  type BuyerField,
  type CatalogSyncMode,
} from '../lib/proto.js';
import {LaneManagedApiError, answerOf, processorClients, type ProcessorClients} from '../transport/connect.js';
import {BasePrice, DiscountPrice, type LineItem, type LineItemPrice} from './prices.js';

/**
 * Merchant-private string values of a product, for example an internal SKU. A cart mandate does not carry them, and
 * `productHash` leaves them out.
 */
export type ProductMetadata = Readonly<Record<string, string>>;

/** The fulfillment rules of a product: the buyer fields that the wallet must disclose. */
export type ProductFulfillment = {
  /** Buyer fields this product needs; committed into `CartMandate.requested_buyer_fields` and verified on `OpenPaymentMandate.buyer`. */
  requiredBuyerFields?: readonly BuyerField[];
};

/**
 * A product definition as a merchant writes it. `defineProduct` checks it, trims its text fields and fills the
 * defaults.
 */
export type ProductInput = {
  /** Unique, stable product identifier. */
  id: string;
  /** Human-readable product title shown in approval UI (defaults to `id` when `extensions` is provided). */
  title?: string;
  /** Optional plain-language description of what the buyer receives. */
  description?: string;
  /**
   * Free-form structured JSON data extensions (nested objects/arrays/primitives) preserved on
   * `CartMandateProduct.extensions` and in Lane's store so merchants can define products/carts freely
   * and Lane Pay can parse them server-side.
   */
  extensions?: JsonExtensions;
  /** The buyer fields that the wallet must disclose. */
  fulfillment?: ProductFulfillment;
  /**
   * Merchant-private key-value metadata (e.g. internal ERP/warehouse SKU).
   * NEVER exposed in buyer-facing `CartMandate`.
   */
  metadata?: ProductMetadata;
  /** Monotonic product version (defaults to `1`). */
  version?: number;
};

/**
 * A discount or promotion product input. `new DiscountProduct(...)` validates it and binds it to the target product
 * `appliesToProductId`.
 */
export type DiscountProductInput = ProductInput & {
  /** Product identifier in the cart that this discount or promotion applies to. */
  appliesToProductId: string;
};

/**
 * A checked product, as `defineProduct` answers it. Every field has its value or its default. A product carries no
 * price: each cart line carries its own.
 */
export type Product = {
  readonly id: string;
  readonly version: number;
  readonly title: string;
  readonly description?: string;
  readonly extensions?: JsonExtensions;
  readonly fulfillment: ProductFulfillment;
  readonly metadata?: ProductMetadata;
};

function normalizeBaseProduct(input: Product | ProductInput): Product {
  if (!input || typeof input !== 'object') throw new TypeError('product definition must be an object');

  const id = typeof input.id === 'string' ? input.id.trim() : '';
  if (!id) throw new TypeError('product.id must be a non-empty string');
  const extensions = normalizeJsonExtensions(input.extensions, `product "${id}" extensions`);
  const rawTitle = typeof input.title === 'string' ? input.title.trim() : '';
  const title = rawTitle || (extensions ? id : '');
  if (!title) throw new TypeError(`product "${id}" requires a non-empty title`);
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
        throw new RangeError(`product "${id}" unknown requiredBuyerField: ${String(field)}`);
      }
    }
  }

  const version = input.version ?? 1;
  if (!Number.isInteger(version) || version < 1) {
    throw new RangeError(`product "${id}" version must be a positive integer`);
  }

  const fulfillment: Product['fulfillment'] = requiredBuyerFields ? {requiredBuyerFields} : {};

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
 * A discount or promotion product that carries `appliesToProductId`. Only a `DiscountProduct` can be paired with a
 * `DiscountPrice` on a cart line, and a `DiscountProduct` accepts only a `DiscountPrice`.
 */
export class DiscountProduct implements Product {
  readonly #discount = true;
  declare readonly id: string;
  declare readonly version: number;
  declare readonly title: string;
  declare readonly description?: string;
  declare readonly extensions?: JsonExtensions;
  declare readonly fulfillment: ProductFulfillment;
  declare readonly metadata?: ProductMetadata;
  /** Product identifier on the cart that this discount applies to. */
  readonly appliesToProductId: string;

  constructor(input: DiscountProduct | DiscountProductInput) {
    void this.#discount;
    const base = normalizeBaseProduct(input);
    const target = typeof input.appliesToProductId === 'string' ? input.appliesToProductId.trim() : '';
    if (!target) {
      throw new TypeError(`discount product "${base.id}" requires a non-empty appliesToProductId`);
    }
    if (target === base.id) {
      throw new RangeError(`discount product "${base.id}" cannot apply to itself`);
    }
    Object.assign(this, base);
    this.appliesToProductId = target;
    Object.freeze(this);
  }
}

/** Answers `true` when `product` is a constructed `DiscountProduct`. */
export function isDiscountProduct(product: unknown): product is DiscountProduct {
  return product instanceof DiscountProduct;
}

/** One checkout or cart line item: a catalog product id, an inline `Product`/`DiscountProduct`, or an ad-hoc line item definition. */
export type LineItemInput = {
  /** Catalog product identifier to resolve from `CatalogService`. */
  productId?: string;
  /** Inline `Product`, `ProductInput`, `DiscountProduct`, or catalog product id string. */
  item?: string | Product | ProductInput | DiscountProduct;
  /** Ad-hoc line item identifier when not referencing a catalog product or passing `item`. */
  id?: string;
  /** Ad-hoc line item title shown in buyer approval UI (defaults to `id` when `extensions` is provided). */
  title?: string;
  /** Optional ad-hoc line item description. */
  description?: string;
  /** Monotonic version for an ad-hoc line item (defaults to `1`). */
  version?: number;
  /** Fulfillment requirements for an ad-hoc line item. */
  fulfillment?: ProductFulfillment;
  /** Quantity of this line item (defaults to `1`). */
  quantity?: number;
  /** Price rule for this line item (`FixedPrice`, `VariablePrice`, `RecurringPrice`, or `DiscountPrice`). */
  price: LineItemPrice;
  /** Free-form structured JSON data extensions attached to this line item. */
  extensions?: JsonExtensions;
};

/**
 * A line item after the engine resolved it: the `Product` definition and the `LineItem` snapshot that the
 * cart mandate signs. The engine's line item resolver produces it.
 */
export type ResolvedLineItem = {
  product: Product;
  snapshot: LineItem;
};

/**
 * The query of `LaneProducts.list`: a cursor and a limit. The engine's store reads `cursor` as a decimal offset into
 * the list sorted by id.
 */
export type ListProductsQuery = {
  cursor?: string;
  limit?: number;
};

/**
 * The answer of `LaneProducts.sync`: the mode and the counts of the products that it created, updated, and archived.
 */
export type CatalogSyncResult = {
  mode: CatalogSyncMode;
  created: number;
  updated: number;
  archived: number;
};

/**
 * Answers a copy of the merchant-private metadata, or `undefined` when there is none. Throws `TypeError` when `raw`
 * is not a plain object or when a value is not a string.
 */
export function normalizeMetadata(raw: ProductMetadata | undefined): ProductMetadata | undefined {
  if (!raw) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('product.metadata must be a string key-value object');
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string') {
      throw new TypeError(`product.metadata["${k}"] must be a string`);
    }
    out[k] = v;
  }
  return out;
}

/**
 * Synthesizes a normalized library-owned `Product` for ad-hoc paid tool calls that
 * did not reference a catalog entry, ensuring EVERY `CartMandate.products` entry is
 * populated exclusively by the library's owned `Product` primitive.
 */
export function synthesizeToolProduct(input: {
  tool: string;
  requiredBuyerFields?: readonly BuyerField[];
}): Product {
  return defineProduct({
    id: `tool:${input.tool}`,
    title: input.tool,
    fulfillment:
      input.requiredBuyerFields && input.requiredBuyerFields.length > 0 ? {requiredBuyerFields: input.requiredBuyerFields} : {},
  });
}

/**
 * Computes a deterministic `sha256:<hex>` hash over the canonical public fields of
 * a `Product` (excluding merchant-private `metadata`).
 */
export function productHash(product: Product): string {
  const canonical = stableJson({
    ...(isDiscountProduct(product) ? {applies_to_product_id: product.appliesToProductId} : {}),
    ...(product.description ? {description: product.description} : {}),
    ...(product.extensions ? {extensions: product.extensions} : {}),
    fulfillment: product.fulfillment,
    id: product.id,
    title: product.title,
    version: product.version,
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Validates and normalizes a declarative `Product` definition (free-form structured
 * JSON `extensions`, fulfillment rules, and merchant-private `metadata`). Preserves a `DiscountProduct` instance.
 */
export function defineProduct(input: Product | ProductInput): Product {
  if (input instanceof DiscountProduct) return new DiscountProduct(input);
  if (input && typeof input === 'object' && 'appliesToProductId' in input && (input as {appliesToProductId?: unknown}).appliesToProductId !== undefined) {
    throw new TypeError('use new DiscountProduct(...) to define a discount product');
  }
  return normalizeBaseProduct(input);
}

const fulfillmentFromProto = (f: ProtoFulfillment | undefined, field: string): ProductFulfillment =>
  f && f.requiredBuyerFields.length > 0
    ? {requiredBuyerFields: f.requiredBuyerFields.map((bf, i) => buyerFieldCodec.fromProto(bf, `${field}.required_buyer_fields[${i}]`))}
    : {};

const fulfillmentToProto = (f: ProductFulfillment | undefined) =>
  f?.requiredBuyerFields?.length ? {requiredBuyerFields: f.requiredBuyerFields.map((bf) => buyerFieldCodec.toProto(bf))} : {};

/** Converts a `Product` to the proto `ProductUpload` / `CreateProductRequest` init shape with its `product_hash`. */
export function productFields(p: Product): MessageInitShape<typeof ProductUploadSchema> & MessageInitShape<typeof CreateProductRequestSchema> {
  return {
    id: p.id,
    version: p.version,
    title: p.title,
    ...(p.description !== undefined ? {description: p.description} : {}),
    ...(p.extensions ? {extensions: jsonObject(p.extensions, 'extensions')} : {}),
    fulfillment: fulfillmentToProto(p.fulfillment),
    ...(p.metadata ? {metadata: {entries: {...p.metadata}}} : {}),
    productHash: productHash(p),
    ...(isDiscountProduct(p) ? {appliesToProductId: p.appliesToProductId} : {}),
  };
}

/** Converts a proto `ProductRecord`, `ProductUpload`, or `CreateProductRequest` to a `Product` (or `DiscountProduct`). */
export function productOf(p: Pick<ProductRecord | ProductUpload | CreateProductRequest, 'id' | 'version' | 'title' | 'description' | 'extensions' | 'fulfillment' | 'metadata' | 'appliesToProductId'>, field = 'product'): Product {
  const base: ProductInput = {
    id: p.id,
    version: p.version,
    title: p.title,
    ...(p.description !== undefined ? {description: p.description} : {}),
    ...(p.extensions ? {extensions: p.extensions as JsonExtensions} : {}),
    fulfillment: fulfillmentFromProto(p.fulfillment, `${field}.fulfillment`),
    ...(p.metadata ? {metadata: {...p.metadata.entries}} : {}),
  };
  return p.appliesToProductId !== undefined ? new DiscountProduct({...base, appliesToProductId: p.appliesToProductId}) : defineProduct(base);
}

/** Converts a partial `ProductInput` patch to the proto `UpdateProductRequest` fields (without `productId`). */
export function patchFields(patch: Partial<ProductInput> & {appliesToProductId?: string}): {
  title?: string;
  description?: string;
  extensions?: JsonObject;
  fulfillment?: MessageInitShape<typeof FulfillmentSchema>;
  metadata?: MessageInitShape<typeof ProductMetadataSchema>;
  appliesToProductId?: string;
} {
  return {
    ...(patch.title !== undefined ? {title: patch.title} : {}),
    ...(patch.description !== undefined ? {description: patch.description} : {}),
    ...(patch.extensions !== undefined ? {extensions: jsonObject(patch.extensions, 'extensions')} : {}),
    ...(patch.fulfillment !== undefined ? {fulfillment: fulfillmentToProto(patch.fulfillment)} : {}),
    ...(patch.metadata !== undefined ? {metadata: {entries: {...patch.metadata}}} : {}),
    ...(patch.appliesToProductId !== undefined ? {appliesToProductId: patch.appliesToProductId} : {}),
  };
}

/** Reads a partial `ProductInput` patch from a proto `UpdateProductRequest`. */
export function patchOf(p: Omit<ProtoProductPatch, 'productId' | '$typeName' | '$unknown'>, field = 'product'): Partial<ProductInput> & {appliesToProductId?: string} {
  return {
    ...(p.title !== undefined ? {title: p.title} : {}),
    ...(p.description !== undefined ? {description: p.description} : {}),
    ...(p.extensions !== undefined ? {extensions: p.extensions as JsonExtensions} : {}),
    ...(p.fulfillment !== undefined ? {fulfillment: fulfillmentFromProto(p.fulfillment, `${field}.fulfillment`)} : {}),
    ...(p.metadata !== undefined ? {metadata: {...p.metadata.entries}} : {}),
    ...(p.appliesToProductId !== undefined ? {appliesToProductId: p.appliesToProductId} : {}),
  };
}

/** Converts an inline product or line item definition to the proto `LineItemDefinition` init shape without `metadata`. */
export function definitionFields(input: Product | ProductInput): MessageInitShape<typeof LineItemDefinitionSchema> {
  const p = defineProduct(input);
  return {
    id: p.id,
    version: p.version,
    title: p.title,
    ...(p.description !== undefined ? {description: p.description} : {}),
    ...(p.extensions ? {extensions: jsonObject(p.extensions, 'extensions')} : {}),
    fulfillment: fulfillmentToProto(p.fulfillment),
    ...(isDiscountProduct(p) ? {appliesToId: p.appliesToProductId} : {}),
  };
}

/** Reads a `ProductInput` (or `DiscountProduct`) from a proto `LineItemDefinition`. */
export function definitionOf(p: LineItemDefinition, field = 'item'): ProductInput | DiscountProduct {
  const base: ProductInput = {
    id: p.id,
    ...(p.version !== undefined ? {version: p.version} : {}),
    ...(p.title !== undefined ? {title: p.title} : {}),
    ...(p.description !== undefined ? {description: p.description} : {}),
    ...(p.extensions !== undefined ? {extensions: p.extensions as JsonExtensions} : {}),
    ...(p.fulfillment !== undefined ? {fulfillment: fulfillmentFromProto(p.fulfillment, `${field}.fulfillment`)} : {}),
  };
  return p.appliesToId !== undefined ? new DiscountProduct({...base, appliesToProductId: p.appliesToId}) : base;
}

/** Verifies that an inline line item and price respect the `DiscountProduct` <-> `DiscountPrice` attachment invariant. */
export function assertLineItemPrice(item: string | Product | ProductInput | undefined, price: LineItemPrice): void {
  if (item === undefined || typeof item === 'string') return;
  if (price instanceof DiscountPrice && !isDiscountProduct(item)) {
    throw new TypeError(`DiscountPrice can only be attached to a DiscountProduct (got item "${item.id}")`);
  }
  if (isDiscountProduct(item) && !(price instanceof DiscountPrice)) {
    throw new TypeError(`DiscountProduct "${item.id}" requires a DiscountPrice`);
  }
}

function inlineItemOf(l: LineItemInput): string | Product | ProductInput | DiscountProduct | undefined {
  if (l.productId !== undefined && (l.item !== undefined || l.id !== undefined)) {
    throw new TypeError('line item cannot specify both productId and an inline item');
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
 * Converts a line item selector (`productId` or `item`) to the proto `item_ref` oneof init shape, or `undefined`
 * when neither is named.
 */
export function itemRef(
  productId: string | undefined,
  item: string | Product | ProductInput | undefined,
): MessageInitShape<typeof LineItemInputSchema>['itemRef'] {
  if (productId !== undefined) return {case: 'productId', value: productId};
  if (typeof item === 'string') return {case: 'productId', value: item};
  return item === undefined ? undefined : {case: 'item', value: definitionFields(item)};
}

/** Converts one line item input to the shared proto `LineItemInput` / `AddCartLineRequest` line fields. */
export function lineFields(l: LineItemInput): {
  itemRef?: MessageInitShape<typeof LineItemInputSchema>['itemRef'];
  quantity?: number;
  price: MessageInitShape<typeof LineItemPriceSchema>;
  extensions?: JsonObject;
} {
  const inline = inlineItemOf(l);
  assertLineItemPrice(inline, l.price);
  return {
    itemRef: itemRef(l.productId, inline),
    ...(l.quantity !== undefined ? {quantity: l.quantity} : {}),
    price: l.price.toProto(),
    ...(l.extensions ? {extensions: jsonObject(l.extensions, 'extensions')} : {}),
  };
}

/** The fields that proto `LineItemInput` and `AddCartLineRequest` share. */
type ProtoLineFields = Pick<ProtoLineItemInput | AddCartLineRequest, 'itemRef' | 'quantity' | 'price' | 'extensions'>;

/**
 * Reads one proto line item input into a `LineItemInput`. Throws `WireError` when the item reference or price is absent
 * or malformed.
 */
export function lineOf(line: ProtoLineFields, field: string): LineItemInput {
  const ref = line.itemRef;
  if (ref.case === undefined) throw new WireError(`${field} needs exactly one of product_id and item`);
  const price = BasePrice.fromProto(line.price, `${field}.price`);
  const item = ref.case === 'item' ? definitionOf(ref.value, `${field}.item`) : undefined;
  if (item !== undefined) assertLineItemPrice(item, price);
  return {
    ...(ref.case === 'productId' ? {productId: ref.value} : {item}),
    ...(line.quantity !== undefined ? {quantity: line.quantity} : {}),
    price,
    ...(line.extensions ? {extensions: line.extensions as JsonExtensions} : {}),
  };
}

/** Reads a proto `CatalogSyncResult` into the SDK `CatalogSyncResult`. */
export function catalogSyncResultFromProto(r: ProtoCatalogSyncResult, field = 'result'): CatalogSyncResult {
  return {
    mode: catalogSyncModeCodec.fromProto(r.mode, `${field}.mode`),
    created: r.created,
    updated: r.updated,
    archived: r.archived,
  };
}

/**
 * The product catalog of one merchant. A product carries no price; each cart line carries its own. The merchant
 * receives it as `lane.products`, and never constructs or implements it. `requirePayment` and `SessionCart.add` call `get` when a cart
 * line names a product by id, and refuse an id that `get` does not find. An archived product does not exist for
 * reads: `get` answers `null` for it, and `list` omits it.
 *
 * `get` answers `null` and `list` answers `[]` when nothing matches, never `undefined`; `update` and `archive` throw
 * when the product does not exist.
 */
export interface LaneProducts {
  /**
   * Stores a product and answers it. When the id exists and the input has no `version`, the engine's store stores
   * the next version.
   */
  create(input: ProductInput | Product): Promise<Product>;
  /** Answers the product with `id`, or `null` when there is none or it is archived. */
  get(id: string): Promise<Product | null>;
  /**
   * Answers the products that are not archived, from the offset in `query.cursor`, cut to `query.limit`. The engine's store sorts them by id.
   */
  list(query?: ListProductsQuery): Promise<Product[]>;
  /**
   * Applies `patch` to the product with `id`, stores the next version and answers it. Throws when the product does
   * not exist.
   */
  update(id: string, patch: Partial<ProductInput> & {appliesToProductId?: string}): Promise<Product>;
  /** Archives the product with `id`. Throws when it does not exist or is archived. */
  archive(id: string): Promise<void>;
  /**
   * Stores each product in `products` and answers the counts of created, updated and archived products. Mode
   * `upsert`, the default, archives nothing. Mode `replace` also archives each stored product that `products`
   * does not name. The thin client throws `RangeError` when `products` names one id twice.
   */
  sync(
    products: readonly (Product | ProductInput)[],
    options?: {mode?: CatalogSyncMode},
  ): Promise<CatalogSyncResult>;
}

/**
 * `LaneProducts` over Lane's hosted catalog: each method is one `CatalogService` call (`CreateProduct`,
 * `GetProduct`, …) over `transport`, the channel to the processor. `lane.products` of the thin client and Lane's managed
 * store answer it. A refusal or a failed request throws `LaneManagedApiError`; `get` answers `null` for `not_found`.
 */
export class HttpProducts implements LaneProducts {
  readonly #lane: ProcessorClients['catalog'];

  constructor(transport: Transport) {
    this.#lane = processorClients(transport).catalog;
  }

  async create(input: ProductInput | Product): Promise<Product> {
    return productOf(answerOf((await this.#lane.createProduct(productFields(defineProduct(input)))).outcome).value);
  }

  async get(id: string): Promise<Product | null> {
    try {
      return productOf(answerOf((await this.#lane.getProduct({productId: id})).outcome).value);
    } catch (err) {
      if (err instanceof LaneManagedApiError && err.code === 'not_found') return null;
      throw err;
    }
  }

  async list(query?: ListProductsQuery): Promise<Product[]> {
    const {cursor, limit} = query ?? {};
    return answerOf((await this.#lane.listProducts({cursor, limit})).outcome).value.products.map((p, i) => productOf(p, `products[${i}]`));
  }

  async update(id: string, patch: Partial<ProductInput> & {appliesToProductId?: string}): Promise<Product> {
    return productOf(answerOf((await this.#lane.updateProduct({...patchFields(patch), productId: id})).outcome).value);
  }

  async archive(id: string): Promise<void> {
    answerOf((await this.#lane.archiveProduct({productId: id})).outcome);
  }

  async sync(products: readonly (Product | ProductInput)[], options?: {mode?: CatalogSyncMode}): Promise<CatalogSyncResult> {
    const seen = new Set<string>();
    const records = products.map((raw) => {
      const p = defineProduct(raw);
      if (seen.has(p.id)) throw new RangeError(`duplicate product id in catalog sync: "${p.id}"`);
      seen.add(p.id);
      return productFields(p);
    });
    const res = answerOf((await this.#lane.syncCatalog({mode: catalogSyncModeCodec.toProto(options?.mode ?? 'upsert'), products: records})).outcome).value;
    return catalogSyncResultFromProto(res);
  }
}
