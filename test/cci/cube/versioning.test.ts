import { DeferredPromise } from "../../../src/core/helpers/promises";
import { beforeAll, describe, expect, it, vi } from "vitest";
import sodium from "libsodium-wrappers-sumo";
import type { CubeKey } from "../../../src/core/cube/coreCube.definitions";
import { Cube } from "../../../src/cci/cube/cube";
import { VerityField } from "../../../src/cci/cube/verityField";
import { Relationship, RelationshipType } from "../../../src/cci/cube/relationship";
import {
  ancestorKeys, directlyReferencedAncestorKeys, inheritedReplacementRelationships,
  availableAncestors, ancestorKeyStrings, isSameOrSuccessor,
  replacementRelationships, VeritableVersionIndex, type VersionTraversalOptions,
  type VersionInfo, type VersionLoader, type VersionAccess,
  type VersionSource,
} from "../../../src/cci/cube/versioning";

/** A local store without historical bodies. */
const missing: VersionLoader = async (): Promise<undefined> => undefined;

interface NamedVersion extends VersionInfo {
  readonly title: string;
}

describe("Veritable histories", (): void => {
  let first: Cube, middle: Cube, last: Cube;

  beforeAll(async (): Promise<void> => {
    await sodium.ready;
    // Real Cubes exercise key derivation and relationship parsing independently of any app.
    first = Cube.Create({ requiredDifficulty: 0, fields: [VerityField.Payload("first")] });
    middle = Cube.Create({ requiredDifficulty: 0, fields: [
      VerityField.RelatesTo(RelationshipType.REPLACES, await first.getKey())] });
    last = Cube.Create({ requiredDifficulty: 0, fields: [
      VerityField.RelatesTo(RelationshipType.REPLACES, await middle.getKey()),
      VerityField.RelatesTo(RelationshipType.REPLACES, await first.getKey())] });
  });

  /**
   * V3 explicitly replaces V2 and V1. A reader holding only V3 can establish that it
   * satisfies a reference to V1. The reverse comparison must fail even when both bodies are
   * in memory.
   *
   * A symmetric match could admit obsolete data. Requiring a lookup for an explicit link
   * would make the result depend on historical availability.
   */
  it("matches directed links without fetching advertised ancestors", async (): Promise<void> => {
    // Fail immediately if either comparison attempts to retrieve an advertised target.
    const unexpected: VersionLoader = async (): Promise<never> => { throw new Error("unexpected lookup"); };
    expect(await isSameOrSuccessor(last, await first.getKeyString(), { local: unexpected })).toBe(true);
    expect(await isSameOrSuccessor(first, last, { local: unexpected })).toBe(false);

    // Even recursive publication stops before looking beyond the requested fields.
    expect(await replacementRelationships(last, { local: unexpected }, { maxReplacements: 1 })).toHaveLength(1);
    const links: Relationship[] = await replacementRelationships(last, { local: unexpected }, { maxReplacements: 2, followReplacements: true });
    expect(links.map((rel: Relationship): string => rel.remoteKeyString))
      .toEqual([await last.getKeyString(), await middle.getKeyString()]);
  });

  /**
   * An adapter method may depend on its own store. Both key-based comparisons
   * and publication must preserve the receiver when resolving a bare key.
   */
  it("keeps the adapter as the receiver for claim lookups", async (): Promise<void> => {
    const access: VersionAccess<Cube> & { stored: Cube } = {
      stored: middle,
      async local(): Promise<Cube> { return this.stored; },
      async remote(): Promise<Cube> { return this.stored; },
      async loadLocalMetadata(): Promise<VersionInfo> {
        return { key: await this.stored.getKey(), predecessors: [await first.getKey()] };
      },
    };

    // Exercise local metadata, explicit remote access and the local body fallback.
    const key: CubeKey = await middle.getKey();
    expect(await isSameOrSuccessor(key, first, access)).toBe(true);
    expect(await isSameOrSuccessor(key, first, access, { fetchRemotePredecessors: true })).toBe(true);
    delete access.loadLocalMetadata;
    const links: Relationship[] = await replacementRelationships(key, access, { maxReplacements: 2 });
    expect(links.map((link: Relationship): string => link.remoteKeyString))
      .toEqual([await middle.getKeyString(), await first.getKeyString()]);
  });

  /**
   * The index receives V1 and a V3 naming only V2. With V2 missing, both posts must remain
   * current. Once V2 is stored locally, revisiting V3 should retire V1 without contacting
   * peers.
   *
   * Ignoring a duplicate before examining its ancestry would leave an obsolete post visible
   * indefinitely.
   */
  it("resolves indirect claims as soon as the missing body is local", async () => {
    // Build a V3 with a single field so no direct V1 link can explain retirement.
    const single: Cube = Cube.Create({ requiredDifficulty: 0, fields: [
      VerityField.RelatesTo(RelationshipType.REPLACES, await middle.getKey())] });
    const index: VeritableVersionIndex = new VeritableVersionIndex();

    // Withhold V2 locally and make any attempt to fetch it from a peer fail the test.
    const unexpected: VersionLoader = async (): Promise<never> => { throw new Error("unexpected lookup"); };
    await index.add(first, { local: unexpected });
    await index.add(single, { local: missing, remote: unexpected });
    expect(index.current.size).toBe(2);

    // Revisit the same post after the missing edge becomes locally available.
    const key: CubeKey = await middle.getKey();
    await index.add(single, { local: async (id: CubeKey): Promise<Cube | undefined> =>
      id.equals(key) ? middle : undefined, remote: unexpected });
    expect([...index.current.values()]).toEqual([single]);
  });

  /**
   * A history selector needs actual bodies. V3 names V2 and V1, but only V1 can be
   * retrieved. The selector should still receive V1 exactly once.
   *
   * Stopping at V2 would hide a usable version. Looking up the same body again to read its
   * links would duplicate storage work.
   */
  it("lists available historical bodies across gaps", async (): Promise<void> => {
    // Record misses as well as successful reads to check that each key is tried once.
    const original: CubeKey = await first.getKey();
    const requests: CubeKey[] = [];
    const load: VersionLoader = async (key: CubeKey): Promise<Cube | undefined> => {
      requests.push(key);
      return key.equals(original) ? first : undefined;
    };

    // Exhaust the stream to include the final lookup for any older links.
    const history: VersionSource[] = [];
    for await (const version of availableAncestors(last, { local: load })) history.push(version);
    expect(history).toEqual([first]);
    expect(requests).toEqual([await middle.getKey(), original]);
  });

  /**
   * Deliver V1, V3, V2, then V3 again. V3 names only V2, so the first two posts initially
   * appear independent. V2 must retire V1 without ever becoming current itself.
   *
   * Discarding V2 as stale would lose the only link between V3 and V1. Replaying V3 must
   * leave a single current entry.
   */
  it("incorporates late ancestry and preserves duplicate identity", async (): Promise<void> => {
    // Disable historical retrieval so only arrival of V2 can reveal the missing edge.
    const index: VeritableVersionIndex = new VeritableVersionIndex();
    const single: Cube = Cube.Create({ requiredDifficulty: 0, fields: [
      VerityField.RelatesTo(RelationshipType.REPLACES, await middle.getKey())] });
    await index.add(first, { local: missing });
    await index.add(single, { local: missing });
    expect(index.current.size).toBe(2);

    // The late post resolves the first key through the already known successor.
    expect(await index.add(middle, { local: missing })).toBe(false);
    expect(await index.add(single, { local: missing })).toBe(false);

    // Check the saved key and the visible collection independently. Either can be stale.
    expect(index.latest(await first.getKeyString())).toBe(await single.getKeyString());
    expect([...index.current.values()]).toEqual([single]);
  });

  /**
   * A malformed history says A replaces B and B replaces A. Starting at A must yield only B
   * and terminate.
   *
   * Including A among its own ancestors could cause a caller to retire the very object it is
   * indexing.
   */
  it("stops at a cycle", async (): Promise<void> => {
    // Describe the back edge directly so the publisher cannot remove it from the fixture.
    const a: CubeKey = await first.getKey();
    const b: CubeKey = await middle.getKey();
    const back: VersionInfo = { key: b, predecessors: [a] };
    expect(await ancestorKeyStrings({ key: a, predecessors: [b] },
      { local: async (): Promise<VersionInfo> => back })).toEqual(new Set([await middle.getKeyString()]));
  });
});

