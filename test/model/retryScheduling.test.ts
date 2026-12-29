import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CubeKey } from "../../src/core/cube/coreCube.definitions";
import { CubeInfo } from "../../src/core/cube/cubeInfo";
import { CubeStore } from "../../src/core/cube/cubeStore";
import { combineAbortSignals, untilCollected } from "../../src/core/cube/cubeRetrievalUtil";
import { RequestScheduler } from "../../src/core/networking/cubeRetrieval/requestScheduler";
import { RoundrobinStrategy } from "../../src/core/networking/cubeRetrieval/requestStrategy";
import { NetConstants } from "../../src/core/networking/networkDefinitions";
import { CubeRequestMessage } from "../../src/core/networking/networkMessage";
import { DummyNetworkManager } from "../../src/core/networking/testingDummies/dummyNetworkManager";
import { DummyNetworkPeer } from "../../src/core/networking/testingDummies/dummyNetworkPeer";
import { PeerDB } from "../../src/core/peering/peerDB";
import { testCoreOptions } from "../core/testcore.definition";

/** Produce distinct keys even when exercising more than 256 slots. */
function key(index: number): CubeKey {
  const value: CubeKey = Buffer.alloc(NetConstants.CUBE_KEY_SIZE) as CubeKey;
  value.writeUInt32BE(index);
  return value;
}

