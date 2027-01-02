import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Cockpit } from "../../src/cci/cockpit";
import { Cube, cciFamily } from "../../src/cci/cube/cube";
import { FieldType } from "../../src/cci/cube/cube.definitions";
import { RelationshipType } from "../../src/cci/cube/relationship";
import { VerityField } from "../../src/cci/cube/verityField";
import { Identity } from "../../src/cci/identity/identity";
import { IdentityStore } from "../../src/cci/identity/identityStore";
import { Veritum } from "../../src/cci/veritum/veritum";
import { VeritumRetriever } from "../../src/cci/veritum/veritumRetriever";
import { VerityNode } from "../../src/cci/verityNode";
import { CubeKey, CubeType, NotificationKey } from "../../src/core/cube/coreCube.definitions";
import { CubeInfo } from "../../src/core/cube/cubeInfo";
import { CubeRetrievalInterface } from "../../src/core/cube/cubeRetrieval.definitions";
import { RequestScheduler } from "../../src/core/networking/cubeRetrieval/requestScheduler";
import { testCciOptions, tooLong } from "../cci/testcci.definitions";

describe('retrieval lifetime', () => {
  let node: VerityNode;
  let cockpit: Cockpit;
  let scheduler: RequestScheduler;
  const missing: CubeKey = Buffer.alloc(32, 7) as CubeKey;

  beforeEach(async () => {
    // Keep network scheduling enabled even when delivery is performed through
    // local storage, so leaked requests can be detected after each scenario.
    node = await VerityNode.Create({
      ...testCciOptions, autoConnect: false, lightNode: true, requestTimeout: 20,
    });
    cockpit = new Cockpit(node);
    scheduler = node.networkManager.scheduler;
  });

  afterEach(async () => { if (!node.cubeStore.shuttingDown) await node.shutdown(); });

  /**
   * A listener learns a post key while the post is missing. Once its Cube
   * arrives after the ordinary timeout, it must receive the post exactly once.
   * Removing another missing post must prevent a later notification.
   */
  it('emits a late post and cancels notification for a removed post', async () => {
    // Create two absent posts so the listener distinguishes an eventual
    // delivery from a post whose interest is cancelled before arrival.
    const identity: Identity = await Identity.Create(cockpit, 'events', 'test',
      { ...testCciOptions, subscribeRemoteChanges: false });
    const post: Cube = Cube.Create({ ...testCciOptions, family: cciFamily,
      fields: [VerityField.Payload('late post')] });
    const removed: Cube = Cube.Create({ ...testCciOptions, family: cciFamily,
      fields: [VerityField.Payload('removed post')] });
    const key: CubeKey = await post.getKey();
    const removedKey: CubeKey = await removed.getKey();
    const received: unknown[] = [];
    identity.on('postAdded', (info): void => { received.push(info); });

    // Both lookups remain pending beyond an ordinary retrieval deadline.
    identity.addPost(key);
    identity.addPost(removedKey);
    await expect(cockpit.getCubeInfo(key)).resolves.toBeUndefined();
    expect(received).toHaveLength(0);
    identity.removePost(removedKey);
    // Deliver the removed Cube first: a broad store listener would otherwise
    // emit it even though the Identity no longer advertises that post.
    await node.cubeStore.addCube(removed);
    await node.cubeStore.addCube(post);
    await vi.waitFor((): void => { expect(received).toHaveLength(1); });
    await identity.shutdown();
  });

  /**
   * A post's first Cube arrives before its continuation. Listeners must not
   * receive an incomplete Veritum; the event arrives once the missing chunk does.
   */
  it('emits a post only after its missing continuation arrives', async () => {
    // Compile a real multi-Cube Veritum to make the event's full-record
    // guarantee observable through its reconstructed payload.
    const identity: Identity = await Identity.Create(cockpit, 'chunks', 'test',
      { ...testCciOptions, subscribeRemoteChanges: false });
    const record: Veritum = new Veritum({ ...testCciOptions, family: cciFamily,
      fields: [VerityField.Payload(tooLong)] });
    await record.compile();
    const [root, tail]: Cube[] = Array.from(record.chunks);
    const rootKey: CubeKey = await root.getKey();
    const tailKey: CubeKey = await tail.getKey();
    const received: Veritum[] = [];
    identity.on('postAdded', (info): void => { received.push(info.main); });
    identity.addPost(rootKey);

    // Let the first Cube arrive, then observe the pending continuation.
    await node.cubeStore.addCube(root);
    await vi.waitFor((): void => { expect(scheduler.cubeAlreadyRequested(tailKey)).toBe(true); });
    expect(received).toHaveLength(0);
    await node.cubeStore.addCube(tail);
    await vi.waitFor((): void => { expect(received).toHaveLength(1); });
    expect(received[0].getFirstField(FieldType.PAYLOAD).valueString).toBe(tooLong);
    await identity.shutdown();
  });

  /**
   * The reader first lacks the root, then its continuation. Wait out a normal
   * read at both stages. A chain-wide timeout would discard the root or expose
   * a truncated record instead of eventually returning the original payload.
   */
  it('keeps the root and continuation alive across ordinary deadlines', async () => {
    // Start the persistent read before either chunk exists. Its short timeout
    // option must be superseded by the caller's explicit lifetime.
    const record: Veritum = new Veritum({ ...testCciOptions, family: cciFamily,
      fields: [VerityField.Payload(tooLong)] });
    await record.compile();
    const [root, tail]: Cube[] = Array.from(record.chunks);
    const key: CubeKey = await root.getKey();
    const tailKey: CubeKey = await tail.getKey();
    const stop: AbortController = new AbortController();
    const result: Promise<Veritum> = cockpit.getVeritum(key, { retryUntil: stop.signal, timeout: 5 });

    // A concurrent ordinary request remains finite while the Cockpit waits.
    await expect(cockpit.getCubeInfo(key)).resolves.toBeUndefined();
    expect(scheduler.cubeAlreadyRequested(key)).toBe(true);
    await node.cubeStore.addCube(root);
    // A finite read of the tail should expire independently while the
    // persistent chain continues waiting for it.
    await expect(cockpit.getCube(tailKey)).resolves.toBeUndefined();
    expect(scheduler.cubeAlreadyRequested(key)).toBe(false);
    expect(scheduler.cubeAlreadyRequested(tailKey)).toBe(true);

    await node.cubeStore.addCube(tail);
    expect((await result).getFirstField(FieldType.PAYLOAD).valueString).toBe(tooLong);
    expect(scheduler.cubeAlreadyRequested(tailKey)).toBe(false);
    // A subsequent persistent read still takes the local fast path.
    expect((await cockpit.getCubeInfo(key, { retryUntil: stop.signal })).key).toEqual(key);
    expect(scheduler.cubeAlreadyRequested(key)).toBe(false);
  });

  /**
   * Two missing siblings are already requested when the module or retriever
   * closes. Neither may continue retrying or turn the available prefix into
   * a successful Veritum. An unrelated reader on the same node remains active.
   */
  it.each(['caller', 'retriever'])('releases all siblings on %s shutdown', async (who: string) => {
    // Two missing links create speculative sibling requests; an independent
    // reader for one link shows whether shutdown cancels only this chain.
    const other: CubeKey = Buffer.alloc(32, 8) as CubeKey;
    const root: Cube = Cube.Create({ ...testCciOptions, family: cciFamily, fields: [
      VerityField.Payload('prefix'),
      VerityField.RelatesTo(RelationshipType.CONTINUED_IN, missing),
      VerityField.RelatesTo(RelationshipType.CONTINUED_IN, other),
    ] });
    await node.cubeStore.addCube(root);
    const owner: AbortController = new AbortController();
    const independent: AbortController = new AbortController();
    const result: Promise<Veritum> = cockpit.getVeritum(await root.getKey(), { retryUntil: owner.signal });
    const another: Promise<CubeInfo> = node.cubeRetriever.getCubeInfo(other, { retryUntil: independent.signal });
    await vi.waitFor((): void => {
      expect(scheduler.cubeAlreadyRequested(missing)).toBe(true);
      expect(scheduler.cubeAlreadyRequested(other)).toBe(true);
    });
    if (who === 'caller') owner.abort();
    else await node.veritumRetriever.shutdown();
    // The sibling requested by the unrelated reader must survive cleanup.
    await expect(result).resolves.toBeUndefined();
    expect(scheduler.cubeAlreadyRequested(missing)).toBe(false);
    expect(scheduler.cubeAlreadyRequested(other)).toBe(true);
    independent.abort();
    await expect(another).resolves.toBeUndefined();
    expect(scheduler.cubeAlreadyRequested(other)).toBe(false);
  });

  /**
   * Store-backed applications have no scheduler. A concurrent addition must
   * wake an interested caller, while a cancelled caller and a local-only
   * lookup on store shutdown receive nothing and start no network traffic.
   */
  it('waits locally without polling or losing concurrent additions', async () => {
    // Use the store interface directly so a successful wait cannot be
    // explained by network retries.
    const store: CubeRetrievalInterface = node.cubeStore;
    const cube: Cube = Cube.Create({ ...testCciOptions, family: cciFamily,
      fields: [VerityField.Payload('available later')] });
    const key: CubeKey = await cube.getKey();
    const cancelled: AbortController = new AbortController();
    const active: AbortController = new AbortController();
    const first: Promise<CubeInfo> = store.getCubeInfo(key, { retryUntil: cancelled.signal });
    const second: Promise<Cube> = store.getCube<Cube>(key, { retryUntil: active.signal });
    cancelled.abort();
    // The surviving caller must see the add after the other waiter leaves.
    await node.cubeStore.addCube(cube);
    await expect(first).resolves.toBeUndefined();
    expect(await (await second).getKey()).toEqual(key);
    expect(scheduler.cubeAlreadyRequested(key)).toBe(false);
    const waiting: Promise<Veritum> = cockpit.getVeritum(missing, { localOnly: true, retryUntil: active.signal });
    // Local-only interest has no scheduler entry and ends with store shutdown.
    expect(scheduler.cubeAlreadyRequested(missing)).toBe(false);
    await node.shutdown();
    await expect(waiting).resolves.toBeUndefined();
  });

  /**
   * An Identity advertises one missing post. Shutdown after the initial parse
   * must release its background retrieval. A later arrival must not resurrect
   * the closed Identity and start following additional references.
   */
  it('stops recursive discovery when the Identity closes', async () => {
    // The author root advertises a post which itself would advertise an older
    // key; the reader must not follow that second link after it closes.
    const post: Cube = Cube.Create({ ...testCciOptions, family: cciFamily, fields: [
      VerityField.RelatesTo(RelationshipType.MYPOST, missing),
    ] });
    const key: CubeKey = await post.getKey();
    const author: Identity = await Identity.Create(node.veritumRetriever, 'author', 'test',
      { ...testCciOptions, subscribeRemoteChanges: false });
    author.addPost(key);
    await author.store();
    await author.shutdown();
    const reader: Identity = new Identity(cockpit, author.muc,
      { ...testCciOptions, subscribeRemoteChanges: false });
    expect(reader.hasPost(key)).toBe(true);
    await vi.waitFor((): void => { expect(scheduler.cubeAlreadyRequested(key)).toBe(true); });
    let fullParseFinished: boolean = false;
    void reader.fullyParsed.then((): void => { fullParseFinished = true; });
    await Promise.resolve();
    expect(fullParseFinished).toBe(false);
    await reader.shutdown();
    // Delivering the former post after shutdown must not restart discovery.
    await Promise.resolve();
    expect(fullParseFinished).toBe(false);
    expect(scheduler.cubeAlreadyRequested(key)).toBe(false);
    await node.cubeStore.addCube(post);
    expect(reader.hasPost(missing)).toBe(false);
    expect(scheduler.cubeAlreadyRequested(missing)).toBe(false);
  });

  /**
   * An Identity root points to a missing subscription-index Cube. The initial
   * pass must finish without waiting forever, while fullyParsed remains pending
   * until the index arrives and its recommendations have been read.
   *
   * If full parsing forgets this extension reference after one miss, callers
   * can mistake an incomplete recommendation list for a fully restored Identity.
   */
  it('keeps fullyParsed pending until a missing subscription index arrives', async () => {
    // Insert an index reference into the root while leaving its target absent,
    // separating immediate root readiness from full graph completion.
    const followed: Identity = await Identity.Create(node.veritumRetriever, 'followed', 'test',
      { ...testCciOptions, subscribeRemoteChanges: false });
    const index: Cube = Cube.Create({ ...testCciOptions, family: cciFamily,
      fields: [VerityField.RelatesTo(RelationshipType.SUBSCRIPTION_RECOMMENDATION, followed.key)] });
    const indexKey: CubeKey = await index.getKey();
    const author: Identity = await Identity.Create(node.veritumRetriever, 'author', 'test',
      { ...testCciOptions, subscribeRemoteChanges: false });
    const root: Cube = await author.store();
    root.insertFieldBeforeBackPositionals(VerityField.RelatesTo(
      RelationshipType.SUBSCRIPTION_RECOMMENDATION_INDEX, indexKey));
    expect(root.getRelationships(RelationshipType.SUBSCRIPTION_RECOMMENDATION_INDEX)).toHaveLength(1);

    const reader: Identity = new Identity(cockpit, root,
      { ...testCciOptions, subscribeRemoteChanges: false });
    expect(reader.getPublicSubscriptionCount()).toBe(0);
    let fullParseFinished: boolean = false;
    void reader.fullyParsed.then((): void => { fullParseFinished = true; });
    await Promise.resolve();
    expect(fullParseFinished).toBe(false);

    await node.cubeStore.addCube(index);
    // Completion should now expose the index's recommendation exactly once.
    await reader.fullyParsed;

    expect(reader.getPublicSubscriptionCount()).toBe(1);
    expect(reader.hasPublicSubscription(followed.keyString)).toBe(true);
    expect(fullParseFinished).toBe(true);
    await Promise.all([reader.shutdown(), followed.shutdown(), author.shutdown()]);
  });

  /**
   * A reader backed directly by a local store asks for a missing root and
   * then an incomplete chain. Both snapshots must finish promptly without
   * silently waiting for the default network request timeout.
   */
  it('returns local misses promptly without a retry lifetime', async () => {
    // Test both a wholly missing root and an available root with a missing
    // continuation; neither snapshot may wait for a network timeout.
    const retriever: VeritumRetriever = new VeritumRetriever(node.cubeStore);
    const root: Cube = Cube.Create({ ...testCciOptions, family: cciFamily, fields: [
      VerityField.Payload('prefix'), VerityField.RelatesTo(RelationshipType.CONTINUED_IN, missing),
    ] });
    await node.cubeStore.addCube(root);
    const check = async (key: CubeKey): Promise<void> => {
      const result: Promise<Veritum> = retriever.getVeritum(key);
      await expect(Promise.race([result.then(() => 'finished'), new Promise<string>(resolve => setTimeout(() => resolve('delayed'), 500))])).resolves.toBe('finished');
      await expect(result).resolves.toBeUndefined();
    };
    await check(missing);
    await check(await root.getKey());
    await retriever.shutdown();
  });

  /**
   * The first ten notifications have missing continuations, followed by a
   * complete notification. A persistent reader must see the complete record
   * while keeping interest in the incomplete ones until its lifetime ends.
   */
  it('continues past missing notification continuations', async () => {
    // Put more incomplete roots in the local store than the finite-mode
    // concurrency limit, followed by one complete root.
    const retriever: VeritumRetriever = new VeritumRetriever(node.cubeStore);
    const recipient: NotificationKey = Buffer.alloc(32, 91) as NotificationKey;
    const now: number = Math.floor(Date.now() / 1000) - 100;
    for (let i: number = 0; i < 10; i++) {
      const absent: CubeKey = Buffer.alloc(32, i + 1) as CubeKey;
      const root: Cube = Cube.Create({ ...testCciOptions, family: cciFamily, cubeType: CubeType.FROZEN_NOTIFY, fields: [
        VerityField.Notify(recipient), VerityField.Date(now + i), VerityField.Payload(`incomplete ${i}`),
        VerityField.RelatesTo(RelationshipType.CONTINUED_IN, absent),
      ] });
      await node.cubeStore.addCube(root);
    }
    const complete: Cube = Cube.Create({ ...testCciOptions, family: cciFamily, cubeType: CubeType.FROZEN_NOTIFY, fields: [
      VerityField.Notify(recipient), VerityField.Date(now + 20), VerityField.Payload('complete'),
    ] });
    await node.cubeStore.addCube(complete);
    const lifetime: AbortController = new AbortController();
    const notifications = retriever.getNotifications(recipient, { retryUntil: lifetime.signal });
    try {
      // The complete record must pass the pending earlier roots rather than
      // being blocked behind their missing continuations.
      const first = await Promise.race([notifications.next(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('notification stalled')), 1500))]);
      expect(first.value.getFirstField(FieldType.PAYLOAD).valueString).toBe('complete');
    } finally {
      lifetime.abort();
      await notifications.return(undefined);
      await retriever.shutdown();
    }
  });

  /**
   * Removing an unavailable post after initial parsing should cancel the
   * Identity's background interest while leaving the Identity open.
   */
  it('cancels discovery for a removed post', async () => {
    // Restore a second Identity from a root advertising the missing post;
    // removing it should release only that reader's background request.
    const author: Identity = await Identity.Create(node.veritumRetriever, 'removal', 'test',
      { ...testCciOptions, subscribeRemoteChanges: false });
    author.addPost(missing);
    await author.store();
    await author.shutdown();
    const reader: Identity = new Identity(cockpit, author.muc,
      { ...testCciOptions, subscribeRemoteChanges: false });
    await vi.waitFor((): void => { expect(scheduler.cubeAlreadyRequested(missing)).toBe(true); });
    let fullParseFinished: boolean = false;
    void reader.fullyParsed.then((): void => { fullParseFinished = true; });
    await Promise.resolve();
    expect(fullParseFinished).toBe(false);
    reader.removePost(missing);
    // Full parsing may finish after removal without closing the Identity.
    await vi.waitFor((): void => { expect(scheduler.cubeAlreadyRequested(missing)).toBe(false); });
    await reader.fullyParsed;
    expect(fullParseFinished).toBe(true);
    expect(reader.shuttingDown).toBe(false);
    await reader.shutdown();
  });

  /**
   * A missing Identity root is queued in the network scheduler. Aborting its
   * only caller must release that scheduled request through IdentityStore,
   * rather than only settling the caller-facing promise.
   */
  it('removes a scheduled root request when retrieveIdentity is cancelled', async (): Promise<void> => {
    // No peer is connected, so the scheduler keeps the missing root queued.
    // This lets the test observe cancellation before any response can arrive.
    const identityStore: IdentityStore = new IdentityStore(node.veritumRetriever);
    const owner: AbortController = new AbortController();
    const retrieval: Promise<Identity> = identityStore.retrieveIdentity(missing, {
      retryUntil: owner.signal,
    });

    try {
      await vi.waitFor((): void => {
        expect(scheduler.cubeAlreadyRequested(missing)).toBe(true);
      });

      owner.abort();
      await expect(retrieval).resolves.toBeUndefined();
      await vi.waitFor((): void => {
        expect(scheduler.cubeAlreadyRequested(missing)).toBe(false);
      });
    } finally {
      owner.abort();
      await identityStore.shutdown();
    }
  });

});
