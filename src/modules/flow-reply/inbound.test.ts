/**
 * What this pins: only messages meant for the flow reach it, and nothing the
 * flow does can lose a message. A flow that is down, slow, failing or says
 * "not a task" leaves the message on its normal route; only handled:true
 * consumes it. Opt-in is "[flow]" or a reply on a thread with a waiting task,
 * and only the owner/admins may drive it.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../router.js', () => ({ registerMessageInterceptor: vi.fn(), routeInbound: vi.fn() }));
vi.mock('../../maintenance.js', () => ({ isMaintenance: vi.fn(() => false), getMaintenance: vi.fn(() => null) }));
vi.mock('../../delivery.js', () => ({ getDeliveryAdapter: vi.fn(() => null) }));
vi.mock('../permissions/db/user-roles.js', () => ({ isOwner: vi.fn(), isGlobalAdmin: vi.fn() }));

import type { InboundEvent } from '../../channels/adapter.js';
import { drainHeld, makeFlowInterceptor, MAX_HELD_TRIES, senderUserId, type FlowInboundDeps } from './inbound.js';
import { FlowTaskStore } from './tasks.js';

let tmp: string;
let store: FlowTaskStore;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-inbound-'));
  store = new FlowTaskStore(path.join(tmp, 'flow-tasks.db'));
});
afterEach(() => {
  store.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const OWNER = 'U0B65PNMT0C';
const event = (text: string, threadId: string | null = 'slack:C0B6B8A1MEV:1.1', author = OWNER): InboundEvent => ({
  channelType: 'slack',
  instance: 'slack',
  platformId: 'slack:C0B6B8A1MEV',
  threadId,
  message: {
    id: 'm1',
    kind: 'chat-sdk',
    content: JSON.stringify({ text, author: { userId: author } }),
    timestamp: 't',
  },
});

function deps(over: Partial<FlowInboundDeps> = {}) {
  const post = vi.fn(async () => ({ handled: true }));
  return {
    post,
    d: {
      store: () => store,
      maintenance: () => false,
      mayDrive: async (u: string) => u === `slack:${OWNER}`,
      post,
      ...over,
    } as FlowInboundDeps,
  };
}

describe('flow inbound interceptor', () => {
  it('ignores ordinary messages without touching the flow', async () => {
    const { d, post } = deps();
    expect(await makeFlowInterceptor(d)(event('ahoj'))).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });

  it('sends a [flow] message with the prefix stripped and the full address', async () => {
    const { d, post } = deps();
    expect(await makeFlowInterceptor(d)(event('[flow] pridaj odkaz na Instagram'))).toBe(true);
    expect(post).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        text: 'pridaj odkaz na Instagram',
        channel_type: 'slack',
        platform_id: 'slack:C0B6B8A1MEV',
        thread_id: 'slack:C0B6B8A1MEV:1.1',
        instance: 'slack',
        sender: `slack:${OWNER}`,
      }),
      expect.any(Number),
    );
  });

  it('sends an unprefixed reply on a thread where a task is waiting', async () => {
    store.create({
      flow: 'inbound',
      step: 'proposal',
      channel_type: 'slack',
      platform_id: 'slack:C0B6B8A1MEV',
      thread_id: 'slack:C0B6B8A1MEV:1.1',
    });
    const { d, post } = deps();
    expect(await makeFlowInterceptor(d)(event('ok, súhlasím'))).toBe(true);
    expect(post).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ text: 'ok, súhlasím' }),
      expect.any(Number),
    );
  });

  it('leaves the message on its normal route when the flow says "not a task"', async () => {
    const { d } = deps({ post: vi.fn(async () => ({ handled: false })) });
    expect(await makeFlowInterceptor(d)(event('[flow] ahoj'))).toBe(false);
  });

  it('fails open when the flow is down or slow', async () => {
    const { d } = deps({
      post: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    });
    expect(await makeFlowInterceptor(d)(event('[flow] pridaj odkaz'))).toBe(false);
  });

  it('lets only the owner/admins drive it', async () => {
    const { d, post } = deps();
    expect(await makeFlowInterceptor(d)(event('[flow] pridaj odkaz', 'slack:C:1', 'USTRANGER'))).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });

  it('in maintenance holds the message for the flow and tells the person once, not the agent', async () => {
    const notifyHeld = vi.fn(async () => {});
    const { d, post } = deps({ maintenance: () => true, notifyHeld });
    const intercept = makeFlowInterceptor(d);
    expect(await intercept(event('[flow] pridaj odkaz'))).toBe(true);
    expect(await intercept(event('[flow] pridaj odkaz'))).toBe(true); // Slack delivered it twice
    expect(post).not.toHaveBeenCalled();
    expect(notifyHeld).toHaveBeenCalledTimes(1);
    expect(store.listHeld().length).toBe(1);
  });

  it("in maintenance holds a reply on a waiting task's thread too", async () => {
    store.create({
      flow: 'process-controller',
      step: 'outside-process',
      channel_type: 'slack',
      platform_id: 'slack:C0B6B8A1MEV',
      thread_id: 'slack:C0B6B8A1MEV:1.1',
    });
    const notifyHeld = vi.fn(async () => {});
    const { d, post } = deps({ maintenance: () => true, notifyHeld });
    expect(await makeFlowInterceptor(d)(event('áno'))).toBe(true);
    expect(post).not.toHaveBeenCalled();
    expect(notifyHeld).toHaveBeenCalledTimes(1);
    expect(store.listHeld().length).toBe(1);
  });

  it("in maintenance leaves a stranger's [flow] message on its normal route", async () => {
    const { d } = deps({ maintenance: () => true });
    expect(await makeFlowInterceptor(d)(event('[flow] pridaj odkaz', 'slack:C:1', 'USTRANGER'))).toBe(false);
    expect(store.listHeld().length).toBe(0);
  });

  it('a top-level message never resumes a waiting task', async () => {
    store.create({
      flow: 'inbound',
      step: 'proposal',
      channel_type: 'slack',
      platform_id: 'slack:C0B6B8A1MEV',
      thread_id: null,
    });
    const { d, post } = deps();
    expect(await makeFlowInterceptor(d)(event('ok', null))).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });
});

describe('senderUserId', () => {
  it('reads the chat-sdk author and prefixes the channel type', () => {
    expect(senderUserId(event('x'))).toBe(`slack:${OWNER}`);
  });
});

describe('held messages after maintenance', () => {
  const held = (id: string, text: string): InboundEvent => ({
    ...event(text),
    message: { ...event(text).message, id },
  });

  it('waits while the maintenance lasts', async () => {
    store.hold(held('a', '[flow] jedna'));
    const route = vi.fn(async () => {});
    const { d, post } = deps({ maintenance: () => true });
    await drainHeld({ ...d, route });
    expect(post).not.toHaveBeenCalled();
    expect(store.listHeld().length).toBe(1);
  });

  it('a sender who lost the role meanwhile routes normally, never reaching the flow', async () => {
    store.hold(held('a', '[flow] jedna'));
    const route = vi.fn(async (_e: InboundEvent) => {});
    const { d, post } = deps({ mayDrive: async () => false });
    await drainHeld({ ...d, route });
    expect(post).not.toHaveBeenCalled();
    expect(route).toHaveBeenCalledTimes(1);
    expect(store.listHeld().length).toBe(0);
  });

  it('goes to the flow oldest first; what the flow does not take routes normally, once past the interceptor', async () => {
    store.hold(held('a', '[flow] jedna'), '2026-12-12T20:00:00Z');
    store.hold(held('b', '[flow] dve'), '2026-12-12T20:01:00Z');
    const post = vi.fn(async (_u: string, body: unknown) => ({ handled: (body as { text: string }).text === 'jedna' }));
    const { d } = deps({ post });
    const intercept = makeFlowInterceptor(d);
    const route = vi.fn(async (e: InboundEvent) => {
      expect(await intercept(e)).toBe(false); // the router runs the interceptor again: it must stand aside once
    });
    await drainHeld({ ...d, route });
    expect(post.mock.calls.map((c) => (c[1] as { text: string }).text)).toEqual(['jedna', 'dve']);
    expect(route).toHaveBeenCalledTimes(1);
    expect(route.mock.calls[0][0].message.id).toBe('b');
    expect(store.listHeld().length).toBe(0);
    expect(post).toHaveBeenCalledTimes(2); // the bypass did not post b a second time
  });

  it('a flow that does not answer keeps the message and the order, then routes it normally after MAX_HELD_TRIES', async () => {
    store.hold(held('a', '[flow] jedna'), '2026-12-12T20:00:00Z');
    store.hold(held('b', '[flow] dve'), '2026-12-12T20:01:00Z');
    const post = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    const route = vi.fn(async (_e: InboundEvent) => {});
    const { d } = deps({ post });
    await drainHeld({ ...d, route });
    expect(post).toHaveBeenCalledTimes(1); // stopped at the first, b still waits behind it
    expect(store.listHeld().map((h) => h.tries)).toEqual([1, 0]);
    for (let i = 1; i < MAX_HELD_TRIES; i++) await drainHeld({ ...d, route });
    expect(route.mock.calls.map((c) => c[0].message.id)).toContain('a');
  });
});
