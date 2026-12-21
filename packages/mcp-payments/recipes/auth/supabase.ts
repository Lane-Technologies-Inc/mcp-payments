import type {ResolveCaller} from '@getonlane/mcp-payments';

// Supply ctx => serverClient(ctx).auth.getUser() so the provider verifies the request token.
type UserResult = {data: {user: {id: string} | null}; error: unknown};
export function supabaseAuth<C>(getUser: (ctx: C) => Promise<UserResult>): ResolveCaller<C> {
  return async ctx => {
    const {data, error} = await getUser(ctx);
    return !error && data.user?.id ? {sub: data.user.id} : null;
  };
}
