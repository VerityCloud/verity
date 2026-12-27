import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Cockpit } from "../../src/cci/cockpit";
import { Cube, cciFamily } from "../../src/cci/cube/cube";
import { FieldType } from "../../src/cci/cube/cube.definitions";
import { RelationshipType } from "../../src/cci/cube/relationship";
import { VerityField } from "../../src/cci/cube/verityField";
import { Identity } from "../../src/cci/identity/identity";
import { Veritum } from "../../src/cci/veritum/veritum";
import { VerityNode } from "../../src/cci/verityNode";
import { CubeKey } from "../../src/core/cube/coreCube.definitions";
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
    const reader: Identity = await Identity.Construct(cockpit, author.muc,
      { ...testCciOptions, subscribeRemoteChanges: false });
    expect(reader.hasPost(key)).toBe(true);
    await vi.waitFor((): void => { expect(scheduler.cubeAlreadyRequested(key)).toBe(true); });
    await reader.shutdown();
    expect(scheduler.cubeAlreadyRequested(key)).toBe(false);
    await node.cubeStore.addCube(post);
    expect(reader.hasPost(missing)).toBe(false);
    expect(scheduler.cubeAlreadyRequested(missing)).toBe(false);
  });
});
