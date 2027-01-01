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
    node = await VerityNode.Create({
      ...testCciOptions, autoConnect: false, lightNode: true, requestTimeout: 20,
    });
    cockpit = new Cockpit(node);
    scheduler = node.networkManager.scheduler;
  });

  afterEach(async () => { if (!node.cubeStore.shuttingDown) await node.shutdown(); });

  /**
   * An application passes its owner object directly to each retrieval layer.
   * Once the owner is collected, every waiting read must end; retaining the
   * original options across an await would keep all those reads alive.
   */
  it.runIf(global.gc).each(['local', 'network', 'veritum', 'identity', 'continuation'])('releases a direct owner for %s retrieval', async (path: string) => {
    const identityStore: IdentityStore = new IdentityStore(node.cubeRetriever);
    // Let the owner's creating stack return before asking the runtime to collect it.
    const start = (): { signal: AbortSignal; reads: Promise<unknown>[] } => {
      const owner: object = {};
      const signal: AbortSignal = node.cubeStore.retrievalLifetimes.signalFor(owner);
      const read: Promise<unknown> = path === 'identity'
        ? identityStore.retrieveIdentity(missing, { retryUntil: owner })
        : path === 'continuation'
          ? node.veritumRetriever.getContinuationChunks(missing, { retryUntil: owner }).next().then((result): unknown => result.value === false ? undefined : result.value)
        : path === 'local'
        ? node.cubeStore.getCube(missing, { retryUntil: owner })
        : path === 'network' ? node.cubeRetriever.getCube(missing, { retryUntil: owner })
          : cockpit.getVeritum(missing, { retryUntil: owner });
      return { signal, reads: [read] };
    };
    const { signal, reads } = start();

    // Wait for actual collection rather than assuming when the runtime collects.
    await vi.waitFor((): void => {
      global.gc();
      expect(signal.aborted).toBe(true);
    }, { timeout: 5000 });
    await expect(Promise.all(reads)).resolves.toEqual([undefined]);
    await identityStore.shutdown();
  }, 10000);

  /**
   * An active application passes itself as the owner of a missing Cube read.
   * The read must stay active and return the Cube when it is added later;
   * treating an ordinary object as an already-ended lifetime would lose it.
   */
  it('delivers a Cube while its direct owner remains active', async () => {
    const owner: object = {};
    const cube: Cube = Cube.Create({ ...testCciOptions, family: cciFamily,
      fields: [VerityField.Payload('direct owner')] });
    const key: CubeKey = await cube.getKey();

    // Start the read before storing the Cube so delivery must wake a waiter.
    const pending: Promise<Cube> = node.cubeRetriever.getCube(key, { retryUntil: owner });
    await vi.waitFor((): void => expect(scheduler.cubeAlreadyRequested(key)).toBe(true));
    await node.cubeStore.addCube(cube);
    expect(await (await pending).getKey()).toEqual(key);
    expect(node.cubeStore.retrievalLifetimes.signalFor(owner).aborted).toBe(false);
  });

  /**
   * A module uses one shutdown promise for local and network reads through the
   * same node. Those layers must share its conversion and all stop when it
   * settles; separate registries would add a permanent reaction per layer.
   */
  it('shares a shutdown promise across local and network retrievals', async () => {
    let close: () => void;
    const lifetime: Promise<void> = new Promise((resolve): void => { close = resolve; });
    const reactions = vi.spyOn(lifetime, 'then');

    // Request different missing keys through the store, retriever and scheduler.
    const local: Promise<CubeInfo> = node.cubeStore.getCubeInfo(missing, { retryUntil: lifetime });
    const network: Promise<CubeInfo> = node.cubeRetriever.getCubeInfo(Buffer.alloc(32, 8) as CubeKey, { retryUntil: lifetime });
    const scheduled: Promise<CubeInfo> = scheduler.requestCube(Buffer.alloc(32, 9) as CubeKey, { retryUntil: lifetime });
    await vi.waitFor((): void => expect(scheduler.cubeAlreadyRequested(Buffer.alloc(32, 8) as CubeKey)).toBe(true));
    expect(reactions).toHaveBeenCalledTimes(1);

    // Ending the shared lifetime releases all three independent readers.
    close();
    await expect(Promise.all([local, network, scheduled])).resolves.toEqual([undefined, undefined, undefined]);
    reactions.mockRestore();
  });

  /**
   * An Identity without its own retriever uses a supplied IdentityStore to
   * resolve a subscription already known to that store. Its lifetime must use
   * the IdentityStore's CubeStore, or subscription lookup would fail.
   */
  it('uses the IdentityStore registry when it has no retriever of its own', async () => {
    const identityStore: IdentityStore = new IdentityStore(node.cubeRetriever);
    const reader: Identity = new Identity(undefined, Buffer.alloc(32, 71), { ...testCciOptions, identityStore });
    const author: Identity = new Identity(node.cubeRetriever, Buffer.alloc(32, 72), { ...testCciOptions, identityStore });

    // The subscribed Identity is already known, so no network lookup is needed.
    reader.addPublicSubscription(author.key);
    const subscriptions: Identity[] = [];
    for await (const subscription of reader.getPublicSubscriptionIdentities()) subscriptions.push(subscription);
    expect(subscriptions).toEqual([author]);

    await Promise.all([reader.shutdown(), author.shutdown(), identityStore.shutdown()]);
  });

  /**
   * A listener learns a post key while the post is missing. Once its Cube
   * arrives after the ordinary timeout, it must receive the post exactly once.
   * Removing another missing post must prevent a later notification.
   */
  it('emits a late post and cancels notification for a removed post', async () => {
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
    const store: CubeRetrievalInterface = node.cubeStore;
    const cube: Cube = Cube.Create({ ...testCciOptions, family: cciFamily,
      fields: [VerityField.Payload('available later')] });
    const key: CubeKey = await cube.getKey();
    const cancelled: AbortController = new AbortController();
    const active: AbortController = new AbortController();
    const first: Promise<CubeInfo> = store.getCubeInfo(key, { retryUntil: cancelled.signal });
    const second: Promise<Cube> = store.getCube<Cube>(key, { retryUntil: active.signal });
    cancelled.abort();
    await node.cubeStore.addCube(cube);
    await expect(first).resolves.toBeUndefined();
    expect(await (await second).getKey()).toEqual(key);
    expect(scheduler.cubeAlreadyRequested(key)).toBe(false);
    const waiting: Promise<Veritum> = cockpit.getVeritum(missing, { localOnly: true, retryUntil: active.signal });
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
    await vi.waitFor((): void => { expect(scheduler.cubeAlreadyRequested(missing)).toBe(false); });
    await reader.fullyParsed;
    expect(fullParseFinished).toBe(true);
    expect(reader.shuttingDown).toBe(false);
    await reader.shutdown();
  });

});
