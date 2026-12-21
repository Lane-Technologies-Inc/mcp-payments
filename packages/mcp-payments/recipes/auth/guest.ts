import {createLanePayments} from '@getonlane/mcp-payments';

// Fixed purchases only. Pass the original extra, including retry metadata, to the wrapper.
// Never fall back to guest when an authenticated request fails.
export function guest(resource: URL) {
  return createLanePayments({resource, resolveCaller: (_, lane) => lane.guestCaller()});
}
