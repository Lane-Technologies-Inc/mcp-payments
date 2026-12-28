// This fixture is part of tsc --noEmit in the monorepo and in the public mirror.
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {MCPServer} from 'mcp-use';
import {createLanePayments, type ResolveCaller} from '@getonlane/mcp-payments';
import type {McpServer as ServerV2} from '@modelcontextprotocol/server';
import {register as officialV2} from '../recipes/framework/typescript-sdk-v2.js';
import {register as official} from '../recipes/framework/typescript-sdk.js';
import {register as cloudflare} from '../recipes/framework/cloudflare-agents.js';
import {register as mcpUse} from '../recipes/framework/mcp-use.js';
import {initialize} from '../recipes/framework/mcp-handler.js';
import {auth0} from '../recipes/auth/auth0.js';
import {clerk} from '../recipes/auth/clerk.js';
import {customJwt} from '../recipes/auth/custom-jwt.js';
import {mcpAuthInfo} from '../recipes/auth/mcp-auth-info.js';
import {guest} from '../recipes/auth/guest.js';
import {nextauth} from '../recipes/auth/nextauth.js';
import {supabaseAuth} from '../recipes/auth/supabase.js';
import {workos} from '../recipes/auth/workos.js';
import {cart} from '../recipes/pattern/cart.js';
import {credits} from '../recipes/pattern/credits.js';
import {fixed} from '../recipes/pattern/fixed.js';
import {capture, hold} from '../recipes/pattern/hold.js';
import {metered} from '../recipes/pattern/metered.js';
import {quote} from '../recipes/pattern/quote.js';
import {subscription} from '../recipes/pattern/subscription.js';
import {variable} from '../recipes/pattern/variable.js';

export function compileRecipes(server: McpServer, mcp: MCPServer, resource: URL, serverV2: ServerV2) {
  const user = {id: 'buyer', sub: 'buyer'};
  const resolvers: ResolveCaller[] = [
    auth0(async () => ({user})), clerk(async () => ({userId: user.id})),
    customJwt(() => undefined, resource, resource.origin, resource.href),
    mcpAuthInfo(), nextauth(async () => ({user})), supabaseAuth(async () => ({data: {user}, error: null})), workos(async () => ({user})),
  ];
  const build = async (topic: string) => topic;
  official(server, fixed(guest(resource), 100, build));
  for (const resolveCaller of resolvers) {
    const lane = createLanePayments({resource, resolveCaller});
    const handlers = [
      cart(lane, 100, build).checkout, credits(lane, 100, async () => 1),
      fixed(lane, 100, build), hold(lane, 100, build), metered(lane, 100, build),
      quote(lane, id => ({id, cents: 100}), build), subscription(lane, 100, async () => {}),
      variable(lane, 100, async text => ({text, cents: 50})),
    ];
    for (const paid of handlers) {
      official(server, paid);
      officialV2(serverV2, paid);
      mcpUse(mcp, paid);
      cloudflare({server}, paid);
      initialize(paid)(server);
      initialize(paid)(serverV2);
    }
    void capture(lane, 'checkout', 'report');
  }
}