describe("Unordered replacement claims", () => {
  // Specify the remote links independently of our own publication algorithm.
  const a: CubeKey = Buffer.alloc(32, 1) as CubeKey;
  const b: CubeKey = Buffer.alloc(32, 2) as CubeKey;
  const c: CubeKey = Buffer.alloc(32, 3) as CubeKey;
  const d: CubeKey = Buffer.alloc(32, 4) as CubeKey;
  const history: VersionInfo[] = [
    { key: a, predecessors: [] },
    { key: b, predecessors: [a] },
    { key: c, predecessors: [b] },
  ];

  /** Resolve the single-link history by key, independent of object identity. */
  const load: VersionLoader = async (key: CubeKey): Promise<VersionInfo | undefined> =>
    history.find((version: VersionInfo): boolean => version.key.equals(key));

  /**
   * D names C twice and also names A. Only C reveals B. Reading the raw
   * fields must preserve both C links, while the public generator should
   * yield C and A once each before doing any work to discover B.
   */
  it("distinguishes direct references from lazy recursive ancestor keys", async (): Promise<void> => {
    const source: VersionInfo = { key: d, predecessors: [c, c, a] };
    const local: ReturnType<typeof vi.fn<VersionLoader>> = vi.fn(load);
    expect(directlyReferencedAncestorKeys(source)).toEqual([c, c, a]);

    // A caller can stop after either direct target without reading a body.
    const keys: AsyncGenerator<CubeKey> = ancestorKeys(source, { local });
    expect((await keys.next()).value).toEqual(c);
    expect((await keys.next()).value).toEqual(a);
    expect(local).not.toHaveBeenCalled();

    // Default traversal expands C lazily and skips A when rediscovered via B.
    expect((await keys.next()).value).toEqual(b);
    expect(local).toHaveBeenCalledExactlyOnceWith(c);
    expect((await keys.next()).done).toBe(true);
  });

  /**
   * Even with remote access permitted, direct-only traversal must finish
   * without loading C. Both public representations should omit indirect B.
   */
  it("limits both key APIs to advertised targets when following is disabled", async (): Promise<void> => {
    const source: VersionInfo = { key: d, predecessors: [c, c] };
    const unexpected: VersionLoader = async (): Promise<never> => { throw new Error("unexpected lookup"); };
    const access: VersionAccess = { local: unexpected, remote: unexpected };
    const options: VersionTraversalOptions = { followReplacements: false, fetchRemotePredecessors: true };

    // Exhaust both APIs to catch lookups scheduled after the first yield.
    const keys: CubeKey[] = [];
    for await (const key of ancestorKeys(source, access, options)) keys.push(key);
    expect(keys).toEqual([c]);
    expect(await ancestorKeyStrings(source, access, options)).toEqual(new Set([c.toString("hex")]));
  });

  /**
   * D names twelve predecessors. A reader asks for one result at a time.
   * With a limit of 2 the first next() starts two reads. Delivering the first
   * result leaves one read pending until the reader asks for another result and starts the third.
   * Limits 1 and 10 follow the same rule, while Infinity starts all twelve.
   *
   * Check both the number of reads started and the twelve keys returned.
   * Otherwise a scheduler could exceed the network budget while paused or
   * mistake the concurrency limit for a cap on the length of the history.
   */
  it.each([1, 2, 10, Infinity])("starts at most %s reads at once and refills only on demand", async (concurrency: number) => {
    // Each key has its own gate. Only the test can complete a read, so no
    // real network delays can affect how many requests are in flight.
    const targets: CubeKey[] = Array.from({ length: 12 }, (_, i: number): CubeKey => Buffer.alloc(32, i + 10) as CubeKey);
    const gates: DeferredPromise<void>[] = targets.map((): DeferredPromise<void> => new DeferredPromise());
    const requests: CubeKey[] = [];
    const read: VersionLoader<VersionInfo> = async (key: CubeKey): Promise<VersionInfo> => {
      const index: number = requests.push(key) - 1;
      await gates[index].promise;
      return { key, predecessors: [] };
    };

    // Each result is a leaf. Only the original twelve keys can be requested.
    const stream: AsyncGenerator<VersionInfo> = availableAncestors(
      { key: d, predecessors: targets }, { local: read }, { concurrency });
    try {
      for (let i: number = 0; i < targets.length; i++) {
        // After i completed reads the reader can start at most i + limit
        // requests in total, capped by the number of advertised keys.
        const result: Promise<IteratorResult<VersionInfo>> = stream.next();
        const started: number = Math.min(i + concurrency, targets.length);
        await vi.waitFor(() => expect(requests.length).toBe(started), { interval: 1 });
        // Release just the oldest pending request and pause after its yield.
        gates[i].resolve();
        expect((await result).value.key).toEqual(targets[i]);

        expect(requests).toEqual(targets.slice(0, started));
      }
      expect((await stream.next()).done).toBe(true);
    } finally {
      // An assertion may fail while next() is waiting. Unblock it before
      // asking the generator to close so cleanup cannot hang.
      for (const gate of gates) gate.resolve();
      await stream.return(undefined);
    }
  });

  /**
   * D names C, B and one more version. The reader starts C and B, receives
   * B first and closes the stream. B names A, but the reader no longer needs
   * A or the third direct version. Neither request should start. When C later
   * rejects, that failure must not escape as an unhandled rejection.
   */
  it("leaves queued and indirect targets unread when the reader stops after B", async (): Promise<void> => {
    // Hold C open so that B is guaranteed to arrive before the reader stops.
    const pending: DeferredPromise<VersionInfo> = new DeferredPromise();
    const requested: CubeKey[] = [];
    const remote: VersionLoader<VersionInfo> = async (key: CubeKey): Promise<VersionInfo> => {
      requested.push(key);
      return key.equals(c) ? pending.promise : history[1];
    };

    // The third direct target cannot start until a slot is refilled.
    const extra: CubeKey = Buffer.alloc(32, 9) as CubeKey;
    const stream: AsyncGenerator<VersionInfo> = availableAncestors(
      { key: d, predecessors: [c, b, extra] }, { local: remote, remote },
      { concurrency: 2, fetchRemotePredecessors: true });
    expect((await stream.next()).value).toBe(history[1]);
    // Stop before requesting a second result. Vitest reports any unhandled
    // rejection from the peer request that outlives this iterator.
    await stream.return(undefined);
    pending.reject(new Error("late peer failure"));
    expect(requested).toEqual([c, b]);
  });

  /**
   * D names C and B. C is incomplete, while both its metadata and the
   * complete B could lead to A. A direct-only reader must yield just B,
   * without inspecting C's metadata or fetching A through either path.
   * Looking past direct links would cause unnecessary reads.
   */
  it("skips missing C and yields B without following either link to A", async (): Promise<void> => {
    const requests: CubeKey[] = [];
    const inspections: CubeKey[] = [];
    const access: VersionAccess = {
      local: async (key: CubeKey): Promise<VersionSource | undefined> => {
        requests.push(key);
        return key.equals(c) ? undefined : load(key);
      },
      // Record metadata reads separately since the returned bodies alone
      // cannot reveal whether C's fragment was unnecessarily inspected.
      loadLocalMetadata: async (key: CubeKey): Promise<VersionInfo> => {
        inspections.push(key);
        return { key, predecessors: [a] };
      },
    };
    const stream: AsyncGenerator<VersionSource> = availableAncestors({ key: d, predecessors: [c, b] },
      access, { followReplacements: false, concurrency: 1 });
    expect((await stream.next()).value).toBe(history[1]);
    expect((await stream.next()).done).toBe(true);
    expect(requests).toEqual([c, b]);
    expect(inspections).toEqual([]);
  });

  /**
   * D names A and the caller permits network access, but its adapter only
   * provides local storage. A must still be returned from that store or a
   * reader enabling remote access would lose locally available history.
   */
  it("falls back to the local loader when no remote loader exists", async (): Promise<void> => {
    const stream: AsyncGenerator<VersionSource> = availableAncestors(
      { key: d, predecessors: [a] }, { local: load }, { fetchRemotePredecessors: true });
    expect((await stream.next()).value).toBe(history[0]);
    expect((await stream.next()).done).toBe(true);
  });

  /**
   * Invalid limits must fail before reading any peer or local data. Zero
   * could stall the scheduler and fractional values could exceed a caller's budget.
   */
  it.each([0, -1, 1.5, NaN, -Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects concurrency %s before starting a lookup", async (concurrency: number) => {
      const read: VersionLoader = async (): Promise<never> => { throw new Error("unexpected read"); };
      const stream: AsyncGenerator<VersionSource> = availableAncestors(
        { key: d, predecessors: [b] }, { local: read }, { concurrency });
      await expect(stream.next()).rejects.toThrow(RangeError);
    });

  /**
   * D advertises C, B, A. The reader pauses after C while A finishes before
   * B. Resuming must yield A first, even though B was requested earlier.
   * Racing already settled promises can silently revert to request order.
   */
  it("preserves completion order while the reader is paused", async (): Promise<void> => {
    const second: DeferredPromise<VersionInfo> = new DeferredPromise();
    const third: DeferredPromise<VersionInfo> = new DeferredPromise();
    const read: VersionLoader<VersionInfo> = (key: CubeKey): Promise<VersionInfo> => {
      if (key.equals(c)) return Promise.resolve(history[2]);
      return key.equals(b) ? second.promise : third.promise;
    };
    const stream: AsyncGenerator<VersionInfo> = availableAncestors(
      { key: d, predecessors: [c, b, a] }, { local: read }, { concurrency: 3 });
    expect((await stream.next()).value).toBe(history[2]);

    // Settle both requests before asking for another value. No wall clock
    // delay is needed because the loader returns the gated promises directly.
    third.resolve(history[0]);
    second.resolve(history[1]);
    await Promise.all([third.promise, second.promise]);
    expect((await stream.next()).value).toBe(history[0]);
    expect((await stream.next()).value).toBe(history[1]);
    expect((await stream.next()).done).toBe(true);
  });

  /**
   * D names C and B. Reading C fails synchronously in the local store or
   * asynchronously at a peer. B and its predecessor A must still be yielded
   * with one or two slots. A failed request must neither consume a slot
   * forever nor terminate the history before the reachable branch is read.
   */
  it.each([
    { concurrency: 1, remote: false }, { concurrency: 1, remote: true },
    { concurrency: 2, remote: false }, { concurrency: 2, remote: true },
  ])("skips failed C and follows B to A with concurrency=$concurrency and remote=$remote",
    async ({ concurrency, remote }): Promise<void> => {
      const read: VersionLoader = (key: CubeKey): Promise<VersionSource | undefined> => {
        if (!key.equals(c)) return load(key);
        if (remote) return Promise.reject(new Error("peer disconnected"));
        throw new Error("local read failed");
      };
      // Only the chosen loader can supply B and A.
      const access: VersionAccess = remote ? { local: missing, remote: read } : { local: read };
      const stream: AsyncGenerator<VersionSource> = availableAncestors(
        { key: d, predecessors: [c, b] }, access, { concurrency, fetchRemotePredecessors: remote });
      expect((await stream.next()).value).toBe(history[1]);
      expect((await stream.next()).value).toBe(history[0]);
      expect((await stream.next()).done).toBe(true);
    });

  /**
   * D names only C. The peer fails to supply C, but a local fragment may
   * still reveal B. A readable fragment must lead to B and A without ever
   * yielding C. If metadata also fails, the history must end normally.
   */
  it.each([true, false])("handles failed remote reads with readable metadata=%s",
    async (readable: boolean): Promise<void> => {
      const access: VersionAccess = {
        local: missing,
        remote: async (key: CubeKey): Promise<VersionSource | undefined> => {
          if (key.equals(c)) throw new Error("peer disconnected");
          return load(key);
        },
        loadLocalMetadata: async (): Promise<VersionInfo> => {
          if (!readable) throw new Error("local fragment unavailable");
          return history[2];
        },
      };
      // C is the sole path to B. Only its local metadata can establish that link.
      const stream: AsyncGenerator<VersionSource> = availableAncestors(
        { key: d, predecessors: [c] }, access, { fetchRemotePredecessors: true });
      if (readable) {
        expect((await stream.next()).value).toBe(history[1]);
        expect((await stream.next()).value).toBe(history[0]);
      }
      expect((await stream.next()).done).toBe(true);
    });

  /**
   * D advertises C before B. The peer holding C stalls, while B and its
   * predecessor A are ready. Both must reach the reader before C is released.
   * Waiting for the first peer or the entire first level would freeze history.
   */
  it("streams a fast branch and its ancestors past a pending sibling", async (): Promise<void> => {
    const source: VersionInfo = { key: d, predecessors: [c, b] };
    const delayed: DeferredPromise<VersionInfo> = new DeferredPromise();
    const requests: CubeKey[] = [];
    const remote: VersionLoader = async (key: CubeKey): Promise<VersionSource | undefined> => {
      requests.push(key);
      return key.equals(c) ? delayed.promise : load(key);
    };

    // Keep C blocked across both reads. Recording requests also detects a
    // second lookup of B when C eventually reveals its own predecessor.
    const stream: AsyncGenerator<VersionSource> = availableAncestors(source, { local: missing, remote },
      { concurrency: 2, fetchRemotePredecessors: true });
    try {
      expect((await stream.next()).value).toBe(history[1]);
      expect((await stream.next()).value).toBe(history[0]);
      expect(requests).toEqual([c, b, a]);
    } finally {
      delayed.resolve(history[2]);
    }
    expect((await stream.next()).value).toBe(history[2]);
    expect((await stream.next()).done).toBe(true);
    expect(requests).toEqual([c, b, a]);
  });

  /**
   * Two distinct key buffers name B and B links back to D. Neither the cycle
   * nor the duplicate should start another lookup. With direct-only reads A
   * stays untouched, and concurrent local reads must never contact peers.
   */
  it.each([true, false])("deduplicates concurrent local reads with followReplacements=%s", async (follow: boolean) => {
    const source: VersionInfo = { key: d, predecessors: [b, Buffer.from(b) as CubeKey] };
    const requests: CubeKey[] = [];
    const remoteRequests: CubeKey[] = [];
    const access: VersionAccess = {
      local: async (key: CubeKey): Promise<VersionSource | undefined> => {
        requests.push(key);
        if (key.equals(b)) return { key: b, predecessors: [d, a] };
        return load(key);
      },
      // A thrown error is treated as a miss, so record peer calls directly.
      remote: async (key: CubeKey): Promise<undefined> => {
        remoteRequests.push(key);
        return undefined;
      },
    };

    // Compare both outputs and calls. Filtering duplicates only after the
    // request completes would hide unnecessary reads from an output-only test.
    const keys: CubeKey[] = [];
    for await (const body of availableAncestors(source, access, { concurrency: 2, followReplacements: follow })) {
      if ("predecessors" in body) keys.push(body.key);
    }
    expect(keys).toEqual(follow ? [b, a] : [b]);
    expect(requests).toEqual(keys);
    expect(remoteRequests).toEqual([]);
  });

  /**
   * A reader takes just the first option from D's history. By default C must
   * appear first and B must remain unread, even with remote access enabled.
   * Speculative requests here would change the cost of existing lazy readers.
   */
  it("keeps sequential discovery lazy by default", async (): Promise<void> => {
    const requests: CubeKey[] = [];
    const remote: VersionLoader = async (key: CubeKey): Promise<VersionSource | undefined> => {
      requests.push(key);
      return load(key);
    };
    // Stop at the first result to distinguish lazy reads from ordered buffering.
    for await (const body of availableAncestors({ key: d, predecessors: [c, b] },
      { local: missing, remote }, { fetchRemotePredecessors: true })) {
      expect(body).toBe(history[2]);
      break;
    }
    expect(requests).toEqual([c]);
  });

  /**
   * B replaces A and C replaces B. D can list B before C, name C and A while omitting B, or
   * repeat A before naming C. Every case must identify exactly A, B and C as obsolete.
   *
   * Following only the last target misses paths. Returning at the first duplicate can hide a
   * distinct field later in the same record.
   */
  it.each([
    { targets: [b, c], scenario: "reversed fields" },
    { targets: [c, a], scenario: "a skipped generation" },
    { targets: [a, a, c], scenario: "a duplicate before a distinct field" },
  ])("finds all ancestors with $scenario", async ({ targets }) => {
    // Vary only D's fields and compare sets because the traversal order is irrelevant
    // here.
    const source: VersionInfo = { key: d, predecessors: targets };
    expect(await ancestorKeyStrings(source, { local: load })).toEqual(
      new Set([a, b, c].map((key: CubeKey): string => key.toString("hex"))));
  });

  /**
   * D names B and C. C is unavailable, but B links to A. D must match both A and C. A
   * missing body blocks discovery only along that path and cannot invalidate a direct claim.
   */
  it("explores other paths across a gap", async () => {
    // Make only the final advertised target unavailable.
    const source: VersionInfo = { key: d, predecessors: [b, c] };
    const partial: VersionLoader = async (key: CubeKey): Promise<VersionSource | undefined> =>
      key.equals(c) ? undefined : load(key);

    // Exercise an indirect match through B and a direct match that needs no body.
    expect(await isSameOrSuccessor(source, a, { local: partial })).toBe(true);
    expect(await isSameOrSuccessor(source, c, { local: partial })).toBe(true);
  });

  /**
   * D names B and C. C links back to D and also names B. B leads to A. The reader should
   * receive B, C and A once each and never return D.
   *
   * A set of results alone could hide repeated reads. Bound the work as well as the output
   * so cyclic and overlapping paths cannot amplify storage traffic.
   */
  it("skips cyclic and overlapping edges without losing siblings", async () => {
    // Count every read, including repeat visits that might be hidden by output
    // deduplication.
    const requests: CubeKey[] = [];
    const source: VersionInfo = { key: d, predecessors: [b, c] };
    const read: VersionLoader = async (key: CubeKey): Promise<VersionSource | undefined> => {
      requests.push(key);
      return key.equals(c) ? { key: c, predecessors: [d, b] } : load(key);
    };

    // Exhaust the history so even redundant lookups after the last result count.
    const bodies: CubeKey[] = [];
    for await (const body of availableAncestors(source, { local: read })) {
      if ("key" in body) bodies.push(body.key);
    }
    expect(bodies).toEqual([b, c, a]);
    expect(requests).toHaveLength(3);
    expect(new Set(requests)).toEqual(new Set([a, b, c]));
  });

  /**
   * Two publishers supply equivalent claims in opposite field orders. Starting from three
   * current posts, recording D must leave only D and resolve the saved A key to D in both
   * cases.
   *
   * Field order is a publishing convention. Letting it determine which posts survive would
   * give different readers inconsistent current views.
   */
  it("retires the same posts for either field order", async () => {
    // Start with a fresh index for each permutation so the first run cannot teach the
    // second its history.
    for (const targets of [[b, c], [c, b]]) {
      const index: VeritableVersionIndex<VersionInfo> = new VeritableVersionIndex();
      for (const version of history) index.record(version.key.toString("hex"), version, []);

      // Apply only the ancestry discovered from D, then check visibility and key
      // resolution.
      const source: VersionInfo = { key: d, predecessors: targets };
      index.record(d.toString("hex"), source, await ancestorKeyStrings(source, { local: load }));
      expect([...index.current.values()]).toEqual([source]);
      expect(index.latest(a.toString("hex"))).toBe(d.toString("hex"));
    }
  });

  /**
   * An editor revises D, which advertises [A, B, C] oldest first. With three slots the
   * outgoing fields should be [D, A, B]. Only D is known to be the object being edited.
   *
   * Reconstructing chronology would reorder inherited fields and could trigger a search
   * through an arbitrarily long history.
   */
  it("puts the edited version first and preserves advertised order", async () => {
    // Use a shorter budget than the inherited list so reordering changes which keys
    // survive.
    const source: VersionInfo = { key: d, predecessors: [a, b, c] };
    const links: Relationship[] = await replacementRelationships(source, { local: load }, { maxReplacements: 3 });
    expect(links.map((link: Relationship): CubeKey => link.remoteKey)).toEqual([d, a, b]);
  });

  /**
   * A relay copies D's claims [C, A, B, A] while all historical bodies are missing. Keep C,
   * A and B in discovery order and omit D.
   *
   * Adding D would turn a relay into a new replacement claim. Dropping unavailable targets
   * would lose evidence that later readers could use.
   */
  it("preserves unresolved targets without replacing the relayed object", async () => {
    // Disable retrieval and repeat A to distinguish copying known claims from discovering
    // new ones.
    const source: VersionInfo = { key: d, predecessors: [c, a, b, a] };
    const missing: VersionLoader = async (): Promise<undefined> => undefined;
    const links: Relationship[] = await inheritedReplacementRelationships(source, { local: missing });
    expect(links.map((link: Relationship): CubeKey => link.remoteKey)).toEqual([c, a, b]);
  });

  /**
   * D names A and C. A and B refer back to each other, while C is independent. Re-encoding
   * must retain A, B and C exactly once.
   *
   * Rejecting the entire history because one path cycles would discard a valid claim about
   * C.
   */
  it("retains cyclic ancestors alongside independent claims", async () => {
    // Make B reachable only through A and send B back to A.
    const source: VersionInfo = { key: d, predecessors: [a, c] };
    const cyclic: VersionLoader = async (key: CubeKey): Promise<VersionInfo> =>
      ({ key, predecessors: key.equals(a) ? [b] : key.equals(b) ? [a] : [] });

    // Check the count separately because conversion to a set would hide duplicate fields.
    const links: Relationship[] = await inheritedReplacementRelationships(source, { local: cyclic });
    expect(links).toHaveLength(3);
    expect(new Set(links.map((link: Relationship): CubeKey => link.remoteKey))).toEqual(new Set([a, b, c]));
  });

  /**
   * D names eleven distinct predecessors. When the publisher requests ten fields, D consumes
   * the first slot and only nine inherited keys fit.
   *
   * Counting only inherited keys would emit eleven fields. Reading older bodies after
   * filling the available slots would waste work even on a fully local chain.
   */
  it("honours a ten-field limit without reading older bodies", async () => {
    // Supply more direct targets than the requested limit and fail on any attempt to read
    // one.
    const keys: CubeKey[] = Array.from({ length: 11 },
      (_: unknown, i: number): CubeKey => Buffer.alloc(32, i + 10) as CubeKey);
    const source: VersionInfo = { key: d, predecessors: keys };
    const unexpected: VersionLoader = async (): Promise<never> => { throw new Error("unexpected lookup"); };
    const links: Relationship[] = await replacementRelationships(source, { local: unexpected }, { maxReplacements: 10 });
    expect(links.map((link: Relationship): CubeKey => link.remoteKey)).toEqual([d, ...keys.slice(0, 9)]);
  });

  /**
   * D names C, but only the remote loader can supply C's link to B and the path back to A.
   * By default the reader can prove C obsolete and cannot prove A obsolete. Publishing from
   * D should keep D and C.
   *
   * Remote permission must be explicit. When the same chain is stored locally, the reader
   * should discover all three bodies without that permission.
   */
  it("uses local history by default and allows explicit remote resolution", async () => {
    // Allow local misses but make a remote fallback observable even if it would return no
    // data.
    const source: VersionInfo = { key: d, predecessors: [c] };
    const missing: VersionLoader = async (): Promise<undefined> => undefined;
    const unexpected: VersionLoader = async (): Promise<never> => { throw new Error("unexpected lookup"); };
    const access: VersionAccess = { local: missing, remote: unexpected };
    expect(await ancestorKeyStrings(source, access)).toEqual(new Set([c.toString("hex")]));
    expect(await isSameOrSuccessor(source, a, access)).toBe(false);
    expect(await replacementRelationships(source, access)).toHaveLength(2);

    // Explicit remote permission recovers the missing chain.
    expect(await isSameOrSuccessor(source, a, { local: missing, remote: load },
      { fetchRemotePredecessors: true })).toBe(true);

    // Move the same evidence into local storage and enumerate bodies using the default
    // policy.
    const bodies: VersionSource[] = [];
    for await (const body of availableAncestors(source, { local: load })) bodies.push(body);
    expect(bodies).toEqual([...history].reverse());
  });

  /**
   * D points to C, whose full Veritum is unavailable, but C's first Cube is local and
   * already declares B. Traversal should report only caller-facing VersionInfo values
   * while using a claims-only VersionInfo projection to continue to B and A.
   *
   * Without a separate metadata inspection path, an editor would silently truncate history
   * whenever an intermediate version had missing continuation Cubes. The caller must
   * receive its richer NamedVersion values from `local`; the smaller metadata projection
   * is only a traversal input and must never be yielded as a historical body.
   */
  it.each([1, 2])("follows incomplete Verita without yielding fragments with concurrency=%s", async (concurrency: number) => {
    // Represent local storage where C's complete Veritum cannot be reconstructed, but its
    // leading Cube still provides the REPLACES relationship needed to continue the search.
    const source: VersionInfo = { key: d, predecessors: [c] };
    // Keep application-only titles on the locally loadable versions. The inspection
    // callback below deliberately cannot provide them, proving it serves a different
    // purpose and type from the values returned by availableAncestors().
    const storedVersions: NamedVersion[] = [
      { key: b, predecessors: [a], title: "Version B" },
      { key: a, predecessors: [], title: "Version A" },
    ];
    const access: VersionAccess<NamedVersion> = {
      local: async (key: CubeKey): Promise<NamedVersion | undefined> => {
        if (key.equals(c)) return undefined;
        return storedVersions.find((version: NamedVersion): boolean => version.key.equals(key));
      },
      loadLocalMetadata: async (key: CubeKey): Promise<VersionInfo | undefined> => key.equals(c)
        ? { key: c, predecessors: [b] }
        : undefined,
    };

    // C's minimal metadata reveals B, but only the caller-facing NamedVersion records
    // for B and A are yielded, retaining fields the editor needs to display history.
    const bodies: NamedVersion[] = [];
    for await (const body of availableAncestors(source, access, { concurrency })) bodies.push(body);
    expect(bodies).toEqual([
      { key: b, predecessors: [a], title: "Version B" },
      { key: a, predecessors: [], title: "Version A" },
    ]);
  });

  /**
   * Each version names one predecessor in D → C → B → A. With room for three fields, publish
   * D, C and B. Only C needs to be loaded because D is supplied and C reveals B.
   *
   * Reading B just to discover A would continue past the publication limit. On a long chain
   * that mistake can make every edit scan the entire history.
   */
  it("bounds recursive publication by the requested number of fields", async () => {
    // Log each lookup so a correct three-field result cannot conceal a full traversal.
    const requests: CubeKey[] = [];
    const read: VersionLoader = async (key: CubeKey): Promise<VersionSource | undefined> => {
      requests.push(key);
      return load(key);
    };

    // Supply D itself. After reading C, the publisher can fill the last slot with B's key.
    const links: Relationship[] = await replacementRelationships({ key: d, predecessors: [c] },
      { local: read }, { maxReplacements: 3 });
    expect(links.map((link: Relationship): CubeKey => link.remoteKey)).toEqual([d, c, b]);
    expect(requests).toEqual([c]);
  });
});
