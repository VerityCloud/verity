import { CubeStore } from '../../../src/core/cube/cubeStore';
import { Identity } from '../../../src/cci/identity/identity';
import { RelationshipType } from '../../../src/cci/cube/relationship';
import { RetrievalFormat } from '../../../src/cci/veritum/veritum.definitions';
import { testCciOptions } from '../testcci.definitions';
import { TestWorld } from '../../app/zw/testWorld';

import sodium from 'libsodium-wrappers-sumo';
import { beforeAll, describe, expect, it } from 'vitest';

describe('Identity.getPosts subscription cancellation', (): void => {
  beforeAll(async (): Promise<void> => {
    await sodium.ready;
  });

  /**
   * A caller cancels an endless post stream while it is waiting for new content.
   * The stream must detach the Identity event listener so a discarded view does
   * not keep receiving or retaining future post notifications.
   *
   * Leaving the listener attached keeps the stream's RecursiveEmitter reachable
   * after cancellation and causes later posts to continue entering abandoned work.
   */
  it('detaches the Identity event listener when the subscription generator is cancelled', async (): Promise<void> => {
    const cubeStore: CubeStore = new CubeStore(testCciOptions);
    const identity: Identity = new Identity(
      cubeStore,
      Buffer.alloc(sodium.crypto_sign_SEEDBYTES, 42),
      testCciOptions,
    );
    const posts = identity.getPosts({
      format: RetrievalFormat.Cube,
      subscribe: true,
    });

    try {
      expect(identity.listenerCount('postAddedCube')).toBe(1);

      posts.cancel();
      await new Promise<void>((resolve): void => { setImmediate(resolve); });

      expect(identity.listenerCount('postAddedCube')).toBe(0);
    } finally {
      posts.cancel();
      await cubeStore.shutdown();
    }
  });

  /**
   * A recursive post stream observes its root Identity and directly subscribed Identities.
   * Cancelling it must detach every source, not only the root source.
   *
   * A leaked child listener would keep a cancelled view connected to future posts from authors
   * that were only included through subscriptionDepth.
   */
  it('detaches root and subscribed Identity listeners when a recursive stream is cancelled', async (): Promise<void> => {
    const world: TestWorld = new TestWorld({ subscriptions: true, notifications: false });
    await world.setup();
    const posts = world.protagonist.getPosts({
      format: RetrievalFormat.Cube,
      subscriptionDepth: 1,
      subscribe: true,
    });

    try {
      await waitForListener(world.protagonist, 'postAddedCube');
      await waitForListener(world.directSub, 'postAddedCube');

      posts.cancel();
      await new Promise<void>((resolve): void => { setImmediate(resolve); });

      expect(world.protagonist.listenerCount('postAddedCube')).toBe(0);
      expect(world.directSub.listenerCount('postAddedCube')).toBe(0);
    } finally {
      posts.cancel();
      await world.cubeStore.shutdown();
    }
  });

  /**
   * Relationship resolution uses the Veritum postAdded event path. Cancelling a stream configured
   * for resolveRels must release that listener just as cancellation releases the Cube event path.
   *
   * A retained listener would keep the relationship-aware stream alive after its consumer leaves.
   */
  it('detaches the Veritum event listener when a resolveRels stream is cancelled', async (): Promise<void> => {
    const world: TestWorld = new TestWorld({ subscriptions: true, notifications: false });
    await world.setup();
    const posts = world.protagonist.getPosts({
      format: RetrievalFormat.Veritum,
      resolveRels: true,
      relTypes: [RelationshipType.REPLY_TO],
      subscribe: true,
    });

    try {
      await waitForListener(world.protagonist, 'postAdded');

      posts.cancel();
      await new Promise<void>((resolve): void => { setImmediate(resolve); });

      expect(world.protagonist.listenerCount('postAdded')).toBe(0);
    } finally {
      posts.cancel();
      await world.cubeStore.shutdown();
    }
  });

  async function waitForListener(identity: Identity, event: string): Promise<void> {
    const deadline: number = Date.now() + 1000;
    while (identity.listenerCount(event) === 0 && Date.now() < deadline) {
      await new Promise<void>((resolve): void => { setTimeout(resolve, 1); });
    }
    expect(identity.listenerCount(event)).toBeGreaterThan(0);
  }
});
