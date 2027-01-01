import type { CubeKey } from "../../core/cube/coreCube.definitions";
import type { CubeRetrievalInterface } from "../../core/cube/cubeRetrieval.definitions";
import type { Shuttable } from "../../core/helpers/coreInterfaces";
import type { Cube } from "../cube/cube";
import type { CubeStore } from "../../core/cube/cubeStore";

import type { IdentityOptions } from "./identity.definitions";
import type { CubeRequestOptions } from "../../core/networking/cubeRetrieval/requestScheduler";

import { CancellableTask } from "../../core/helpers/promises";
import { combineAbortSignals } from "../../core/cube/cubeRetrievalUtil";
import { keyVariants } from "../../core/cube/keyUtil";
import { logger } from "../../core/logger";

import { Veritable } from "../cube/veritable.definition";
import { Relationship, RelationshipType } from "../cube/relationship";
import { Identity } from "./identity";
import { validateIdentityRoot } from "./identityHelpers";
import { verifyAuthorship } from "./identityUtil";

export class IdentityStore implements Shuttable {
  private identityMap: Map<string, Identity> = new Map();
  /** Retrievals waiting for another caller to add the same Identity. */
  private readonly pendingIdentityWaiters: Map<string, Set<(id: Identity | undefined) => void>> = new Map();
  private cubeRetriever: CubeRetrievalInterface<any>;

  constructor(cubeRetriever: CubeRetrievalInterface<any>) {
    this.cubeRetriever = cubeRetriever;
  }

  /** The store used to retrieve Identities, when a retriever was supplied. */
  get cubeStore(): CubeStore { return this.cubeRetriever?.cubeStore; }

  /**
   *
   * @param keyInput
   * @param id
   * @returns true if Identity was added, false if it was not
   */
  addIdentity(id: Identity): boolean {
    if (!this.identityMap.has(id.keyString)) {
      this.identityMap.set(id.keyString, id);
      // Wake concurrent retrievals even when the root Cube is still absent.
      const waiters: Set<(identity: Identity | undefined) => void> = this.pendingIdentityWaiters.get(id.keyString);
      if (waiters) for (const resolve of waiters) resolve(id);
      return true;
    } else {
      logger.debug(`IdentityStore: Cannot add ID ${id.keyString} as I already have it (identical: ${this.identityMap.get(id.keyString) === id})`);
      return false;
    }
  }

  getIdentity(
      keyInput: CubeKey|string,
  ): Identity {
    // Fetch stored Identity
    const existing: Identity = this.identityMap.get(keyVariants(keyInput).keyString);
    if (existing) return existing;
    else return undefined;
  }

  /** Resolve when the Identity is added, or when the caller's lifetime ends. */
  private waitForIdentity(keyString: string, signal: AbortSignal): Promise<Identity> {
    return new Promise<Identity>((resolve): void => {
      let waiters: Set<(identity: Identity | undefined) => void> = this.pendingIdentityWaiters.get(keyString);
      if (!waiters) this.pendingIdentityWaiters.set(keyString, waiters = new Set());

      // Remove this waiter on either store insertion or cancellation so an
      // unavailable root cannot leave stale callbacks attached to the store.
      const finish = (identity?: Identity): void => {
        if (!waiters.delete(finish)) return;
        signal.removeEventListener("abort", cancel);
        if (!waiters.size && this.pendingIdentityWaiters.get(keyString) === waiters) {
          this.pendingIdentityWaiters.delete(keyString);
        }
        resolve(identity);
      };
      const cancel = (): void => finish(undefined);
      waiters.add(finish);

      // Check after registration so a concurrent add cannot slip between the
      // initial lookup and this waiter's subscription.
      if (signal.aborted) finish(undefined);
      else signal.addEventListener("abort", cancel, { once: true });
      const stored: Identity = this.identityMap.get(keyString);
      if (stored) finish(stored);
    });
  }

