/**
 * Flow inbound — sends a chat message to the incoming-message flow instead of
 * an agent, when it is meant for the flow:
 *
 *   - it starts with "[flow]" (the prefix is stripped before the flow sees it), or
 *   - it is posted on a thread where a flow task is waiting for an answer.
 *
 * Everything else routes exactly as before: this is opt-in per message while
 * the flow is being built, not a switch of all traffic.
 *
 * Fail-open by construction. If the flow is down, slow (FLOW_INBOUND_TIMEOUT_MS),
 * errors, or answers handled:false ("not a task"), the message continues to
 * normal routing untouched — a flow outage must never eat a message. Only an
 * explicit handled:true consumes it.
 *
 * Who may drive it: the owner and global admins. The interceptor runs before
 * the router's sender checks, and a flow run costs model calls and posts on
 * the channel, so anyone else's "[flow]" message routes normally (and is
 * logged with the sender id, so a mis-identified owner is diagnosable).
 *
 * Maintenance mode: no flow turns while the operator is editing, but the
 * message is still the flow's. It is held in flow-tasks.db (the person is told
 * once) and handed to the flow when the maintenance is over (`drainHeld`). Held
 * in an agent's session instead, it was released to the agent: on 2026-12-12 a
 * held "[flow]" task reached the admin agent, which built and pushed it itself.
 */
import { getDeliveryAdapter } from '../../delivery.js';
import { getMaintenance, isMaintenance } from '../../maintenance.js';
import { log } from '../../log.js';
import { isGlobalAdmin, isOwner } from '../permissions/db/user-roles.js';
import { registerMessageInterceptor, routeInbound } from '../../router.js';
import type { InboundEvent } from '../../channels/adapter.js';
import type { FlowTaskStore } from './tasks.js';

export const FLOW_INBOUND_URL =
  process.env.FLOW_INBOUND_URL || 'http://127.0.0.1:8000/process-income-msg/inbound/fJXu7oW1cW61f/';
const TIMEOUT_MS = Number(process.env.FLOW_INBOUND_TIMEOUT_MS || 20_000);
const PREFIX = /^\s*\[flow\]\s*/i;
/** Failed hand-overs of a held message (one per drain tick) before it routes normally instead. */
export const MAX_HELD_TRIES = 10;
const DRAIN_MS = 30_000;

interface Content {
  text?: unknown;
  senderId?: unknown;
  sender?: unknown;
  author?: { userId?: unknown };
}

function parse(event: InboundEvent): Content {
  try {
    return JSON.parse(event.message.content) as Content;
  } catch {
    return {};
  }
}

/** Same resolution the permissions module uses: chat-sdk nests the author. */
export function senderUserId(event: InboundEvent, c: Content = parse(event)): string | null {
  const raw =
    (typeof c.senderId === 'string' && c.senderId) ||
    (typeof c.sender === 'string' && c.sender) ||
    (typeof c.author?.userId === 'string' && c.author.userId) ||
    null;
  if (!raw) return null;
  return raw.includes(':') ? raw : `${event.channelType}:${raw}`;
}

export interface FlowInboundDeps {
  store: () => FlowTaskStore;
  maintenance: () => boolean;
  mayDrive: (userId: string) => Promise<boolean>;
  post: (url: string, body: unknown, timeoutMs: number) => Promise<{ handled?: unknown } | null>;
  /** Tells the person on the message's thread that it waits for the maintenance to end. */
  notifyHeld?: (event: InboundEvent) => Promise<void>;
}

/**
 * Messages a drain gave back to normal routing: they pass the interceptor once
 * untouched, or routeInbound would hand them straight to the flow again.
 */
const bypass = new Set<string>();

function flowBody(event: InboundEvent, text: string, prefixed: boolean, userId: string) {
  return {
    text: prefixed ? text.replace(PREFIX, '') : text,
    channel_type: event.channelType,
    platform_id: event.platformId,
    thread_id: event.threadId,
    instance: event.instance ?? event.channelType,
    sender: userId,
    message_id: event.message.id,
  };
}

