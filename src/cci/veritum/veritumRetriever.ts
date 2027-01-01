import type { CubeKey, NotificationKey } from "../../core/cube/coreCube.definitions";
import type { Shuttable } from "../../core/helpers/coreInterfaces";
import type { CoreCube } from "../../core/cube/coreCube";
import type { CubeInfo } from "../../core/cube/cubeInfo";
import type { CubeRequestOptions, RequestScheduler } from "../../core/networking/cubeRetrieval/requestScheduler";
import type { CoreVeritable } from "../../core/cube/coreVeritable.definition";
import type { CubeStore } from "../../core/cube/cubeStore";
import type { CubeRetrievalInterface } from "../../core/cube/cubeRetrieval.definitions";
import type { Cube } from "../cube/cube";

import { Settings } from "../../core/settings";
import { combineAbortSignals } from "../../core/cube/cubeRetrievalUtil";
import { keyVariants } from "../../core/cube/keyUtil";
import { logger } from "../../core/logger";
import { CancellableGenerator } from "../../core/helpers/asyncGenerators";

import { RelationshipType } from "../cube/relationship";
import { Veritum } from "./veritum";
import { RetrievalFormat, VeritumFromChunksOptions } from "./veritum.definitions";
import { Identity } from "../identity/identity";
import { MetadataEnhancedRetrieval, resolveRels, ResolveRelsOptions, resolveRelsRecursive, ResolveRelsRecursiveOptions, ResolveRelsRecursiveResult, ResolveRelsResult } from "./veritumRetrievalUtil";

export interface VeritumRetrievalInterface<OptionsType = CubeRequestOptions> extends CubeRetrievalInterface<OptionsType> {
  getVeritum(key: CubeKey|string, options?: OptionsType & LocalRetrievalOptions): Promise<Veritum>;
  getCube<cubeClass extends CoreCube = Cube>(key: CubeKey | string, options?: OptionsType & LocalRetrievalOptions): Promise<cubeClass>;

  // HACKHACK: subscribeNotifications() should actually be mandated by
  //   CubeRetrievalInterface, but CubeStore does not yet implement it
  subscribeNotifications(keyInput: NotificationKey | string, options?: GetNotificationsOptions): CancellableGenerator<CoreVeritable|MetadataEnhancedRetrieval<CoreVeritable>>;
}

/** Restrict reconstruction of a Veritum to locally stored chunks. */
export interface LocalRetrievalOptions {
  /** Never schedule a request for the root or any continuation Cube. */
  localOnly?: boolean;
  /** Recombine locally available continuation Cubes even if the chain is incomplete. */
  allowPartial?: boolean;
}

export interface GetVeritumOptions extends CubeRequestOptions, ResolveRelsOptions, LocalRetrievalOptions {
  /**
   * If true, return a unified metadata container object, containing the
   * veritum as its `main` property.
   * Note that you normally don't need to set this option manually.
   * It will always be enabled by default if you select a metadata supplying option,
   * e.g. resolveRels.
   * @default - false if no options supplying metadata selected, true otherwise
   */
  metadata?: boolean;

  /**
   * Automatically attempt to decrypt the Veritum if it is encrypted
   */
  recipient?: Identity|Buffer;
}

export interface GetNotificationsOptions extends GetVeritumOptions {
  format?: RetrievalFormat;
}