  /**
   * Retrieves an Identity from the network, if we don't have a local copy yet.
   * Note that the returned Identity is not necessarily fully ready yet;
   * it might still be parsing it's extension Cubes. It's events and async
   * generators will provide posts and other data as it becomes available.
   */
  retrieveIdentity(
      keyInput: CubeKey|string,
      options: IdentityOptions & CubeRequestOptions = {},
  ): Promise<Identity> {
    // Keep sharing this store through the caller's options as before.
    options.identityStore = this;
    // Drop the owner reference before the lookup can wait for the network.
    if (options.retryUntil && this.cubeStore) options = { ...options, retryUntil: this.cubeStore.retrievalLifetimes.signalFor(options.retryUntil) };
    return this.retrieveIdentityInternal(keyInput, options);
  }

  /** Resolve an Identity using options that no longer retain the requesting owner. */
  private async retrieveIdentityInternal(keyInput: CubeKey|string, options: IdentityOptions & CubeRequestOptions): Promise<Identity> {
    // Input sanitation: Ensure the options object refers to this IdentityStore
    options.identityStore = this;
    // Identity already in store?
    const stored: Identity = this.getIdentity(keyInput);
    if (stored !== undefined) return stored;

    // Identity retrievable?
    const key = keyVariants(keyInput);
    if (this.cubeRetriever) {
      // Fetch Identity's root Cube from the network
      // Keep a missing root requested for this store's lifetime by default.
      // A caller lifetime can shorten that wait, and an explicit timeout stays
      // effective when no retryUntil was supplied.
      const retrievalSignals: AbortSignal[] = [];
      const storeLifetime: AbortSignal | undefined = this.cubeRetriever.cubeStore.retrievalLifetimes.signalFor(this.shutdownPromise);
      if (storeLifetime) retrievalSignals.push(storeLifetime);
      const callerLifetime: AbortSignal | undefined = this.cubeRetriever.cubeStore.retrievalLifetimes.signalFor(options.retryUntil);
      if (callerLifetime) retrievalSignals.push(callerLifetime);
      else if (options.timeout !== undefined && options.timeout > 0) {
        retrievalSignals.push(AbortSignal.timeout(options.timeout));
      }

      // Detach the composed signals as soon as the root lookup settles.
      const retrievalFinished: AbortController = new AbortController();
      retrievalSignals.push(retrievalFinished.signal);
      const retryUntil: AbortSignal = combineAbortSignals(retrievalSignals);
      // Let either the root Cube or an Identity added by another caller
      // satisfy this lookup, and release the losing request afterward.
      let retrievalResult: { source: "cube"; muc: Cube } | { source: "identity"; identity: Identity };
      try {
        retrievalResult = await Promise.race([
          this.cubeRetriever.getCube(key.binaryKey as CubeKey, { ...options, retryUntil })
            .then((muc: Cube) => ({ source: "cube" as const, muc })),
          this.waitForIdentity(key.keyString, retryUntil)
            .then((identity: Identity) => ({ source: "identity" as const, identity })),
        ]);
      } finally {
        retrievalFinished.abort();
      }

      if (retrievalResult.source === "identity") return retrievalResult.identity;
      const muc: Cube = retrievalResult.muc;

      // Another caller may have stored the same Identity while we waited.
      // Note: This interrupts the current call, making it possible for a concurrent
      //   call to retrieve and store the same Identity we're trying to fetch;
      //   thus we'll re-check if the Identity in question has already been
      //   created in the meantime.
      const stored: Identity = this.getIdentity(keyInput);
      if (stored !== undefined) return stored;

      // Sanity check the Identity root MUC
      if (muc === undefined) {
        logger.trace(`IdentityStore.retrieveIdentity(): Cannot retrieve non-stored Identity ${key.keyString} because I could not retrieve its root Cube.`);
        return undefined;
      }
      if (!validateIdentityRoot(await muc.getCubeInfo()) || this.shuttingDown) return undefined;

      // Validation yielded to other callers, so check the store once more.
      const validatedStored: Identity = this.getIdentity(keyInput);
      if (validatedStored !== undefined) return validatedStored;

      // construct, store and return Identity object
      try {
        const id: Identity = new Identity(this.cubeRetriever, muc, options);
        // note: id will self-add itself to this IdentityStore
        return id;
      } catch (e) {
        logger.error(`IdentityStore.retrieveIdentity(): Cannot retrieve non-stored Identity ${key.keyString}: ${e}`);
        return undefined;
      }
    } else {
      logger.error(`IdentityStore.getOrCreateIdentity(): Cannot create non-stored Identity ${key.keyString} because I don't have a CubeRetriever.`);
      return undefined;
    }
  }

