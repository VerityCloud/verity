import { CubeStore } from '../../../src/core/cube/cubeStore';
import { Identity } from '../../../src/cci/identity/identity';
import { RetrievalFormat } from '../../../src/cci/veritum/veritum.definitions';
import { testCciOptions } from '../testcci.definitions';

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
});