describe('persistent Cube scheduling', () => {
  let store: CubeStore;
  let manager: DummyNetworkManager;
  let scheduler: RequestScheduler;
  let peer: DummyNetworkPeer;

  beforeEach(async () => {
    store = new CubeStore({ ...testCoreOptions });
    await store.readyPromise;
    manager = new DummyNetworkManager(store, new PeerDB(), {
      ...testCoreOptions, lightNode: true, requestInterval: 10, requestScaleFactor: 1,
      interactiveRequestDelay: 1, requestTimeout: 4, requestStrategy: new RoundrobinStrategy(),
    });
    scheduler = manager.scheduler;
    peer = new DummyNetworkPeer(manager, undefined, store, { networkTimeoutMillis: 5 });
    manager.outgoingPeers = [peer];
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  });

  /**
   * A retrieval handle can end when either its own owner or the enclosing
   * retriever shuts down. The combined signal must also reflect a lifetime
   * that had already ended before the handle was created.
   */
  it('combines active and already-aborted retrieval lifetimes', () => {
    const owner: AbortController = new AbortController();
    const retriever: AbortController = new AbortController();
    const combined: AbortSignal = combineAbortSignals([owner.signal, retriever.signal]);

    expect(combined.aborted).toBe(false);
    retriever.abort();
    expect(combined.aborted).toBe(true);

    const alreadyClosed: AbortController = new AbortController();
    alreadyClosed.abort();
    expect(combineAbortSignals([owner.signal, alreadyClosed.signal]).aborted).toBe(true);
  });

  afterEach(async () => {
    await scheduler.shutdown();
    vi.useRealTimers();
    await Promise.all([store.shutdown(), manager.peerDB.shutdown()]);
  });

  /**
   * A full message of unanswered keys becomes eligible again. At each turn
   * another screen requests three quarters of a message of brand new keys.
   * Check the encoded messages so truncation cannot conceal starvation.
   * Every old key gets its second turn before any gets a third.
   */
  it('rotates retries while admitting fresh work in every full message', async () => {
    const capacity: number = NetConstants.MAX_CUBES_PER_MESSAGE;
    const quota: number = Math.floor(capacity / 4);
    const owner: AbortController = new AbortController();
    for (let i: number = 0; i < capacity; i++) {
      void scheduler.requestCube(key(i), { retryUntil: owner.signal });
    }
    vi.advanceTimersByTime(6);
    await Promise.resolve();
    expect((peer.sentMessages[0] as CubeRequestMessage).keyCount).toBe(capacity);

    const retried: number[] = [];
    for (let round: number = 0; round < 4; round++) {
      // The short-lived readers time out before the next retry cycle.
      const first: number = (round + 1) * capacity;
      for (let i: number = first; i < first + capacity - quota; i++) {
        void scheduler.requestCube(key(i));
      }
      vi.advanceTimersByTime(6);
      await Promise.resolve();
      expect(peer.sentMessages).toHaveLength(round + 2);
      const message: CubeRequestMessage = peer.sentMessages.at(-1) as CubeRequestMessage;
      const keys: number[] = Array.from(message.cubeKeys(), (k: CubeKey): number => k.readUInt32BE());
      expect(message.value.length).toBe(NetConstants.COUNT_SIZE + capacity * NetConstants.CUBE_KEY_SIZE);
      expect(keys.filter((id: number): boolean => id >= first)).toHaveLength(capacity - quota);
      retried.push(...keys.filter((id: number): boolean => id < capacity));
    }
    expect(new Set(retried).size).toBe(capacity);
    expect(retried).toHaveLength(capacity);

    // With only retries outstanding, the cap still applies. Closing the owner
    // must clear both queued keys and those in flight.
    vi.advanceTimersByTime(10);
    expect((peer.sentMessages.at(-1) as CubeRequestMessage).keyCount).toBe(quota);
    owner.abort();
    vi.advanceTimersByTime(100);
    expect(peer.sentMessages).toHaveLength(6);
    expect(scheduler.cubeAlreadyRequested(key(0))).toBe(false);
  }, 30000);

  /**
   * Two modules request the same missing key alongside a bounded read, in
   * both arrival orders. A timeout and a shutdown must leave one network
   * request alive, with no duplicate attempts or abandoned monitor.
   */
  it.each([true, false])('isolates caller deadlines, bounded first = %s', async (boundedFirst: boolean) => {
    const a: AbortController = new AbortController();
    let close: () => void;
    const until: Promise<void> = new Promise((resolve): void => { close = resolve; });
    let finite: Promise<CubeInfo>;
    if (boundedFirst) finite = scheduler.requestCube(key(1));
    const first: Promise<CubeInfo> = scheduler.requestCube(key(1), { retryUntil: a.signal });
    const second: Promise<CubeInfo> = scheduler.requestCube(key(1).toString('hex'), { retryUntil: until });
    if (!boundedFirst) finite = scheduler.requestCube(key(1));

    await vi.advanceTimersByTimeAsync(4);
    await expect(finite).resolves.toBeUndefined();
    close();
    await expect(second).resolves.toBeUndefined();
    expect(scheduler.cubeAlreadyRequested(key(1))).toBe(true);
    await vi.advanceTimersByTimeAsync(12);
    expect(peer.sentMessages).toHaveLength(2);
    for (const message of peer.sentMessages) expect((message as CubeRequestMessage).keyCount).toBe(1);

    a.abort();
    await expect(first).resolves.toBeUndefined();
    expect(scheduler.cubeAlreadyRequested(key(1))).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(peer.sentMessages).toHaveLength(2);
  });

  /**
   * An offline reader has no peers when the first deadline passes. Restoring
   * connectivity alone must wake the request. The round-robin strategy must
   * never advance with an empty list or it could stay unusable forever.
   */
  it('resumes offline work and releases pending readers on scheduler shutdown', async () => {
    manager.outgoingPeers = [];
    const result: Promise<CubeInfo> = scheduler.requestCube(key(3), { retryUntil: new AbortController().signal });
    await vi.advanceTimersByTimeAsync(35);
    expect(peer.sentMessages).toHaveLength(0);
    manager.outgoingPeers = [peer];
    await vi.advanceTimersByTimeAsync(10);
    expect(peer.sentMessages).toHaveLength(1);
    await scheduler.shutdown();
    await expect(result).resolves.toBeUndefined();
    expect(scheduler.cubeAlreadyRequested(key(3))).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(peer.sentMessages).toHaveLength(1);
  });

  /**
   * An application contacts a chosen peer while the ordinary strategy selects
   * another. A retry sent to the default peer would disclose a directed key.
   * Cancelled callers must cause no new traffic, even on the immediate path.
   */
  it('honours the chosen peer through retries and pre-cancellation', async () => {
    const target: DummyNetworkPeer = new DummyNetworkPeer(manager, undefined, store, { networkTimeoutMillis: 5 });
    manager.outgoingPeers.push(target);
    const stop: AbortController = new AbortController();
    const result: Promise<CubeInfo> = scheduler.requestCube(key(2), { requestFrom: target, retryUntil: stop.signal });
    await vi.advanceTimersByTimeAsync(16);
    expect(target.sentMessages).toHaveLength(2);
    expect(peer.sentMessages).toHaveLength(0);
    stop.abort();
    await expect(result).resolves.toBeUndefined();
    expect(scheduler.cubeAlreadyRequested(key(2))).toBe(false);
    const sentToTarget: number = target.sentMessages.length;
    await expect(scheduler.requestCube(key(4), { requestFrom: target, retryUntil: stop.signal })).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(100);
    expect(target.sentMessages).toHaveLength(sentToTarget);
    expect(peer.sentMessages).toHaveLength(0);
  });

  /**
   * A directed request has lost its peer while another caller can use any
   * connected peer. The latter must still issue its own request and complete;
   * sharing the directed retry would strand it despite available peers.
   */
  it('lets an unrestricted caller progress when a directed peer goes offline', async () => {
    const target: DummyNetworkPeer = new DummyNetworkPeer(manager, undefined, store, { networkTimeoutMillis: 5 });
    manager.outgoingPeers.push(target);
    const directed: AbortController = new AbortController();
    const unrestricted: AbortController = new AbortController();
    const first: Promise<CubeInfo> = scheduler.requestCube(key(25), { requestFrom: target, retryUntil: directed.signal });
    target.online = false;
    manager.outgoingPeers = [peer];
    const second: Promise<CubeInfo> = scheduler.requestCube(key(25), { retryUntil: unrestricted.signal });
    await vi.advanceTimersByTimeAsync(10);
    expect(peer.sentMessages.length).toBeGreaterThan(0);
    expect(Array.from((peer.sentMessages[0] as CubeRequestMessage).cubeKeys())).toContainEqual(key(25));
    directed.abort();
    unrestricted.abort();
    await expect(first).resolves.toBeUndefined();
    await expect(second).resolves.toBeUndefined();
  });

  /**
   * A module has no explicit shutdown hook. Drop the last owner reference
   * while a key is queued and check actual GC releases the request. A strong
   * reference in the registry or scheduler would let abandoned work accumulate.
   */
  it.runIf(global.gc)('releases a collected owner without explicit cancellation', async () => {
    vi.useRealTimers();
    let owner: object = {};
    const signal: AbortSignal = untilCollected(owner);
    expect(untilCollected(owner)).toBe(signal);
    const result: Promise<CubeInfo> = scheduler.requestCube(key(9), { retryUntil: signal });
    owner = undefined;
    await vi.waitFor((): void => {
      global.gc();
      expect(signal.aborted).toBe(true);
    }, { timeout: 3000 });
    await expect(result).resolves.toBeUndefined();
    expect(scheduler.cubeAlreadyRequested(key(9))).toBe(false);
  });
});
