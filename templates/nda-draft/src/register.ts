/** @file Registers the paid tool so that the payment retry metadata of each call reaches its handler. */
import {AsyncLocalStorage} from 'node:async_hooks';
import type {MCPServer} from 'mcp-use';
import {draftNdaTool, type ndaTools} from './tools.js';

/** `mcp-use` 2.x gives `_meta` to middleware but not to the tool, so carry it over for each request. */
export function registerDraftNda(server: MCPServer, draft: ReturnType<typeof ndaTools>['draft_nda']): void {
  const metadata = new AsyncLocalStorage<unknown>();
  server.use('mcp:tools/call', (ctx, next) => metadata.run(ctx.params._meta, next));
  server.tool(draftNdaTool, (args, ctx) => draft(args, Object.assign(ctx, {_meta: metadata.getStore()})));
}
