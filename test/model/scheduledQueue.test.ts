import { describe, expect, it } from 'vitest';
import { CubeKey } from '../../src/core/cube/coreCube.definitions';
import { ScheduledCubeRequest } from '../../src/core/networking/cubeRetrieval/pendingRequest';
import { ScheduledQueue } from '../../src/core/networking/cubeRetrieval/scheduledQueue';
import { DummyNetworkPeer } from '../../src/core/networking/testingDummies/dummyNetworkPeer';

/** Construct an independently cancellable queued request. */
function request(value: number, peer?: DummyNetworkPeer): ScheduledCubeRequest {
  const key: CubeKey = Buffer.alloc(32, value) as CubeKey;
  return new ScheduledCubeRequest(key, peer, (): void => {});
}

describe('ScheduledQueue', () => {
  /**
   * Delayed requests become ready in deadline order, then compete by score.
   * Cancelling a delayed or ready request must remove it from both indexes;
   * otherwise obsolete work can be sent or keep the scheduler awake.
   */
  it('promotes deadlines and removes cancelled work', () => {
    const queue: ScheduledQueue = new ScheduledQueue((): number => 10);
    const early: ScheduledCubeRequest = request(1);
    const late: ScheduledCubeRequest = request(2);
    const cancelled: ScheduledCubeRequest = request(3);
    early.eligibleAt = 5;
    late.eligibleAt = 8;
    cancelled.eligibleAt = 6;
    early.lastAttemptAt = 9;
    late.lastAttemptAt = 1;
    queue.add(early, 0);
    queue.add(late, 0);
    queue.add(cancelled, 0);
    queue.delete(cancelled);
    expect(queue.nextDeadline).toBe(5);
    queue.promote(5);
    expect(queue.pop()).toBe(early);
    expect(queue.nextDeadline).toBe(8);
    queue.promote(8);
    queue.delete(late);
    expect(queue.size).toBe(0);
    expect(queue.pop()).toBeUndefined();
  });

  /**
   * An offline directed destination must not block a general request; after
   * the destination comes online its queued work must become selectable.
   */
  it('updates directed ready work when its peer changes availability', () => {
    const peer: DummyNetworkPeer = new DummyNetworkPeer();
    peer.online = false;
    const queue: ScheduledQueue = new ScheduledQueue((): number => 0);
    const directed: ScheduledCubeRequest = request(1, peer);
    const general: ScheduledCubeRequest = request(2);
    queue.add(directed, 0);
    queue.add(general, 0);
    expect(queue.pop()).toBe(general);
    expect(queue.pop()).toBeUndefined();
    peer.online = true;
    queue.peerChanged(peer);
    expect(queue.pop()).toBe(directed);
  });
  /**
   * A caller may change the scheduler's retry penalty while work is queued.
   * The next selection must use the new score for every existing request.
   */
  it('reorders ready work after the retry penalty changes', () => {
    let penalty: number = 0;
    const queue: ScheduledQueue = new ScheduledQueue((): number => penalty);
    const retried: ScheduledCubeRequest = request(4);
    const fresh: ScheduledCubeRequest = request(5);
    retried.lastAttemptAt = 1;
    retried.attempts = 2;
    fresh.lastAttemptAt = 5;
    queue.add(retried, 0);
    queue.add(fresh, 0);
    penalty = 10;
    expect(queue.pop()).toBe(fresh);
    expect(queue.pop()).toBe(retried);
  });

});