export class VeritumRetriever
  <GetCubeOptionsT extends CubeRequestOptions = CubeRequestOptions>
  implements VeritumRetrievalInterface<GetCubeOptionsT>, Shuttable
{

  /**
   * Provide an AbortController screaming abort when we shut down
   * (this is for retrieval retry cancellation)
   **/
  private readonly abortOnShutdown: AbortController = new AbortController();

  /** Merge defaults into passed options objects */
  private amendDefaultOptions<T extends CubeRequestOptions>(options: T): T {
    // all this currently applies to is managing scoped retries
    if (!options?.retryUntil) return options;

    // Combine the caller's lifetime with this retriever's lifetime so closing
    // the retriever releases its share without cancelling other retrievers.
    return { ...options, retryUntil: combineAbortSignals([
      this.abortOnShutdown.signal, this.cubeStore.retrievalLifetimes.signalFor(options.retryUntil),
    ]) };
  }

  constructor(
      public cubeRetriever: CubeRetrievalInterface<GetCubeOptionsT>,
  ) {
  }

  get cubeStore(): CubeStore { return this.cubeRetriever.cubeStore }

  getCubeInfo(keyInput: CubeKey | string, options?: GetCubeOptionsT): Promise<CubeInfo> {
    return this.cubeRetriever.getCubeInfo(keyInput, this.amendDefaultOptions(options));
  }

  expectCube(keyInput: CubeKey | string): Promise<CubeInfo> {
    return this.cubeRetriever.expectCube(keyInput);
  }

  getCube<cubeClass extends CoreCube = Cube>(
      key: CubeKey | string,
      options: {resolveRels: true, metadata?: true} & GetCubeOptionsT & GetVeritumOptions & ResolveRelsOptions,
  ): Promise<ResolveRelsResult>;
  getCube<cubeClass extends CoreCube = Cube>(
      key: CubeKey | string,
      options: {resolveRels: 'recursive', metadata?: true} & GetCubeOptionsT & GetVeritumOptions & ResolveRelsRecursiveOptions,
  ): Promise<ResolveRelsRecursiveResult>;
  getCube<cubeClass extends CoreCube = Cube>(
    key: CubeKey | string,
    options: {metadata: true} & GetCubeOptionsT & GetVeritumOptions & ResolveRelsRecursiveOptions,
  ): Promise<MetadataEnhancedRetrieval<CoreCube>>;
  getCube<cubeClass extends CoreCube = Cube>(
      key: CubeKey | string,
      options?: GetCubeOptionsT & GetVeritumOptions
  ): Promise<cubeClass>;
// TODO implement auto-decryption of single encrypted Cubes
  getCube<cubeClass extends CoreCube = Cube>(
      key: CubeKey | string,
      options: Partial<GetCubeOptionsT & GetVeritumOptions & ResolveRelsRecursiveOptions> = {}
  ): Promise<cubeClass|ResolveRelsResult|ResolveRelsRecursiveResult|MetadataEnhancedRetrieval<CoreCube>> {
    // set default options
    if (options.resolveRels) (options as GetVeritumOptions).metadata ??= true;

    // Scope persistent work to this retriever, then choose local or network
    // retrieval according to the caller's requested source.
    options = this.amendDefaultOptions(options);
    const cubePromise: Promise<cubeClass> =
      options.localOnly
        ? this.cubeStore.getCube<cubeClass>(key, options)
        : this.cubeRetriever.getCube(key, options as GetCubeOptionsT);

    // Shall we enhance the result with metadata?
    if (!options.metadata) return cubePromise;  // nope, we're good

    // In case we shall resolve recursions, it's us who handles this -- the layers
    // below will not be passed `resolveRels` again
    const avoidDoubleRes = { ...options, resolveRels: false, metadata: false };

    // Determine and prepare output format:
    // - Resolve relationships (single level)
    if (options.resolveRels === true) {
      return cubePromise.then(cube =>
        resolveRels(cube, this.getCube.bind(this), avoidDoubleRes as ResolveRelsOptions));
    }
    // - Resolve relationships (recursive)
    else if (options.resolveRels === 'recursive') {
      return cubePromise.then(cube =>
        resolveRelsRecursive(cube, this.getCube.bind(this), avoidDoubleRes as ResolveRelsRecursiveOptions));
    }
    // - None of that? Craft an empty meta data object then I guess.
    else return cubePromise.then(cube => {
      const ret: MetadataEnhancedRetrieval<CoreCube> = {
        main: cube,
        done: Promise.resolve(),
        isDone: true,
      };
      return ret;
    });
  }

  /**
   * Read locally available continuation Cubes in wire order without the network
   * scheduler. Partial mode skips missing links but retains the chunks already found.
   */
  private async localChunks(key: CubeKey | string, options: GetVeritumOptions): Promise<Cube[]> {
    // Follow the stored continuation links in order, rejecting a missing link
    // unless the caller explicitly allows a partial record.
    const pending: (CubeKey | string)[] = [key];
    const seen: Set<string> = new Set();
    const chunks: Cube[] = [];
    for (const next of pending) {
      const id: string = keyVariants(next).keyString;
      if (seen.has(id)) {
        if (options.allowPartial) continue;
        return [];
      }
      seen.add(id);
      const chunk: Cube | undefined = await this.cubeStore.getCube<Cube>(next, options);
      if (!chunk) {
        if (options.allowPartial) continue;
        return [];
      }
      chunks.push(chunk);
      for (const link of chunk.getRelationships(RelationshipType.CONTINUED_IN)) pending.push(link.remoteKey);
    }
    return chunks;
  }

  // Overloads for relationship resolution and plain retrieval.
  getVeritum(
      key: CubeKey | string,
      options: {resolveRels: true, metadata?: true} & GetCubeOptionsT & GetVeritumOptions & ResolveRelsOptions,
  ): Promise<ResolveRelsResult<Veritum>>;
  // - Auto-resolving relationships, recursive
  getVeritum(
      key: CubeKey | string,
      options: {resolveRels: 'recursive', metadata?: true} & GetCubeOptionsT & GetVeritumOptions & ResolveRelsRecursiveOptions,
  ): Promise<ResolveRelsRecursiveResult<Veritum>>;
  // - Using metadata, but not auto-resolving relationships
  getVeritum(
      key: CubeKey | string,
      options: {metadata: true} & GetCubeOptionsT & GetVeritumOptions & ResolveRelsRecursiveOptions,
  ): Promise<MetadataEnhancedRetrieval<Veritum>>;
  // - Plain output, no metadata
  getVeritum(
      key: CubeKey | string,
      options?: GetCubeOptionsT & GetVeritumOptions
  ): Promise<Veritum>;

  getVeritum(
      key: CubeKey|string,
      options: Partial<GetCubeOptionsT&GetVeritumOptions> = {},
  ): Promise<Veritum|ResolveRelsResult|ResolveRelsRecursiveResult|MetadataEnhancedRetrieval<Veritum>> {
    // Replace the owner before starting the asynchronous retrieval.
    if (options.retryUntil) options = { ...options, retryUntil: this.cubeStore.retrievalLifetimes.signalFor(options.retryUntil) };
    return this.retrieveVeritum(key, options);
  }

  /** Retrieve and assemble a Veritum under the caller's lifetime. */
  private async retrieveVeritum(
      key: CubeKey|string,
      options: Partial<GetCubeOptionsT&GetVeritumOptions>,
  ): Promise<Veritum|ResolveRelsResult|ResolveRelsRecursiveResult|MetadataEnhancedRetrieval<Veritum>> {
    // set default options
    if (options.resolveRels) (options as GetVeritumOptions).metadata ??= true;

    // Gather the full continuation chain first; only then can its chunks be
    // safely decompiled into one logical Veritum.
    // Request this Veritum's chunk Cubes
    let chunks: Cube[] = [];  // maybe TODO: get rid of ugly Array conversion?
    if (options.localOnly) {
      chunks = await this.localChunks(key, this.amendDefaultOptions(options));
    } else {
      // Collect the continuation chain and check its completion result. A
      // cancelled or timed-out chain must not be reconstructed from a prefix.
      const chain: AsyncGenerator<Cube, boolean> = this.getContinuationChunks(key, options);
      let step: IteratorResult<Cube, boolean> = await chain.next();
      while (step.done === false) {
        chunks.push(step.value);
        step = await chain.next();
      }
      // If any chunk is missing the retrieval as a whole has failed;
      // even available chunks shall not be returned.
      if (!step.value) chunks = [];
    }

    // If auto-decryption was requested, prepare the necessary params
    // for decryption.
    // We only attempt decryption after successful retrieval of all
    // chunks as there is no value in decrypting incomplete Verita.
    let recipientPrivateKey: Buffer = undefined;
    if (options?.recipient) {
      if (options.recipient instanceof Identity) {
        recipientPrivateKey = options.recipient.encryptionPrivateKey;
      } else if (Buffer.isBuffer(options.recipient)) {
        recipientPrivateKey = options.recipient;
      } else {
        logger.error("VeritumRetriever.getVeritum(): Invalid param for options.recipient, must be a Buffer containing a private key or an Identity object. Will not attempt to decrypt.");
      }
    }

    // Decompile the Veritum
    const fromChunksOptions: VeritumFromChunksOptions = options?
      {
        ...options,
        // TODO BUGBUG: Try decompilation for every family definition supplied
        family: Array.isArray(options.family) ? options.family[0] : options.family,
        recipientPrivateKey,
      } :
      { recipientPrivateKey }
    ;
    const veritum: Veritum = Veritum.FromChunks(chunks, fromChunksOptions);

    return this.enhanceMetadata(veritum, options) as Veritum|MetadataEnhancedRetrieval<Veritum>;
  }

  // Overloads for getNotifications()
  // Overloads using the `CoreCube` RetrievalFormat:
  // - Auto-resolving relationships, single level
  getNotifications<cubeClass extends CoreCube>(
    keyInput: NotificationKey | string,
    options: GetNotificationsOptions & {
      format: RetrievalFormat.Cube,
      metadata: true,
      resolveRels: true,
    },
  ): AsyncGenerator<ResolveRelsResult<cubeClass>>;
  // - Auto-resolving relationships, recursive
  getNotifications<cubeClass extends CoreCube>(
    keyInput: NotificationKey | string,
    options: GetNotificationsOptions & {
      format: RetrievalFormat.Cube,
      metadata: true,
      resolveRels: 'recursive',
    },
  ): AsyncGenerator<ResolveRelsRecursiveResult<cubeClass>>;
  // - Using metadata, but not auto-resolving relationships
  getNotifications<cubeClass extends CoreCube>(
    keyInput: NotificationKey | string,
    options: GetNotificationsOptions & {
      format: RetrievalFormat.Cube,
      metadata: true,
    },
  ): AsyncGenerator<MetadataEnhancedRetrieval<cubeClass>>;
  // - Plain output, no metadata
  getNotifications<cubeClass extends CoreCube>(
    keyInput: NotificationKey | string,
    options: GetNotificationsOptions & {
      format: RetrievalFormat.Cube,
    },
  ): AsyncGenerator<cubeClass>;
  // Overloads using the `Veritum` RetrievalFormat (default):
  // - Auto-resolving relationships, single level
  getNotifications(
    keyInput: NotificationKey | string,
    options: GetNotificationsOptions & {
      format?: RetrievalFormat.Veritum,
      metadata: true,
      resolveRels: true,
    },
  ): AsyncGenerator<ResolveRelsResult<Veritum>>;
  // - Auto-resolving relationships, recursive
  getNotifications(
    keyInput: NotificationKey | string,
    options: GetNotificationsOptions & {
      format?: RetrievalFormat.Veritum,
      metadata: true,
      resolveRels: 'recursive',
    },
  ): AsyncGenerator<ResolveRelsRecursiveResult<Veritum>>;
  // - Using metadata, but not auto-resolving relationships
  getNotifications(
    keyInput: NotificationKey | string,
    options: GetNotificationsOptions & {
      format?: RetrievalFormat.Veritum,
      metadata: true,
    },
  ): AsyncGenerator<MetadataEnhancedRetrieval<Veritum>>;
  // - Plain output, no metadata
  getNotifications(
    keyInput: NotificationKey | string,
    options: GetNotificationsOptions & {
      format?: RetrievalFormat.Veritum,
    },
  ): AsyncGenerator<Veritum>;
  // - Default overload with no options supplied
  getNotifications(
    keyInput: NotificationKey | string,
  ): AsyncGenerator<Veritum>;

  /**
   * Retrieves all available Verita notifying a given key.
   * Any Veritum can only notify a single key, and is considered a notification
   * Veritum if its first Chunk Cube contains an appropriate NOTIFY field.
   * @returns An AsyncGenerator yielding notification Verita
   */
  // TODO: This method contains lots of async glue code which should be
  //   generalised as a helpers, perhaps even included in mergeAsyncGenerators()
  getNotifications(
    keyInput: NotificationKey | string,
    options: GetNotificationsOptions = {},
  ): AsyncGenerator<CoreVeritable|MetadataEnhancedRetrieval<CoreVeritable>> {
    // Replace an owner with its signal before keeping options across yields.
    if (options.retryUntil) options = { ...options, retryUntil: this.cubeStore.retrievalLifetimes.signalFor(options.retryUntil) };
    return this.getNotificationsInternal(keyInput, options);
  }

  /** Retrieve notifications using a lifetime that does not retain the owner. */
  private async *getNotificationsInternal(keyInput: NotificationKey | string, options: GetNotificationsOptions): AsyncGenerator<CoreVeritable|MetadataEnhancedRetrieval<CoreVeritable>> {
    // set default options
    options.format ??= RetrievalFormat.Veritum;

    // If the user just wants notification Cubes rather than notification
    // Verita, everything that follows below is complete overkill.
    // Rather, let's just redirect the user to CubeRetriever.
    if (options.format === RetrievalFormat.Cube) {
      yield* this.cubeRetriever.getNotifications(keyInput, options);
      return;
    }

    // To retrieve notification Verita, we first must retrieve the notifying
    // root chunk Cubes. This is done using CubeRetriever's getNotifications()
    // method, which is also an AsyncGenerator.
    // As soon as CubeRetriever yields a root chunk for us, we immediately
    // want to retrieve the full notification Veritum, and immediately yield
    // it once it arrives.

    // We'll use a set to store pending retrievals of remaining chunks,
    // which are the retrievals initiated after we received the corresponding
    // root chunks.
    const pending = new Set<Promise<Veritum>>();
    const concurrencyLimit = 10; // TODO parametrise

    // Let this iterator (i.e. this getNotifications() call) own any
    // network requests it started.
    // Closing the iterator shall abort pending requests.
    const closed: AbortController = new AbortController();
    const abortNetworkRequests: AbortSignal = options.retryUntil
      ? combineAbortSignals([closed.signal, this.cubeStore.retrievalLifetimes.signalFor(options.retryUntil), this.abortOnShutdown.signal])
      : undefined;

    // Helper function to wrap a promise so that it resolves to a tuple of
    // [result, originalPromise]. We use this to remove the promise from the
    // pending set once it has been handled (i.e. the Veritum has been yielded).
    const wrapPromise = (p: Promise<Veritum>): Promise<[Veritum, Promise<Veritum>]> =>
      p.then((value) => [value, p] as [Veritum, Promise<Veritum>]);

    // Helper function to yield one notification Veritum as soon as we have it in full.
    async function yieldOne(retriever: VeritumRetriever): Promise<CoreVeritable|MetadataEnhancedRetrieval<CoreVeritable>> {
      // Wait for the fastest promise in the pending set.
      // Wrap each pending promise so that it resolves with a tuple [value, originalPromise].
      const wrappedPromises = Array.from(pending).map(wrapPromise);
      const [value, originalPromise] = await Promise.race(wrappedPromises);
      // Now that we've handled it, remove the promise from the pending set.
      pending.delete(originalPromise);
      return retriever.enhanceMetadata(value, options);
    }

    // Launch Veritum retrievals as we get notifying root chunks.
    try {
      for await (const rootChunk of this.cubeRetriever.getNotifications(keyInput)) {
        // Start retrieving the remaining chunks immediately.
        const task = (async () => {
          const key = await rootChunk.getKey();
          return this.getVeritum(key, { retryUntil: abortNetworkRequests } as GetCubeOptionsT);
        })();
        pending.add(task);

        // Finite retrievals use backpressure; persistent ones must keep scanning
        // because the earliest missing continuations may never arrive.
        // Persistent mode leaves one task per seen root until completion or
        // iterator cancellation, which is needed to avoid blocking later roots.
        if (!abortNetworkRequests && pending.size >= concurrencyLimit) {
          yield await yieldOne(this);
        }
      }

      // Yield any remaining notifications as soon as they complete.
      while (pending.size > 0) {
        yield await yieldOne(this);
      }
    } finally {
      // Before closing the iterator for any reason (i.e. before leaving this function),
      // cancel any remaining network requests.
      // Note: Only persistent reads (i.e. using options.retryUntil) use this signal
      closed.abort();
    }
  }

  // Overloads for subscribeNotifications()
  // Overloads using the `CoreCube` RetrievalFormat:
  // - Auto-resolving relationships, single level
  subscribeNotifications<cubeClass extends CoreCube>(
    keyInput: NotificationKey | string,
    options: GetNotificationsOptions & {
      format: RetrievalFormat.Cube,
      metadata: true,
      resolveRels: true,
    },
  ): CancellableGenerator<ResolveRelsResult<cubeClass>>;
  // - Auto-resolving relationships, recursive
  subscribeNotifications<cubeClass extends CoreCube>(
    keyInput: NotificationKey | string,
    options: GetNotificationsOptions & {
      format: RetrievalFormat.Cube,
      metadata: true,
      resolveRels: 'recursive',
    },
  ): CancellableGenerator<ResolveRelsRecursiveResult<cubeClass>>;
  // - Using metadata, but not auto-resolving relationships
  subscribeNotifications<cubeClass extends CoreCube>(
    keyInput: NotificationKey | string,
    options: GetNotificationsOptions & {
      format: RetrievalFormat.Cube,
      metadata: true,
    },
  ): CancellableGenerator<MetadataEnhancedRetrieval<cubeClass>>;
  // - Plain output, no metadata
  subscribeNotifications<cubeClass extends CoreCube>(
    keyInput: NotificationKey | string,
    options: GetNotificationsOptions & {
      format: RetrievalFormat.Cube,
    },
  ): CancellableGenerator<cubeClass>;
  // Overloads using the `Veritum` RetrievalFormat (default):
  // - Auto-resolving relationships, single level
  subscribeNotifications(
    keyInput: NotificationKey | string,
    options: GetNotificationsOptions & {
      format?: RetrievalFormat.Veritum,
      metadata: true,
      resolveRels: true,
    },
  ): CancellableGenerator<ResolveRelsResult<Veritum>>;
  // - Auto-resolving relationships, recursive
  subscribeNotifications(
    keyInput: NotificationKey | string,
    options: GetNotificationsOptions & {
      format?: RetrievalFormat.Veritum,
      metadata: true,
      resolveRels: 'recursive',
    },
  ): CancellableGenerator<ResolveRelsRecursiveResult<Veritum>>;
  // - Using metadata, but not auto-resolving relationships
  subscribeNotifications(
    keyInput: NotificationKey | string,
    options: GetNotificationsOptions & {
      format?: RetrievalFormat.Veritum,
      metadata: true,
    },
  ): CancellableGenerator<MetadataEnhancedRetrieval<Veritum>>;
  // - Plain output, no metadata
  subscribeNotifications(
    keyInput: NotificationKey | string,
    options: GetNotificationsOptions & {
      format?: RetrievalFormat.Veritum,
    },
  ): CancellableGenerator<Veritum>;
  // - Default overload with no options supplied
  subscribeNotifications(
    keyInput: NotificationKey | string,
  ): CancellableGenerator<Veritum>;

  /**
   * Subscribe to new notifications to a specific recipient key.
   * This will yield newly received notifications as they arrive.
   * Note: This call will *not* yield any notifications already in our local
   *   store. Only newly received notifications will be yielded.
   * To also get existing notifications, use getNotifications() first.
   * @param keyInput - The notification key to subscribe to
   * @param options - Options controlling the format and processing of notifications
   * @returns A CancellableGenerator yielding new notifications
   */
  subscribeNotifications(
    keyInput: NotificationKey | string,
    options: GetNotificationsOptions = {},
  ): CancellableGenerator<CoreVeritable|MetadataEnhancedRetrieval<CoreVeritable>> {
    // set default options
    options.format ??= RetrievalFormat.Veritum;

    // If the user just wants notification Cubes rather than notification
    // Verita, everything that follows below is complete overkill.
    // Rather, let's just redirect the user to CubeRetriever.
    if (options.format === RetrievalFormat.Cube) {
      // Check if the underlying retriever supports subscribeNotifications
      if ('subscribeNotifications' in this.cubeRetriever) {
        return (this.cubeRetriever as any).subscribeNotifications(keyInput, options);
      } else {
        // Return an empty generator if subscriptions aren't supported
        return this.createEmptySubscriptionGenerator();
      }
    }

    // For Veritum format, we need to subscribe to root chunk notifications
    // and convert them to Verita as they arrive
    if ('subscribeNotifications' in this.cubeRetriever) {
      const cubeNotifications = (this.cubeRetriever as any).subscribeNotifications(keyInput);
      // Convert the cube notifications to an async generator that yields Verita
      const veritumGenerator = this.createVeritumSubscriptionGenerator(cubeNotifications, options);
      return veritumGenerator;
    } else {
      // Return an empty generator if subscriptions aren't supported
      return this.createEmptySubscriptionGenerator();
    }
  }


  // Create an empty cancellable generator for when subscriptions aren't supported
  private createEmptySubscriptionGenerator(): CancellableGenerator<CoreVeritable|MetadataEnhancedRetrieval<CoreVeritable>> {
    const generator = this.createEmptySubscriptionGeneratorInternal();

    // Add cancel method to make it properly cancellable
    (generator as any).cancel = () => {
      // Nothing to cancel for an empty generator
    };

    return generator as CancellableGenerator<CoreVeritable|MetadataEnhancedRetrieval<CoreVeritable>>;
  }

  private async *createEmptySubscriptionGeneratorInternal(): AsyncGenerator<CoreVeritable|MetadataEnhancedRetrieval<CoreVeritable>> {
    // Empty generator - never yields anything since there's no subscription capability
    return;
    // This line is unreachable but satisfies TypeScript's requirement for generators
    yield undefined as any;
  }
  private createVeritumSubscriptionGenerator(
    cubeNotifications: CancellableGenerator<CoreCube>,
    options: GetNotificationsOptions,
  ): CancellableGenerator<CoreVeritable|MetadataEnhancedRetrieval<CoreVeritable>> {
    const generator = this.createVeritumSubscriptionGeneratorInternal(cubeNotifications, options);

    // Add cancel method to make it properly cancellable
    (generator as any).cancel = () => {
      cubeNotifications.cancel();
    };

    return generator as CancellableGenerator<CoreVeritable|MetadataEnhancedRetrieval<CoreVeritable>>;
  }

  private async *createVeritumSubscriptionGeneratorInternal(
    cubeNotifications: CancellableGenerator<CoreCube>,
    options: GetNotificationsOptions,
  ): AsyncGenerator<CoreVeritable|MetadataEnhancedRetrieval<CoreVeritable>> {
    try {
      for await (const rootChunk of cubeNotifications) {
        try {
          // Convert the root chunk to a full Veritum
          const key = await rootChunk.getKey();
          const result = await this.getVeritum(key, options as any);

          // The result is already enhanced if metadata was requested
          yield result as CoreVeritable|MetadataEnhancedRetrieval<CoreVeritable>;
        } catch (error) {
          // Log error but continue processing other notifications
          logger.error(`VeritumRetriever.subscribeNotifications(): Error processing notification root chunk: ${error}`);
        }
      }
    } catch (error) {
      logger.error(`VeritumRetriever.subscribeNotifications(): Error in subscription generator: ${error}`);
    }
  }
  //   Maybe we should refactor it into an actual class "ChunkRetriever" or something.
  //   Or maybe we call this idiomatic and leave it as it is? I don't know.
  // TODO: Add an option to limit the maximum number of Continuation chunks.
  //   This is important as applications expecting e.g. 5KB Verita will not
  //   want to inadvertently initiate a 300MB video download just because
  //   of a misplaced (or malicious) reference.
  //   We should probably even set a (rather low) limit as default an print a
  //   warning whenever the application does not provide its own limit.
  /**
   * This is a low level method retrieving a Veritum's chunks without actually
   * reconstructing the Veritum. You will usually want to use getVeritum()
   * instead.
   * @returns An AsyncGenerator yielding chunk Cubes in continuation order.
   */
  getContinuationChunks(
    key: CubeKey | string,
    options: CubeRequestOptions|GetCubeOptionsT = {},  // undefined = will use RequestScheduler's default
  ): AsyncGenerator<Cube, boolean, void> {
    // Keep only the signal while following the continuation chain.
    if (options.retryUntil) options = { ...options, retryUntil: this.cubeStore.retrievalLifetimes.signalFor(options.retryUntil) };
    return this.getContinuationChunksInternal(key, options);
  }

  /** Follow continuation links without retaining the requesting owner. */
  private async *getContinuationChunksInternal(key: CubeKey | string, options: CubeRequestOptions|GetCubeOptionsT): AsyncGenerator<Cube, boolean, void> {
    // Give the whole chain one deadline for ordinary reads.
    // HACKHACK: break through our interfacing to adopt RequestScheduler's
    // timeout if there is one.
    const scheduler: RequestScheduler = this.cubeRetriever['requestScheduler'];
    const timeout: number = options.timeout ?? scheduler?.options.requestTimeout ?? Settings.CUBE_REQUEST_TIMEOUT;
    // Persistent reads replace that deadline with the caller's lifetime and retriever shutdown.
    const deadline: number = options.retryUntil || !timeout ? Infinity : Date.now() + timeout;
    const closed: AbortController = new AbortController();
    const signals: AbortSignal[] = [this.abortOnShutdown.signal, closed.signal];
    if (options.retryUntil) signals.push(this.cubeStore.retrievalLifetimes.signalFor(options.retryUntil));
    else if (timeout > 0) signals.push(AbortSignal.timeout(timeout));
    const signal: AbortSignal = combineAbortSignals(signals);

    // Follow continuation links in their stored order while starting sibling
    // reads as soon as their parent arrives. Track keys before starting reads
    // so cycles and duplicate links cannot create repeated requests.
    const queued: Set<string> = new Set();
    const pending: Promise<Cube>[] = [];
    const enqueue = (next: CubeKey | string): void => {
      const nextKeyString: string = keyVariants(next).keyString;
      if (queued.has(nextKeyString)) return;
      queued.add(nextKeyString);
      // Give each finite read only the chain's remaining budget. A direct
      // CubeStore snapshot stays a one-shot lookup unless retryUntil was asked for.
      const remaining: number = deadline === Infinity ? timeout : Math.max(1, deadline - Date.now());
      pending.push(this.cubeRetriever.getCube<Cube>(next, {
        ...options, timeout: remaining,
        retryUntil: !options.retryUntil && this.cubeRetriever === this.cubeStore ? undefined : signal,
      } as GetCubeOptionsT));
    };

    try {
      // Start at the requested root and walk the growing queue in continuation
      // order. The generator's return value distinguishes a full chain from a
      // missing chunk or an ended lifetime.
      enqueue(key);
      for (const read of pending) {
        const chunk: Cube = await read;
        if (!chunk || signal?.aborted || Date.now() > deadline) return false;
        for (const link of chunk.getRelationships?.(RelationshipType.CONTINUED_IN) ?? []) {
          enqueue(link.remoteKey);
        }
        yield chunk;
      }
      return true;
    } finally {
      // Also detach speculative sibling reads if the consumer breaks early.
      closed.abort();
    }
  }

  private enhanceMetadata(
    veritable:CoreVeritable,
    options: GetVeritumOptions,
  ):CoreVeritable|MetadataEnhancedRetrieval<CoreVeritable> {
    // Shall we enhance the result with metadata?
    if (!options.metadata) return veritable;  // nope, we're good

    // In case we shall resolve recursions, it's us who handles this -- the layers
    // below will not be passed `resolveRels` again
    const avoidDoubleRes = { ...options, resolveRels: false, metadata: false };

    // Determine and prepare output format:
    // - Resolve relationships (single level)
    if (options.resolveRels === true) {
      return resolveRels(
        veritable,
        this.getVeritum.bind(this),
        avoidDoubleRes as ResolveRelsOptions,
      );
    }
    // - Resolve relationships (recursive)
    else if (options.resolveRels === 'recursive') {
      return resolveRelsRecursive(
        veritable,
        this.getVeritum.bind(this),
        avoidDoubleRes as ResolveRelsRecursiveOptions,
      );
    }
    // - None of that? Craft an empty meta data object then I guess.
    else {
      const ret: MetadataEnhancedRetrieval<CoreVeritable> = {
        main: veritable,
        done: Promise.resolve(),
        isDone: true,
      };
      return ret;
    }
  }

  // implement Shuttable
  private _shutdown: boolean = false;
  get shuttingDown(): boolean { return this._shutdown }
  private shutdownPromiseResolve: () => void;
  shutdownPromise: Promise<void> =
    new Promise(resolve => this.shutdownPromiseResolve = resolve);
  shutdown(): Promise<void> {
    this._shutdown = true;
    // Cancel persistent reads owned by this retriever before resolving its
    // shutdown promise.
    this.abortOnShutdown.abort();
    this.shutdownPromiseResolve();
    return this.shutdownPromise;
  }
}
