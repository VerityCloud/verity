import { IdentityOptions } from '../../../src/cci/identity/identity.definitions'
import { Identity } from '../../../src/cci/identity/identity'

import { testCubeStoreParams } from '../testcci.definitions';

import sodium from 'libsodium-wrappers-sumo'
import { vi, describe, expect, it, test, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { IdentityStore } from '../../../src/cci/identity/identityStore';
import { CubeStore } from '../../../src/core/cube/cubeStore';
import { NetConstants } from '../../../src/core/networking/networkDefinitions';
import { CubeKey } from '../../../src/core/cube/coreCube.definitions';

describe('IdentityStore', () => {
  const reducedDifficulty = 0;  // no hash cash for testing
  let idTestOptions: IdentityOptions;
  let identityStore: IdentityStore;
  let cubeStore: CubeStore;

  beforeAll(async () => {
    await sodium.ready;
  });

  beforeEach(async () => {
    idTestOptions = {  // note that those are diferent for some tests further down
      minMucRebuildDelay: 1,  // allow updating Identity MUCs every second
      requiredDifficulty: reducedDifficulty,
      argonCpuHardness: 1,  // == crypto_pwhash_OPSLIMIT_MIN (sodium not ready)
      argonMemoryHardness: 8192, // == sodium.crypto_pwhash_MEMLIMIT_MIN (sodium not ready)
    };
    cubeStore = new CubeStore(testCubeStoreParams)
    await cubeStore.readyPromise;
    identityStore = new IdentityStore(cubeStore);
  });

  afterEach(async () => {
    identityStore.shutdown();
    await cubeStore.shutdown();
  });

  describe('addIdentity(); getIdentity()', () => {
    it('adds and retrieves an Identity & returns undefined for Identities not in store', () => {
      const masterKey: Buffer = Buffer.alloc(sodium.crypto_sign_SEEDBYTES, 42);
      // assert undefined for invalid key
      expect(identityStore.getIdentity(masterKey as CubeKey)).toBeUndefined();

      const id: Identity = new Identity(undefined, masterKey, idTestOptions);
      expect(id.key.length).toBe(NetConstants.CUBE_KEY_SIZE);
      identityStore.addIdentity(id);

      // assert retrieve stored Identity
      expect(identityStore.getIdentity(id.keyString)).toBe(id);

      // assert undefined for Identity not in store
      expect(identityStore.getIdentity(
        Buffer.alloc(NetConstants.CUBE_KEY_SIZE, 43) as CubeKey
      )).toBeUndefined();
    });
  });

  describe('retrieveIdentity()', () => {
    it('retrieves an existing Identity when in store', async () => {
      const masterKey: Buffer = Buffer.alloc(sodium.crypto_sign_SEEDBYTES, 42);
      const id: Identity = new Identity(undefined, masterKey, idTestOptions);
      identityStore.addIdentity(id);

      const retrieved: Identity = await identityStore.retrieveIdentity(id.key);
      expect(retrieved).toBe(id);
    });

    it('restores an Identity from Cubes when not in store', async () => {
      const masterKey: Buffer = Buffer.alloc(sodium.crypto_sign_SEEDBYTES, 42);
      const id: Identity = new Identity(cubeStore, masterKey, idTestOptions);
      await id.fullyParsed;
      id.name = "Probator conversionis";
      await id.store();
      expect(identityStore.getIdentity(id.keyString)).toBeUndefined();
      const retrieved: Identity = await identityStore.retrieveIdentity(id.key);

      // retrieved cannot be the same ID object as it has been reconstructed from Cubes
      expect(retrieved).not.toBe(id);
      expect(retrieved.keyString).toEqual(id.keyString);
      expect(retrieved.name).toEqual("Probator conversionis");
    });

    /**
     * The root is missing and the caller explicitly gives this read a short
     * deadline. The store should return undefined when that deadline expires,
     * even though its default lifetime would keep retrying while the store is open.
     * Ignoring the timeout would leave a deliberately bounded lookup pending.
     */
    it('returns undefined after an explicitly supplied retrieval timeout', async () => {
      // The key has no root in the store, so only the explicit deadline can
      // finish this otherwise persistent Identity lookup.
      expect(await identityStore.retrieveIdentity(
        Buffer.alloc(NetConstants.CUBE_KEY_SIZE, 404) as CubeKey,
        { timeout: 10 },
      )).toBeUndefined();
    });

    /**
     * A caller asks for an Identity whose root Cube is absent, then the same
     * CubeStore receives that root while the IdentityStore remains open. The
     * original request should complete with the newly reconstructed Identity;
     * returning on the first miss would force the application to retry manually.
     */
    it('keeps waiting for a missing root until it is stored', async (): Promise<void> => {
      // Construct a source Identity outside the lookup store so the request
      // cannot be satisfied by its in-memory Identity cache.
      const sourceIdentity: Identity = new Identity(cubeStore, Buffer.alloc(sodium.crypto_sign_SEEDBYTES, 91), idTestOptions);
      expect(await cubeStore.hasCube(sourceIdentity.key)).toBe(false);

      const retrieval: Promise<Identity> = identityStore.retrieveIdentity(sourceIdentity.key);
      // Store the root after the caller has started waiting for it.
      await sourceIdentity.store();

      const retrieved: Identity = await retrieval;
      expect(retrieved).toBeDefined();
      expect(retrieved.keyString).toBe(sourceIdentity.keyString);
      expect(identityStore.getIdentity(sourceIdentity.key)).toBe(retrieved);
      await sourceIdentity.shutdown();
    });

    /**
     * A missing root remains unavailable until the owning IdentityStore shuts
     * down. Shutdown must end the persistent retrieval and resolve the caller
     * with undefined rather than keeping work alive after the store is closed.
     */
    it('cancels a missing root lookup when the IdentityStore shuts down', async (): Promise<void> => {
      // Close storage while the missing-root lookup is still outstanding.
      const missingKey: CubeKey = Buffer.alloc(NetConstants.CUBE_KEY_SIZE, 92) as CubeKey;
      const retrieval: Promise<Identity> = identityStore.retrieveIdentity(missingKey);

      await identityStore.shutdown();

      await expect(retrieval).resolves.toBeUndefined();
    });

    /**
     * The caller supplies its own cancellation signal for a missing root.
     * Aborting it should stop this wait while leaving the IdentityStore open,
     * so one cancelled screen does not keep retrying or close shared storage.
     */
    it('honours a caller cancellation signal while the store remains open', async (): Promise<void> => {
      // Only this caller's signal ends; the shared IdentityStore remains usable.
      const missingKey: CubeKey = Buffer.alloc(NetConstants.CUBE_KEY_SIZE, 93) as CubeKey;
      const caller: AbortController = new AbortController();
      const retrieval: Promise<Identity> = identityStore.retrieveIdentity(missingKey, {
        ...idTestOptions,
        retryUntil: caller.signal,
      });

      caller.abort();

      await expect(retrieval).resolves.toBeUndefined();
      expect(identityStore.shuttingDown).toBe(false);
    });

    /**
     * Two consumers ask the same store for a missing Identity. One consumer
     * closes before the root appears; the other must still receive the Identity
     * when it is stored. Cancelling shared work would leave the second caller
     * waiting forever despite the root becoming available.
     */
    it('keeps another caller waiting when one Identity lookup is cancelled', async (): Promise<void> => {
      const source: Identity = new Identity(cubeStore, Buffer.alloc(sodium.crypto_sign_SEEDBYTES, 95), {
        ...idTestOptions, identityStore: undefined,
      });
      const firstOwner: AbortController = new AbortController();
      const secondOwner: AbortController = new AbortController();
      try {
        // Both readers start before the root is present.
        expect(await cubeStore.hasCube(source.key)).toBe(false);
        const first: Promise<Identity> = identityStore.retrieveIdentity(source.key, { retryUntil: firstOwner.signal });
        const second: Promise<Identity> = identityStore.retrieveIdentity(source.key, { retryUntil: secondOwner.signal });
        firstOwner.abort();
        await expect(first).resolves.toBeUndefined();

        // Only the remaining reader should reconstruct the newly stored Identity.
        await source.store();
        const retrieved: Identity = await second;
        expect(retrieved.keyString).toBe(source.keyString);
        expect(identityStore.getIdentity(source.key)).toBe(retrieved);
      } finally {
        firstOwner.abort();
        secondOwner.abort();
        await source.shutdown();
      }
    });

    /**
     * A caller requests a missing root while another part of the application
     * registers the corresponding Identity without storing its root Cube.
     * The pending caller must receive that exact object immediately, and not
     * wait for a Cube which may never be stored.
     */
    it('satisfies a pending lookup when another caller registers the Identity', async (): Promise<void> => {
      const source: Identity = new Identity(cubeStore, Buffer.alloc(sodium.crypto_sign_SEEDBYTES, 96), {
        ...idTestOptions, identityStore: undefined,
      });
      try {
        // Start the retrieval while neither the store nor the CubeStore has it.
        expect(await cubeStore.hasCube(source.key)).toBe(false);
        const retrieval: Promise<Identity> = identityStore.retrieveIdentity(source.key);
        expect(identityStore.addIdentity(source)).toBe(true);

        // Registration alone is sufficient to satisfy the existing reader.
        await expect(retrieval).resolves.toBe(source);
        expect(await cubeStore.hasCube(source.key)).toBe(false);
      } finally {
        await source.shutdown();
      }
    });

    it('still returns the Identity in store even if it was only stored while our call was already in progress', async () => {
      const masterKey: Buffer = Buffer.alloc(sodium.crypto_sign_SEEDBYTES, 42);
      const id: Identity = new Identity(cubeStore, masterKey, idTestOptions);
      await id.fullyParsed;

      // Save the original getCube method
      const originalGetCube = cubeStore.getCube;

      // Mock the getCube method to introduce a delay and add the identity to the store
      cubeStore.getCube = vi.fn(async (key: CubeKey) => {
        // Add the identity to the store while the retrieval is in progress
        identityStore.addIdentity(id);
        // Simulate a delay to ensure the identity is added before the retrieval completes
        await new Promise(resolve => setTimeout(resolve, 100));
        return originalGetCube.call(cubeStore, key);
      });

      const retrieved: Identity = await identityStore.retrieveIdentity(id.key);

      // Ensure the retrieved identity is the one we added to the store
      expect(retrieved).toBe(id);

      // Restore the original getCube method
      cubeStore.getCube = originalGetCube;
    });
  });

  describe('shutdown()', () => {
    it('shuts down all Identities in store and removes their references', () => {
      const masterKey: Buffer = Buffer.alloc(sodium.crypto_sign_SEEDBYTES, 42);
      const id: Identity = new Identity(cubeStore, masterKey, idTestOptions);
      identityStore.addIdentity(id);
      expect(identityStore.shuttingDown).toBe(false);
      expect(id.shuttingDown).toBe(false);

      const masterKey2: Buffer = Buffer.alloc(sodium.crypto_sign_SEEDBYTES, 43);
      const id2: Identity = new Identity(cubeStore, masterKey2, idTestOptions);
      identityStore.addIdentity(id2);
      expect(identityStore.shuttingDown).toBe(false);
      expect(id2.shuttingDown).toBe(false);

      identityStore.shutdown();
      expect(identityStore.shuttingDown).toBe(true);
      expect(id.shuttingDown).toBe(true);

      expect(identityStore.getIdentity(id.keyString)).toBeUndefined();
      expect(identityStore.getIdentity(id2.keyString)).toBeUndefined();
    });
  });
});
