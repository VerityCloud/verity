import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CubeKey } from "../../src/core/cube/coreCube.definitions";
import { CubeInfo } from "../../src/core/cube/cubeInfo";
import { CubeStore } from "../../src/core/cube/cubeStore";
import { combineAbortSignals, untilCollected } from "../../src/core/cube/cubeRetrievalUtil";
import { cubeRetryDelay, RequestScheduler } from "../../src/core/networking/cubeRetrieval/requestScheduler";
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
    // Keep storage and the scheduler real; only time and peer responses are
    // controlled so message capacity and retry ordering are observable.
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
   * An unanswered full message must be retried using all available space.
   * A fixed retry quota would needlessly leave most of the message empty.
   */
  it('uses the full message for eligible retries when there is no fresh work', async () => {
    // Fill one complete message with missing keys so the next message cannot
    // appear full unless the scheduler reuses every eligible retry slot.
    const capacity: number = NetConstants.MAX_CUBES_PER_MESSAGE;
    const owner: AbortController = new AbortController();
    for (let i: number = 0; i < capacity; i++) {
      void scheduler.requestCube(key(i), { retryUntil: owner.signal });
    }
    await vi.advanceTimersByTimeAsync(6);
    expect((peer.sentMessages[0] as CubeRequestMessage).keyCount).toBe(capacity);
    // Wait beyond the peer timeout without adding fresh work.
    await vi.advanceTimersByTimeAsync(20);
    expect((peer.sentMessages[1] as CubeRequestMessage).keyCount).toBe(capacity);
    owner.abort();
  }, 30000);

  /**
   * A timed-out request and a full batch of newly requested keys have equal
   * scheduling scores. Any capacity-sized subset may be selected, but no key
   * may appear twice in the same message.
   */
  it('fills a batch with distinct equal-score requests', async () => {
    // At time zero, a first attempt sent at 1 ms and a request created at
    // 6 ms have equal scores when one attempt costs 5 ms of priority.
    vi.setSystemTime(0);
    scheduler.options.retryPriorityPenalty = 0.005;
    const capacity: number = NetConstants.MAX_CUBES_PER_MESSAGE;
    const owner: AbortController = new AbortController();
    void scheduler.requestCube(key(0), { retryUntil: owner.signal });
    await vi.advanceTimersByTimeAsync(6);
    expect(peer.sentMessages).toHaveLength(1);

    // The failed request is queued before these new keys, and all are
    // eligible together when the next scheduler turn runs.
    for (let i: number = 1; i <= capacity; i++) {
      void scheduler.requestCube(key(i), { retryUntil: owner.signal });
    }
    await vi.advanceTimersByTimeAsync(1);
    const batch: CubeRequestMessage = peer.sentMessages[1] as CubeRequestMessage;
    const sent: number[] = Array.from(batch.cubeKeys(), (k: CubeKey): number => k.readUInt32BE());
    expect(sent).toHaveLength(capacity);
    expect(new Set(sent).size).toBe(capacity);
    expect(sent.every((value: number): boolean => value >= 0 && value <= capacity)).toBe(true);
    owner.abort();
  }, 30000);

  /**
   * A full backlog of failed requests competes with new requests. The new
   * requests fit in the next message and its unused slots carry older work.
   * Once the older work has waited long enough it also gets priority.
   */
  it('shares full messages and eventually serves older retries', async () => {
    // Lower the priority penalty explicitly so fresh keys initially lead,
    // while the already-failed keys can still age into later messages.
    const capacity: number = NetConstants.MAX_CUBES_PER_MESSAGE;
    const freshCount: number = 3 * capacity / 4;
    scheduler.options.retryPriorityPenalty = 0.1;
    const owner: AbortController = new AbortController();
    for (let i: number = 0; i < capacity; i++) {
      void scheduler.requestCube(key(i), { retryUntil: owner.signal });
    }
    await vi.advanceTimersByTimeAsync(6);
    // Add fresh work after the first message is in flight; this forces both
    // classes of requests to compete for the second message's capacity.
    for (let i: number = 0; i < freshCount; i++) {
      void scheduler.requestCube(key(capacity + i), { retryUntil: owner.signal });
    }
    await vi.advanceTimersByTimeAsync(2);
    const batch: CubeRequestMessage = peer.sentMessages[1] as CubeRequestMessage;
    const keys: number[] = Array.from(batch.cubeKeys(), (k: CubeKey): number => k.readUInt32BE());
    // The unused quarter must carry retries rather than leave capacity idle.
    expect(keys.filter((id: number): boolean => id >= capacity)).toHaveLength(freshCount);
    expect(keys.filter((id: number): boolean => id < capacity)).toHaveLength(capacity - freshCount);
    await vi.advanceTimersByTimeAsync(5);
    // Check all older keys eventually appeared, not merely a few favored ones.
    const sent: number[] = peer.sentMessages.slice(1).flatMap((message: CubeRequestMessage): number[] =>
      Array.from(message.cubeKeys(), (k: CubeKey): number => k.readUInt32BE()));
    expect(new Set(sent.filter((id: number): boolean => id < capacity)).size).toBe(capacity);
    owner.abort();
  }, 30000);

  /**
   * A missing Cube is retried freely until the configured threshold. Once the
   * threshold is reached, the next request must wait for the configured delay.
   * Cancelling during that delay must prevent any further network messages.
   */
  it('delays repeated failures after the configured threshold', async () => {
    // Make the threshold small so a few simulated peer timeouts enter forced
    // backoff without advancing through the production default of 100 tries.
    scheduler.options.retryFreeAttempts = 2;
    scheduler.options.retryInitialDelay = 10;
    scheduler.options.retryMaxDelay = 86400;
    scheduler.options.retryGrowthPeriod = 30 * 86400;
    const owner: AbortController = new AbortController();
    void scheduler.requestCube(key(3), { retryUntil: owner.signal });
    await vi.advanceTimersByTimeAsync(20);
    expect(peer.sentMessages).toHaveLength(2);
    // The next send must occur after the forced delay, then cancellation must
    // prevent any messages beyond it.
    await vi.advanceTimersByTimeAsync(9990);
    expect(peer.sentMessages).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(30);
    expect(peer.sentMessages).toHaveLength(3);
    owner.abort();
    await vi.advanceTimersByTimeAsync(20000);
    expect(peer.sentMessages).toHaveLength(3);
  });

  /**
   * A peer becomes unreachable after a persistent request enters its forced
   * delay. Reconnecting does not shorten that delay or start a new attempt.
   */
  it('keeps the forced retry deadline across a disconnection', async () => {
    // Disconnect only after the first failed attempt has established a
    // deadline; reconnecting should not reset its attempt history.
    scheduler.options.retryFreeAttempts = 1;
    scheduler.options.retryInitialDelay = 10;
    const owner: AbortController = new AbortController();
    void scheduler.requestCube(key(42), { retryUntil: owner.signal });
    await vi.advanceTimersByTimeAsync(10);
    expect(peer.sentMessages).toHaveLength(1);
    manager.outgoingPeers = [];
    await vi.advanceTimersByTimeAsync(1000);
    manager.outgoingPeers = [peer];
    // Observe both sides of the original deadline.
    await vi.advanceTimersByTimeAsync(8000);
    expect(peer.sentMessages).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1100);
    expect(peer.sentMessages).toHaveLength(2);
    owner.abort();
  });

  /**
   * Persistent failures stay close to the initial delay during the first day,
   * then gradually reach the configured maximum after a month.
   */
  it('grows forced delays slowly and caps them after the growth period', () => {
    // Check the free-attempt boundary, intermediate ages, and both sides of
    // the configured growth-period cap.
    expect(cubeRetryDelay(99, 30 * 86400, scheduler.options)).toBe(0);
    expect(cubeRetryDelay(100, 0, scheduler.options)).toBe(10);
    expect(cubeRetryDelay(100, 86400, scheduler.options)).toBeCloseTo(13.2, 0);
    expect(cubeRetryDelay(100, 7 * 86400, scheduler.options)).toBeCloseTo(1107, -1);
    expect(cubeRetryDelay(100, 30 * 86400, scheduler.options)).toBe(86400);
    expect(cubeRetryDelay(100, 60 * 86400, scheduler.options)).toBe(86400);
  });

  /**
   * Two modules request the same missing key alongside a bounded read, in
   * both arrival orders. A timeout and a shutdown must leave one network
   * request alive, with no duplicate attempts or abandoned monitor.
   */
  it.each([true, false])('isolates caller deadlines, bounded first = %s', async (boundedFirst: boolean) => {
    // Vary which caller creates the shared key request first; the finite
    // deadline must stay independent of the two persistent lifetimes.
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
    // The remaining caller must keep one wire request active, with no
    // duplicate key in any message.
    expect(scheduler.cubeAlreadyRequested(key(1))).toBe(true);
    await vi.advanceTimersByTimeAsync(12);
    expect(peer.sentMessages.length).toBeGreaterThanOrEqual(2);
    for (const message of peer.sentMessages) expect((message as CubeRequestMessage).keyCount).toBe(1);

    a.abort();
    // Once the last caller leaves, no timeout callback may requeue the key.
    await expect(first).resolves.toBeUndefined();
    expect(scheduler.cubeAlreadyRequested(key(1))).toBe(false);
    const sentCount: number = peer.sentMessages.length;
    await vi.advanceTimersByTimeAsync(100);
    expect(peer.sentMessages).toHaveLength(sentCount);
  });

  /**
   * An offline reader has no peers when the first deadline passes. Restoring
   * connectivity alone must wake the request. The round-robin strategy must
   * never advance with an empty list or it could stay unusable forever.
   */
  it('resumes offline work and releases pending readers on scheduler shutdown', async () => {
    // Begin with no peers so retry scheduling, rather than a new request,
    // must discover the peer when connectivity returns.
    manager.outgoingPeers = [];
    const result: Promise<CubeInfo> = scheduler.requestCube(key(3), { retryUntil: new AbortController().signal });
    await vi.advanceTimersByTimeAsync(35);
    expect(peer.sentMessages).toHaveLength(0);
    manager.outgoingPeers = [peer];
    await vi.advanceTimersByTimeAsync(10);
    expect(peer.sentMessages).toHaveLength(1);
    await scheduler.shutdown();
    // Shutdown releases the waiter and prevents its timeout from rearming.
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
    // Keep a default peer online so sending to the wrong destination would
    // be visible rather than disappearing into an empty peer list.
    const target: DummyNetworkPeer = new DummyNetworkPeer(manager, undefined, store, { networkTimeoutMillis: 5 });
    manager.outgoingPeers.push(target);
    const stop: AbortController = new AbortController();
    const result: Promise<CubeInfo> = scheduler.requestCube(key(2), { requestFrom: target, retryUntil: stop.signal });
    await vi.advanceTimersByTimeAsync(16);
    expect(target.sentMessages.length).toBeGreaterThanOrEqual(2);
    expect(peer.sentMessages).toHaveLength(0);
    stop.abort();
    // A caller whose signal is already aborted must never send immediately.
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
    // Start the directed request while its target is online, then remove that
    // route before a general caller asks for the same key.
    const target: DummyNetworkPeer = new DummyNetworkPeer(manager, undefined, store, { networkTimeoutMillis: 5 });
    manager.outgoingPeers.push(target);
    const directed: AbortController = new AbortController();
    const unrestricted: AbortController = new AbortController();
    const first: Promise<CubeInfo> = scheduler.requestCube(key(25), { requestFrom: target, retryUntil: directed.signal });
    target.online = false;
    manager.outgoingPeers = [peer];
    const second: Promise<CubeInfo> = scheduler.requestCube(key(25), { retryUntil: unrestricted.signal });
    // A general request must use the still-online peer rather than inherit
    // the directed request's unusable destination.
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
    // Real timers let the finalizer run; the owner must not be captured by
    // any pending callback after the local reference is dropped.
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
