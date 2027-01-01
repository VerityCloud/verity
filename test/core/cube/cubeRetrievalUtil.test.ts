import { describe, expect, it } from 'vitest';
import { CubeWaiters, RetrievalLifetimeRegistry } from '../../../src/core/cube/cubeRetrievalUtil';
import { CubeInfo } from '../../../src/core/cube/cubeInfo';
import { CubeStore } from '../../../src/core/cube/cubeStore';
import { CoreCube } from '../../../src/core/cube/coreCube';
import { CubeField } from '../../../src/core/cube/cubeField';
import { CubeType } from '../../../src/core/cube/coreCube.definitions';
import { testCoreOptions } from '../testcore.definition';

describe('retrieval lifetime helpers', () => {
  /**
   * Two callers share a request for a missing Cube. One cancels while the
   * other still needs it, then the second cancels. The request must stay alive
   * for the second caller and be released exactly once after the last leaves.
   */
  it('releases shared work only after the last waiter cancels', async (): Promise<void> => {
    let releases: number = 0;
    const waiters: CubeWaiters = new CubeWaiters((): void => { releases++; });
    const firstOwner: AbortController = new AbortController();
    const secondOwner: AbortController = new AbortController();
    const first: Promise<CubeInfo> = waiters.wait(firstOwner.signal);
    const second: Promise<CubeInfo> = waiters.wait(secondOwner.signal);

    // Cancelling one caller must not terminate the shared work.
    firstOwner.abort();
    await expect(first).resolves.toBeUndefined();
    expect(releases).toBe(0);

    // The final cancellation releases the work; subsequent completion is harmless.
    secondOwner.abort();
    await expect(second).resolves.toBeUndefined();
    waiters.finish();
    expect(releases).toBe(1);
  });

  /**
   * Two callers await the same Cube and the store receives it. Both must get
   * the identical CubeInfo, and the shared request must be released once.
   * Losing one delivery would leave that caller waiting for a retry forever.
   */
  it('delivers the same Cube to every waiter and releases the request', async (): Promise<void> => {
    const store: CubeStore = new CubeStore({ ...testCoreOptions });
    await store.readyPromise;
    try {
      // Use a real stored CubeInfo so the result is observable to both callers.
      const cube: CoreCube = CoreCube.Create({ cubeType: CubeType.PIC, requiredDifficulty: 0,
        fields: CubeField.RawContent(CubeType.PIC, 'shared delivery') });
      await store.addCube(cube);
      const info: CubeInfo = await store.getCubeInfo(await cube.getKey());
      let releases: number = 0;
      const waiters: CubeWaiters = new CubeWaiters((): void => { releases++; });
      const first: Promise<CubeInfo> = waiters.wait();
      const second: Promise<CubeInfo> = waiters.wait();

      // Delivery wakes both readers and leaves no pending shared request.
      waiters.finish(info);
      await expect(first).resolves.toBe(info);
      await expect(second).resolves.toBe(info);
      expect(releases).toBe(1);
    } finally {
      await store.shutdown();
    }
  });

  /**
   * Several retrievals use the same shutdown promise. Both resolution and
   * rejection of that promise must cancel their shared signal, and converting
   * it repeatedly must not attach a new signal for each completed request.
   */
  it.each(['resolve', 'reject'])('reuses and cancels a %s shutdown promise', async (outcome: string): Promise<void> => {
    const lifetimes: RetrievalLifetimeRegistry = new RetrievalLifetimeRegistry();
    let finish: (value?: unknown) => void;
    const lifetime: Promise<unknown> = new Promise((resolve, reject): void => {
      finish = outcome === 'resolve' ? resolve : reject;
    });
    const first: AbortSignal = lifetimes.signalFor(lifetime);
    const second: AbortSignal = lifetimes.signalFor(lifetime);
    expect(second).toBe(first);
    expect(first.aborted).toBe(false);

    // Either way the owner's lifetime ends, all its readers see cancellation.
    finish();
    await Promise.resolve();
    expect(first.aborted).toBe(true);
  });
});
