import {describe, expect, it} from 'vitest';
import {ActorClient, actingOf, bindActor, callerOf, deriveActor} from './base.js';
import type {LaneClient} from './base.js';

class Probe extends ActorClient {}

const internals = {transport: {call: async () => ({ok: false})}} as unknown as LaneClient;
const alice = {sub: 'usr_alice', clientResource: 'https://agent.example/mcp'};

describe('ActorClient resolves its actor once and shares it', () => {
  it('calls the caller source at most once across operations and derived clients', async () => {
    let calls = 0;
    const probe = bindActor(new Probe(), internals, async () => {
      calls += 1;
      return alice;
    });
    expect(calls).toBe(0);
    const child = deriveActor(probe, new Probe());
    const answers = await Promise.all([actingOf(probe), callerOf(probe), actingOf(child), callerOf(child)]);
    expect(calls).toBe(1);
    expect(answers[0]).toEqual({ok: true, client: internals, actor: alice});
    expect(answers[1]).toEqual({ok: true, client: internals, caller: alice});
  });

  it('accepts a caller with sub only and normalizes clientResource when provided', async () => {
    const bare = bindActor(new Probe(), internals, () => ({sub: 'usr_bare'}));
    expect(await callerOf(bare)).toEqual({ok: true, client: internals, caller: {sub: 'usr_bare'}});

    const withResource = bindActor(new Probe(), internals, () => ({sub: 'usr_agent', clientResource: 'https://agent.example'}));
    expect(await callerOf(withResource)).toEqual({
      ok: true,
      client: internals,
      caller: {sub: 'usr_agent', clientResource: 'https://agent.example/'},
    });
  });

  it.each([
    null,
    undefined,
    {sub: ' '},
    {sub: ''},
    {sub: 'usr_alice', clientResource: 'not-a-url'},
    {sub: 'usr_alice', clientResource: 'http://agent.example/mcp'},
    {sub: 'usr_alice', clientResource: 'https://agent.example/mcp#frag'},
  ])(
    'answers the unauthenticated refusal for the caller %j',
    async (caller) => {
      const probe = bindActor(new Probe(), internals, () => caller);
      for (const answer of [await actingOf(probe), await callerOf(probe)]) {
        expect(answer).toMatchObject({ok: false, client: internals, errorCode: 'ap2_caller_unauthenticated'});
      }
    },
  );

  it('acts as the merchant for the merchant source, and refuses it a caller-only operation', async () => {
    const probe = bindActor(new Probe(), internals, 'merchant');
    expect(await actingOf(probe)).toEqual({ok: true, client: internals, actor: 'merchant'});
    expect(await callerOf(probe)).toMatchObject({ok: false, errorCode: 'ap2_caller_unauthenticated'});
  });

  it('refuses an unbound client and a spread copy with a TypeError', async () => {
    const probe = bindActor(new Probe(), internals, () => alice);
    await expect(actingOf(new Probe())).rejects.toThrow(TypeError);
    await expect(actingOf({...probe} as Probe)).rejects.toThrow(TypeError);
    expect(Object.keys(probe)).toEqual([]);
  });

  it('evicts a rejected caller-resolver promise so a later call can retry and succeed', async () => {
    let attempts = 0;
    const probe = bindActor(new Probe(), internals, async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('transient auth outage');
      return alice;
    });
    await expect(actingOf(probe)).rejects.toThrow('transient auth outage');
    expect(await actingOf(probe)).toEqual({ok: true, client: internals, actor: alice});
    expect(attempts).toBe(2);
  });
});
