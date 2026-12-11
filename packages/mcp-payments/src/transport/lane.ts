/**
 * @file Optional Lane-specific integration helpers for calling Lane's hosted processor (`LANE_PROCESSOR`).
 * None of these fields or headers are required by the general AP2 protocol or sent to third-party processors
 * unless explicitly configured.
 */

import {LANE_PROCESSOR, type Provider} from './providers.js';

/** Lane request header carrying the MCP server's optional durable Lane client id (`mcpc_...`). */
export const LANE_CLIENT_ID_HEADER = 'x-lane-client-id';
/** Lane request header carrying the MCP server's canonical primary resource URL. */
export const LANE_RESOURCE_HEADER = 'x-lane-resource';
/** Allowed characters and length for an optional Lane server `clientId`. */
export const LANE_CLIENT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Optional Lane-specific integration settings for `createLanePayments`. Not required for `@getonlane/mcp-payments`
 * to function with Lane or with any other payment processor, merchant host, or wallet.
 */
export type LaneIntegrationConfig = {
  /**
   * Optional durable Lane server client id (`mcpc_...`) generated when a server is registered in the Lane Console.
   * Sent in `x-lane-client-id` so multiple MCP servers sharing one Lane company API key keep isolated catalogs,
   * carts, and checkouts. Omit for single-server setups or non-Lane processors.
   */
  readonly clientId?: string;
};

/**
 * Validates optional Lane integration settings and answers the optional Lane-specific HTTP headers to attach to
 * outbound processor RPCs. Answers an empty map for non-Lane processors when `lane` is omitted, and omits
 * `x-lane-client-id` whenever `lane.clientId` is absent or blank so `clientId` is never required.
 */
export function laneIntegrationHeaders(
  provider: Provider,
  resource: URL,
  lane?: LaneIntegrationConfig,
): Readonly<Record<string, string>> {
  let clientId: string | undefined;
  if (lane !== undefined) {
    if (typeof lane !== 'object' || lane === null) {
      throw new TypeError('createLanePayments: `lane` must be an object');
    }
    if (lane.clientId !== undefined) {
      if (typeof lane.clientId !== 'string') {
        throw new TypeError('lane.clientId must be a string');
      }
      const trimmed = lane.clientId.trim();
      if (trimmed !== '') {
        if (!LANE_CLIENT_ID_PATTERN.test(trimmed)) {
          throw new TypeError('lane.clientId must be 1-128 characters of letters, digits, ".", "_" or "-"');
        }
        clientId = trimmed;
      }
    }
  }
  if (clientId) {
    return Object.freeze({
      [LANE_CLIENT_ID_HEADER]: clientId,
      [LANE_RESOURCE_HEADER]: resource.href,
    });
  }
  if (provider.id === LANE_PROCESSOR.id) {
    return Object.freeze({[LANE_RESOURCE_HEADER]: resource.href});
  }
  return Object.freeze({});
}
