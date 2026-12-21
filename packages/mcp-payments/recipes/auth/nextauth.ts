import type {ResolveCaller} from '@getonlane/mcp-payments';

// Pass server auth() or getServerSession(). Expose the stable account ID in the session callback.
export function nextauth<C>(auth: (ctx: C) => Promise<{user?: {id?: string}} | null>): ResolveCaller<C> {
  return async ctx => {
    const sub = (await auth(ctx))?.user?.id;
    return sub ? {sub} : null;
  };
}
