import { EventEmitter } from "events";
import { describe, expect, it, vi, type Mock } from "vitest";
import type { Identity } from "../../../src/cci/identity/identity";
import type { CubeKey } from "../../../src/core/cube/coreCube.definitions";
import { PostListener, type PostHandler } from "../../../src/cci/identity/postListener";

describe("PostListener", (): void => {
  /**
   * Restart while one handler runs and another waits. The old queue must skip
   * pending deliveries while drain still protects resources used by the running handler.
   */
  it("invalidates queued work on navigation and drains work from the previous visit", async (): Promise<void> => {
    const author: EventEmitter = new EventEmitter();
    const reader: EventEmitter = new EventEmitter();
    let release: () => void;
    const inFlight: Promise<void> = new Promise<void>((resolve: () => void): void => { release = resolve; });
    const processPost: Mock<() => Promise<void>> = vi.fn((): Promise<void> => inFlight);
    const refresh: Mock<() => Promise<void>> = vi.fn(async (): Promise<void> => {});
    const listener: PostListener = new PostListener();
    listener.begin();
    listener.observe(author as Identity, processPost);
    listener.observe(reader as Identity, refresh);

    // Hold the first delivery open and queue a response update behind it.
    author.emit("postKeyAdded", Buffer.alloc(32) as CubeKey);
    await Promise.resolve();
    reader.emit("postKeyAdded");
    expect(processPost).toHaveBeenCalledOnce();

    // Navigating detaches both identities and invalidates their queued update.
    listener.begin();
    reader.emit("postKeyAdded");
    let drained: boolean = false;
    const drain: Promise<void> = listener.drain().then((): void => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    release();
    await drain;
    expect(refresh).not.toHaveBeenCalled();
    expect(author.listenerCount("postKeyAdded")).toBe(0);
    expect(reader.listenerCount("postKeyAdded")).toBe(0);
  });

  /**
   * A post stalls and fails while a reply from another Identity and a second post
   * arrive. Both sources must share one ordered queue that continues after failure.
   * Otherwise a reply could race the first post or one failed load could block all
   * later updates.
   */
  it("serializes both sources and resumes after a failed delivery", async (): Promise<void> => {
    // Use separate emitters to control arrival order without relying on network timing.
    const author: EventEmitter = new EventEmitter();
    const reader: EventEmitter = new EventEmitter();
    const first: CubeKey = Buffer.alloc(32, 1) as CubeKey;
    const second: CubeKey = Buffer.alloc(32, 2) as CubeKey;
    const events: string[] = [];

    // Hold the first handler open and record when each callback actually runs.
    let release: () => void;
    const blocked: Promise<void> = new Promise<void>((resolve: () => void): void => { release = resolve; });
    const listener: PostListener = new PostListener();
    const processPost: PostHandler = async (key: CubeKey): Promise<void> => {
      if (key === first) {
        events.push("started");
        await blocked;
        events.push("failed");
        throw new Error("unavailable post");
      }
      events.push(key.equals(second) ? "second" : "unexpected");
    };

    // Queue the response between the two author posts while the first handler is blocked.
    listener.begin();
    listener.observe(author as Identity, processPost);
    listener.observe(reader as Identity, (): void => { events.push("response"); });
    author.emit("postKeyAdded", first);
    reader.emit("postKeyAdded", first);
    author.emit("postKeyAdded", second);
    await Promise.resolve();
    expect(events).toEqual(["started"]);

    // Trigger the failure and wait for both queued callbacks to finish in arrival order.
    release();
    await listener.drain();
    expect(events).toEqual(["started", "failed", "response", "second"]);
    listener.stop();
  });

  /**
   * The caller observes the same Identity again while a previous delivery is still running.
   * The new visit must process its post immediately and the old callback must ignore its
   * result. This keeps a slow lookup from blocking or overwriting the reopened view.
   */
  it("starts a fresh visit immediately while the old delivery is still in flight", async (): Promise<void> => {
    // Signal when each handler reaches the relevant point so the visits overlap
    // deterministically.
    const author: EventEmitter = new EventEmitter();
    const key: CubeKey = Buffer.alloc(32) as CubeKey;
    let release: () => void;
    const blocked: Promise<void> = new Promise<void>((resolve: () => void): void => { release = resolve; });
    let started: () => void;
    const inFlight: Promise<void> = new Promise<void>((resolve: () => void): void => { started = resolve; });
    let completed: () => void;
    const freshDelivery: Promise<void> = new Promise<void>((resolve: () => void): void => { completed = resolve; });

    // Model a view update by recording the visit only if it is still current after the
    // wait.
    const delivered: number[] = [];
    const listener: PostListener = new PostListener();
    const processPost: PostHandler = async (_key: CubeKey, visit: number): Promise<void> => {
      if (visit === oldVisit) {
        started();
        await blocked;
      }
      if (listener.isCurrent(visit)) delivered.push(visit);
      if (visit !== oldVisit) completed();
    };

    // Wait until the first callback is running before navigating away.
    const oldVisit: number = listener.begin();
    listener.observe(author as Identity, processPost);
    author.emit("postKeyAdded", key);
    await inFlight;

    // Deliver the same key again and require completion before releasing the old
    // callback.
    const newVisit: number = listener.begin();
    listener.observe(author as Identity, processPost);
    author.emit("postKeyAdded", key);
    await freshDelivery;
    expect(delivered).toEqual([newVisit]);

    // Let the stale callback finish during shutdown and check for late writes and leaked
    // listeners.
    listener.stop();
    release();
    await listener.drain();
    expect(delivered).toEqual([newVisit]);
    expect(author.listenerCount("postKeyAdded")).toBe(0);
  });
});