  deleteIdentity(input: Identity|CubeKey|string): void {
    this.identityMap.delete(Identity.KeyStringOf(input));
  }

  /**
   * Retrieves the Identity object of the author of the given notification.
   * Note:
   * - Notification here meaning any Veritable containing an AUTHORHINT rel
   *   pointing to the author's Identity root -- this is commonly used in
   *   notification Cubes, but there is no requirement that the argument is
   *   in fact a notification Cube.
   * - Authorship is verified by checking if the author's Identity actually
   *   refers to the notification containing the AUTHORHINT.
   *   This is necessary as AUTHORHINT relationships are not authenticated;
   *   if we didn't check the actual signed Identity refers back to the
   *   notification, anybody could make up fake authorship attributions.
   * @param notification {Veritable} The notification of which you'd like to
   *   retrieve the author.
   * @returns {CancellableTask<Identity>} The author's Identity, or undefined if either the
   *   Identity object could not be retrieved or the authorship could not be
   *   verified.
   */
  findAuthor(notification: Veritable): CancellableTask<Identity> {
    // Which post key?
    const postKey: CubeKey = notification?.getKeyIfAvailable?.();
    if (postKey === undefined) {
      logger.warn(`NotificationStore.findAuthor(): Cannot find author for notification with unknown key; aborting.`);
      return new CancellableTask(Promise.resolve(undefined));
    }

    // Which author is claimed?
    const authorHint: Relationship =
      notification.getFirstRelationship(RelationshipType.AUTHORHINT);
    if (authorHint === undefined) {
      logger.debug(`NotificationStore.findAuthor(): No AUTHORHINT found in notification ${notification.getKeyStringIfAvailable()}`);
      return new CancellableTask(Promise.resolve(undefined));
    }
    const authorKey: CubeKey = authorHint.remoteKey;

    // Let's retrieve the author
    // Let cancellation of this author task stop the underlying root lookup.
    const authorLifetime: AbortController = new AbortController();
    const authorPromise: Promise<Identity> = this.retrieveIdentity(authorKey, {
      retryUntil: authorLifetime.signal,
    });

    // Once the author is retrieved, verify authorship
    const task: CancellableTask<Identity> = new CancellableTask(
      authorPromise.then(author => {
        if (author === undefined) {
          logger.debug(`NotificationStore.findAuthor(): Author ${keyVariants(authorKey).keyString} for notification ${notification.getKeyStringIfAvailable()} could not be retrieved; aborting.`);
          return undefined;
        }

        // Spawn the verification task
        const verifyTask: CancellableTask<boolean> =
          verifyAuthorship(postKey, author);
        // Just in case the user cancels on us, forward the cancellation.
        // Note that although the following line ostensible cancels on every
        // kind of resolution this indeed only handles the cancellation case,
        // as in the positive case the verifyTask will actually resolve first.
        task.promise.then(() => verifyTask.cancel());

        // Wait for verification
        return verifyTask.promise.then(confirmation => {
          if (confirmation) {
            return author;
          } else {
            logger.debug(`NotificationStore.findAuthor(): Author ${keyVariants(authorKey).keyString} for notification ${notification.getKeyStringIfAvailable()} could not be verified.`);
            return undefined;
          }
        });
      })
    );

    // Cancel both the caller-facing task and any persistent author retrieval
    // that has not finished yet.
    const cancelTask: () => void = task.cancel.bind(task);
    task.cancel = (): void => {
      authorLifetime.abort();
      cancelTask();
    };

    return task;
  }


  // implement Shuttable
  private _shutdown: boolean = false;
  get shuttingDown(): boolean { return this._shutdown }
  private shutdownPromiseResolve: () => void;
  shutdownPromise: Promise<void> =
    new Promise(resolve => this.shutdownPromiseResolve = resolve);

  shutdown(): Promise<void> {
    this._shutdown = true;  // mark myself as shutting down
    for (const id of this.identityMap.values()) {
      id.shutdown();  // shut down all my IDs
      this.deleteIdentity(id);  // delete all my ID references
    }
    this.shutdownPromiseResolve();
    return this.shutdownPromise;
  }

}