export function makeFlowInterceptor(deps: FlowInboundDeps) {
  return async (event: InboundEvent): Promise<boolean> => {
    if (bypass.delete(event.message.id)) return false;
    const c = parse(event);
    const text = typeof c.text === 'string' ? c.text : '';
    const prefixed = PREFIX.test(text);
    let waiting = false;
    if (!prefixed && event.threadId) {
      try {
        waiting = !!deps.store().findOpen(event.channelType, event.platformId, event.threadId);
      } catch (err) {
        log.warn('Flow inbound: task lookup failed — routing normally', { err: String(err) });
        return false;
      }
    }
    if (!prefixed && !waiting) return false;

    const userId = senderUserId(event, c);
    if (!userId || !(await deps.mayDrive(userId))) {
      log.info('Flow inbound: sender may not drive the flow — routing normally', { userId, prefixed, waiting });
      return false;
    }

    if (deps.maintenance()) {
      try {
        if (deps.store().hold(event) && deps.notifyHeld) {
          void deps
            .notifyHeld(event)
            .catch((err) => log.warn('Flow inbound: held notice failed', { err: String(err) }));
        }
      } catch (err) {
        // Not lost either way: the normal route holds it in the agent's session.
        log.warn('Flow inbound: could not hold for the flow — routing normally', { err: String(err) });
        return false;
      }
      log.info('Flow inbound: maintenance mode — held for the flow', { prefixed, waiting, thread: event.threadId });
      return true;
    }

    const body = flowBody(event, text, prefixed, userId);
    try {
      const res = await deps.post(FLOW_INBOUND_URL, body, TIMEOUT_MS);
      const handled = res?.handled === true;
      log.info('Flow inbound: sent to flow', { prefixed, waiting, handled, thread: event.threadId });
      return handled;
    } catch (err) {
      log.warn('Flow inbound: flow unreachable — routing normally', { err: String(err) });
      return false;
    }
  };
}

export interface DrainDeps extends FlowInboundDeps {
  route: (event: InboundEvent) => Promise<void>;
}

/**
 * Hands the held messages to the flow, oldest first, once the maintenance is
 * over. What the flow does not take (handled:false) routes normally. A flow
 * that does not answer is tried again on the next tick and the drain stops
 * there, so the order holds; after MAX_HELD_TRIES the message routes normally,
 * the same fail-open as a live message.
 */
export async function drainHeld(deps: DrainDeps): Promise<void> {
  if (deps.maintenance()) return;
  const store = deps.store();
  for (const { event } of store.listHeld<InboundEvent>()) {
    const c = parse(event);
    const text = typeof c.text === 'string' ? c.text : '';
    const userId = senderUserId(event, c);
    let handled = false;
    try {
      // Checked again: a role revoked during the maintenance no longer drives the flow.
      if (userId && (await deps.mayDrive(userId))) {
        const res = await deps.post(FLOW_INBOUND_URL, flowBody(event, text, PREFIX.test(text), userId), TIMEOUT_MS);
        handled = res?.handled === true;
      }
    } catch (err) {
      const tries = store.failHeld(event.message.id);
      if (tries < MAX_HELD_TRIES) {
        log.warn('Flow inbound: flow unreachable for a held message — next tick', { tries, err: String(err) });
        return;
      }
      log.warn('Flow inbound: held message given up on — routing normally', { tries, err: String(err) });
    }
    log.info('Flow inbound: held message released', { handled, thread: event.threadId });
    if (!handled) {
      bypass.add(event.message.id);
      try {
        await deps.route(event);
      } catch (err) {
        log.error('Flow inbound: routing a released message failed — kept for the next tick', { err: String(err) });
        return;
      } finally {
        bypass.delete(event.message.id); // consumed by the interceptor inside route(), or never to be
      }
    }
    store.dropHeld(event.message.id);
  }
}

/** The one-time notice on the thread a held message will be answered on. */
async function notifyHeld(event: InboundEvent): Promise<void> {
  const adapter = getDeliveryAdapter();
  if (!adapter) return;
  const reason = getMaintenance()?.reason ?? 'maintenance';
  const threadId = event.threadId ?? (event.channelType === 'cli' ? null : `${event.platformId}:${event.message.id}`);
  const text =
    `🔧 The agent system is in maintenance (${reason}). ` +
    'Your [flow] message is queued and goes to the process as soon as it is back — nothing is lost.';
  await adapter.deliver(
    event.channelType,
    event.platformId,
    threadId,
    'chat',
    JSON.stringify({ text }),
    undefined,
    event.instance,
  );
}

async function postJson(url: string, body: unknown, timeoutMs: number): Promise<{ handled?: unknown } | null> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`flow answered HTTP ${res.status}`);
  return (await res.json()) as { handled?: unknown };
}

export function registerFlowInbound(store: () => FlowTaskStore): void {
  const deps: DrainDeps = {
    store,
    maintenance: isMaintenance,
    mayDrive: async (u) => (await isOwner(u)) || (await isGlobalAdmin(u)),
    post: postJson,
    notifyHeld,
    route: routeInbound,
  };
  registerMessageInterceptor(makeFlowInterceptor(deps));
  let draining = false;
  setInterval(() => {
    if (draining) return;
    draining = true;
    drainHeld(deps)
      .catch((err) => log.error('Flow inbound: drain failed', { err: String(err) }))
      .finally(() => {
        draining = false;
      });
  }, DRAIN_MS).unref();
}
