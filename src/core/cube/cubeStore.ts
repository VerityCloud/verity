// cubeStore.ts
import { ApiMisuseError, Settings } from "../settings";

import { Shuttable } from "../helpers/coreInterfaces";

import { CubeType, CubeKey, CubeFieldType, HasNotify, NotificationKey } from "./coreCube.definitions";
import { CoreCube, coreCubeFamily } from "./coreCube";
import { CubeFamilyDefinition } from "./cubeFields";
import { CubeInfo } from "./cubeInfo";
import { cubeContest, shouldRetainCube, getCurrentEpoch, activateCube } from "./cubeUtil";
import { asCubeKey, keyVariants, asNotificationKey } from "./keyUtil";
import { LevelBackend, Sublevels } from "./levelBackend";
import { autoIncrementPmuc, getNotificationDateKey, getNotificationDifficultyKey } from "./cubeStoreUtil";

import { NetConstants } from "../networking/networkDefinitions";
import { TreeOfWisdom } from "../tow";
import { logger } from "../logger";

import { EventEmitter } from "events";
import { WeakValueMap } from "weakref";
import { Buffer } from "buffer";
import { CubeEmitterEvents, CubeRetrievalInterface, CubeEmitter, CubeIteratorOptions, CubeIteratorOptionsSublevel } from "./cubeRetrieval.definitions";
import type { CubeRetrievalOptions } from "./cubeRetrieval.definitions";
import { CubeWaiters, RetrievalLifetimeRegistry } from "./cubeRetrievalUtil";

// TODO: we need to be able to pin certain cubes
// to prevent them from being pruned. This may be used to preserve cubes
// authored by our local user, for example. Indeed, the social media
// application's Identity implementation relies on having our own posts preserved.

export interface CubeStoreOptions {
  /**
   * Set a custom name for the Cube LevelDB database.
   * On standalone persistant nodes this is the database file name.
   **/
  dbName?: string,

  /**
   * Set a custom database scheme version number for the LevelDB database.
   * This is usually not required, only use if you know what you're doing.
   */
  dbVersion?: number,

  /**
   * If enabled, Cubes will only be kept in memory and will be lost when
   * the node shuts down.
   */
  inMemory?: boolean,

  /**
   * If enabled, CubeStore will keep a WeakRef cache of all CubeInfos it
   * encounters until the garbage collector come to collect them.
   * This saves unnecessary re-instantiation of Cube objects.
   */
  enableCubeCache?: boolean,

  /**
   * If enabled, do not accept or keep old cubes past their scheduled
   * recycling date. (Pruning not fully implemented yet.)
   * @default Settings.CUBE_RETENTION_POLICY
   */
  enableCubeRetentionPolicy?: boolean;

  /**
   * When enabled, uses a Merckle-Patricia-Trie for efficient full node
   * synchronisation. Do not enable for light nodes.
   * @default Settings.TREE_OF_WISDOM
   */
  enableTreeOfWisdom?: boolean;

  /**
   * Minimum hash cash level required to accept a Cube. Used for spam prevention.
   * Set to 0 to disable entirely (not recommended for prod use).
   * @default Settings.REQUIRED_DIFFICULTY
   */
  requiredDifficulty?: number;

  /**
   * This CubeStore's default CubeFamily, defining how Cubes are parsed.
   * @default coreCubeFamily
   *   Defaults to coreCubeFamily, which only parses the core fields and
   *   ignores any payload. You will obviously want to change this for your
   *   application and set it to either cciCubeFamily or your own custom
   *   CubeFamily definition.
   */
  family?: CubeFamilyDefinition|CubeFamilyDefinition[];
}

export interface AddCubeOptions {
  families?: CubeFamilyDefinition[];
  autoIncrementPmuc?: boolean;
}

export class CubeStore extends EventEmitter<CubeEmitterEvents> implements CubeRetrievalInterface, CubeEmitter, Shuttable {
  /** Share retrieval lifetimes between this store and its clients. */
  readonly retrievalLifetimes: RetrievalLifetimeRegistry = new RetrievalLifetimeRegistry();

  readyPromise: Promise<undefined>;

  /**
   * cubesWeakRefCache keeps track of the Cubes that have not been garbage collected yet.
   * This improves performance as we don't have to re-parse Cubes that are still in memory.
   */
  private cubesWeakRefCache: WeakValueMap<string, CubeInfo> | undefined = undefined;

  /** Refers to the persistant cube storage database, if available and enabled */
  private leveldb: LevelBackend = undefined;
  /** The Tree of Wisdom maps cube keys to their hashes. */
  private treeOfWisdom: TreeOfWisdom = undefined;

  // Cache statistics
  private cacheStatistics: {
    hits: number,
    misses: number,
  } = {
    hits: 0,
    misses: 0,
  };

  get cubeStore(): CubeStore { return this }

  constructor(readonly options: CubeStoreOptions) {
    super();
    // set default options if none specified
    this.options.requiredDifficulty ??= Settings.REQUIRED_DIFFICULTY;
    this.options.family ??= coreCubeFamily;
    this.options.enableCubeRetentionPolicy ??= Settings.CUBE_RETENTION_POLICY;
    this.options.inMemory ??= Settings.CUBESTORE_IN_MEMORY;
    this.options.enableCubeCache ??= Settings.CUBE_CACHE;

    // normalise options
    if (!Array.isArray(this.options.family)) this.options.family = [this.options.family];

    // Configure this CubeStore according to the options specified:
    // Do we want to use a Merckle-Patricia-Trie for efficient full node sync?
    if (this.options.enableTreeOfWisdom ?? Settings.TREE_OF_WISDOM) {
      this.treeOfWisdom = new TreeOfWisdom();
    }
    // Increase maximum listeners: one for each peer and a few for ourselves
    this.setMaxListeners(Settings.MAXIMUM_CONNECTIONS * 5);
    // provide a nice await-able promise for when this CubeStore is ready
    this.readyPromise = new Promise((resolve) =>
      this.once("ready", () => {
        resolve(undefined);
      })
    );

    // Keep weak references of all Cubes for caching
    if (this.options.enableCubeCache) {
      this.cubesWeakRefCache = new WeakValueMap(); // in-memory cache
    }

    // The CubeStore is ready when levelDB is ready.
    this.leveldb = new LevelBackend({
      dbName: this.options.dbName ?? Settings.CUBEDB_NAME,
      dbVersion: this.options.dbVersion ?? Settings.CUBEDB_VERSION,
      inMemoryLevelDB: this.options.inMemory,
    });
    Promise.all(
      [this.leveldb.ready]
    ).then(async () => {
      this.pruneCubes(); // not await-ing as pruning is non-essential
      this.emit("ready");
    });
  }

  /**
   * Add a binary Cube to storage.
   * @param parsers defines how this binary Cubes should be parsed.
   * Will use this store's default if not specified, which in turn will use the
   * core-only parsers if you didn't specify anything else on construction.
   * @returns the Cube object that was added to storage, or undefined if it
   *   was not added
   */
  async addCube(cube: Buffer, options?: AddCubeOptions): Promise<CoreCube>;
  /**
   * Add a Cube object to storage.
   * (Note you cannot specify a custom family setting in this variant as the
   * Cube has already been parsed.)
   */
  async addCube(cube: CoreCube, options?: AddCubeOptions): Promise<CoreCube>;

  // TODO (maybe): implement importing CubeInfo directly
  // TODO (someday): Instead of instantiiating a Cube object, we could optionally
  //  instead implement a limited set of checks directly on binary
  //  to alleviate load, especially on full nodes.
  async addCube(
    cube_input: CoreCube | Buffer,
    options: AddCubeOptions = {},
  ): Promise<CoreCube> {
    // Copy input options and set defaults
    options = { ...options };
    options.families ??= this.options.family as CubeFamilyDefinition[];

    try {
      // If this Cube is currently inactive (i.e. only present as a binary blob),
      // activate it now (i.e. instantiate it as a Cube object).
      let cube: CoreCube = undefined;
      if (cube_input instanceof CoreCube) {
        cube = cube_input;
        // set default options based on input type
        options.autoIncrementPmuc ??= true;
      } else if (cube_input instanceof Buffer) {
        cube = activateCube(cube_input, options.families);  // will log info on failure
        // set default options based on input type
        options.autoIncrementPmuc ??= false;
      } else {
        // should never be even possible to happen, and yet, there was this one time when it did
        throw new ApiMisuseError("CubeStore: invalid type supplied to addCube: " + (cube_input as unknown)?.constructor?.name);
      }
      if (cube === undefined) return undefined;  // cannot add this Cube

      // Special pre-processing for PMUCs supplied as active (i.e. Cube objects):
      if (options.autoIncrementPmuc) await autoIncrementPmuc(cube, this);

      // Now create the CubeInfo, which is a meta-object containing some core
      // information about the Cube so we don't have to re-instantiate it all
      // the time.
      // If this is a locally sculpted Cube that has not yet been compiled,
      // this will also compile it.
      const cubeInfo: CubeInfo = await cube.getCubeInfo();

      // If ephemeral Cubes are enabled, ensure we only store recent Cubes.
      if (this.options.enableCubeRetentionPolicy) {
        // cube valid for current epoch?
        const current: boolean = shouldRetainCube(
          cubeInfo.date, cubeInfo.difficulty, getCurrentEpoch());
        if (!current) {
          logger.error(
            `CubeStore: CoreCube is not valid for current epoch, discarding.`
          );
          return undefined;
        }
      }

      if (cube.getDifficulty() < this.options.requiredDifficulty) {
        logger.debug(
          `CubeStore.addCube(): skipping Cube ${cubeInfo.keyString} due to insufficient difficulty`
        );
        return undefined;
      }

      // If we already have a Cube of this key, only accept the new one if it
      // wins a CubeContest™ against the old one
      const storedCube: CubeInfo = await this.getCubeInfo(cubeInfo.key, true);
      if (storedCube !== undefined) {
        if (cubeContest(storedCube, cubeInfo) === storedCube) {
          logger.trace(`CubeStore.addCube(): Keeping stored ${CubeType[storedCube.cubeType]} ${cubeInfo.keyString} over incoming one`);
          return storedCube.getCube(); // TODO: it's completely unnecessary to instantiate the potentially dormant Cube here -- maybe change the addCube() signature once again and not return a Cube object after all?
        } else {
          logger.trace(`CubeStore.addCube(): Replacing stored ${CubeType[storedCube.cubeType]} ${cubeInfo.keyString} with incoming one`);
        }
      }

      // Keep Cube cached in memory until the garbage collector comes for it
      this.cubesWeakRefCache?.set(cubeInfo.keyString, cubeInfo);
      // store Cube
      await this.leveldb.store(Sublevels.CUBES, cubeInfo.key, cubeInfo.binaryCube);
      // add cube to the Tree of Wisdom if enabled
      if (this.treeOfWisdom) {
        let hash: Buffer = await cube.getHash();
        // Truncate hash to 20 bytes, the reasoning is:
        // Our hashes are hardened with a strong hashcash, making attacks much harder.
        // Attacking this (birthday paradox) has a complexity of 2^80, which is not feasible.
        hash = hash.subarray(0, 20);
        this.treeOfWisdom.set(cubeInfo.key.toString("hex"), hash);
      }

      // Handle notifications:
      if (HasNotify[cubeInfo.cubeType]) {
        // If this Cube has a notification field, we need to index it.
        if (storedCube) {
          // There's a couple of special cases if this Cube replaces an older version.
          // Let's fetch both the previous and the current Cube's notifications.
          const previousCube: CoreCube = storedCube.getCube();
          const previousNotification: NotificationKey =
            asNotificationKey(previousCube.getFirstField(CubeFieldType.NOTIFY)?.value);
          const newNotification: NotificationKey =
            asNotificationKey(cube.getFirstField(CubeFieldType.NOTIFY)?.value);
          // - Easy case first: If the updated Cube has a notification but
          //   the previous one didn't, index the new one.
          if (newNotification !== undefined && previousNotification === undefined) {
            await this.addNotification(cube);
          }
          // - If the updated Cube has no notification but the previous one did,
          //   remove the notification from the index.
          if (newNotification === undefined && previousNotification !== undefined) {
            await this.deleteNotification(storedCube);
          }
          // - If the updates Cube has a different notification,
          //   remove the old one and add the new one
          if (newNotification !== previousNotification) {
            await this.deleteNotification(storedCube);
            await this.addNotification(cube);
          }
          // - Only case left is if the updated Cube has the same notification
          //   as the old one, in which case we simply do nothing
        } else {
          // That's the easy case. Index a notification, no previous stuff to deal with.
          await this.addNotification(cube);
         }
      } else {
        // Not a notification Cube, so nothing to index.
        // If there was a previous version and it had a notification, delete it.
        if (storedCube && HasNotify[storedCube.cubeType]) {
          await this.deleteNotification(storedCube);
        }
      }

      // Wake callers only after the Cube is fully stored and indexed.
      this.waiting.get(cubeInfo.keyString)?.finish(cubeInfo);
      // inform our application(s) about the new cube
      try {
        // logger.trace(`CubeStore: Added cube ${cubeInfo.keystring}, emitting cubeAdded`)
        this.emit("cubeAdded", cubeInfo);
      } catch (err) {
        logger.error(
          `CubeStore: While adding Cube ${cubeInfo.keyString
          } a cubeAdded subscriber experienced an error: ${err?.toString() ?? err
          }`
        );
      }

      // All done finally, just return the cube in case anyone cares.
      return cube;
    } catch (err) {
      logger.error(`CubeStore: Error adding cube: ${err?.toString() ?? err}`);
      return undefined;
    }
  }

  /**
   * Whether or not we have a Cube with the given key.
   * NOTE: This method is really just a convenience wrapper around getCubeInfo().
   * Performance-wise, it does not make any difference whether you just check
   * if we have a Cube or if you actually retrieve it:
   * - If we're an in-memory store, we'll just check our Map either way.
   * - If we're a persistent store, we'll have to fetch the Cube from
   *   persistence either way, and as retrieving from disk is the most expensive
   *   part of that we will also want to create a CubeInfo for it and cache it
   *   just in case somebody asks for it again.
   */
  async hasCube(key: CubeKey | string): Promise<boolean> {
    const cubeInfo = await this.getCubeInfo(key, true);
    if (cubeInfo !== undefined) return true;
    else return false;
  }

  /**
   * Get the number of cubes stored in this CubeStore.
   * @deprecated This operation is inefficient -- O(n) -- and should be avoided.
   */
  async getNumberOfStoredCubes(): Promise<number> {
    let count = 0;
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    for await (const key of this.getKeyRange({ limit: Infinity })) count++;
    return count;
  }

  /** Local waiters share one addition listener per key without polling storage. */
  private readonly waiting: Map<string, CubeWaiters> = new Map();

  /**
   * Retrieve the stored CubeInfo. With retryUntil, wait for a future local add.
   * The boolean form is retained for internal calls that suppress read errors.
   */
  getCubeInfo(keyInput: CubeKey | string, options: CubeRetrievalOptions | boolean = false): Promise<CubeInfo> {
    // Keep ordinary reads on the existing one-shot path, including the legacy
    // boolean used by internal callers to suppress storage error logs.
    if (typeof options === 'boolean' || !options.retryUntil) {
      return this.readCubeInfo(keyInput, options === true);
    }

    // Stop immediately when the store is closing or the caller has already
    // ended its interest in this key.
    const signal: AbortSignal = this.retrievalLifetimes.signalFor(options.retryUntil);
    const id: string = keyVariants(keyInput)?.keyString;
    if (!id || this.shuttingDown || signal.aborted) return Promise.resolve(undefined);

    // Share one local waiter list per key and register it before reading. An
    // add that races with the read will therefore wake this caller as well.
    let waiters: CubeWaiters = this.waiting.get(id);
    if (!waiters) {
      waiters = new CubeWaiters((): void => { this.waiting.delete(id); });
      this.waiting.set(id, waiters);
      this.readCubeInfo(keyInput, true).then((info: CubeInfo): void => {
        if (info) waiters.finish(info);
      }, (): void => waiters.finish());
    }
    return waiters.wait(signal);
  }

  /** Read the current value without registering interest in future additions. */
  private async readCubeInfo(keyInput: CubeKey | string, noLogErr: boolean): Promise<CubeInfo> {
    // input normalisation
    const key = keyVariants(keyInput);
    if (key === undefined) return undefined;
    // get from cache if we have it...
    const cached = this.cubesWeakRefCache?.get(key.keyString);
    if (cached?.valid)
    {
      this.cacheStatistics.hits++;
      return cached; // positive cache hit
    }
    else {  // cache miss
      // ...  or fetch from persistence
      this.cacheStatistics.misses++;
      const binaryCube: Buffer = await this.leveldb.get(Sublevels.CUBES, key.binaryKey, noLogErr);
      if (binaryCube !== undefined) {
        try {  // could fail e.g. on invalid binary data
          const cubeInfo = new CubeInfo({
            key: key.binaryKey as CubeKey,
            cube: binaryCube,
            family: this.options.family,
          });
          this.cubesWeakRefCache?.set(key.keyString, cubeInfo); // cache it
          return cubeInfo;
        } catch (err) {
          logger.error(`CubeStore.getCubeInfo(): Could not create CubeInfo for Cube ${key.keyString}: ${err?.toString() ?? err}`);
          return undefined;
        }
      } else {
        return undefined;
      }
    }
  }

  /**
   * Get a Cube from storage. If the cube is currently dormant, it will
   * automatically get reinstantiated for you.
   * @param key Pass the key of the cube you want in either binary or string form
   * @param parsers If the requested Cube is dormant it will need to be
   *        re-parsed. The CubeInfo is supposed to know which parser to use,
   *        but you can override it here if you want.
   */
  getCube<cubeClass extends CoreCube>(
    key: CubeKey | string,
    options: CubeRetrievalOptions = {},
  ): Promise<cubeClass> {
    // Do not retain the owner while waiting for the CubeInfo.
    if (options.retryUntil) options = { ...options, retryUntil: this.retrievalLifetimes.signalFor(options.retryUntil) };
    // Keep CubeInfo lookup and Cube construction under the same caller options
    // so local waiting and record decoding share one retrieval lifetime.
    return this.getCubeInfo(key, options).then((cubeInfo: CubeInfo): cubeClass => cubeInfo?.getCube<cubeClass>(options));
  }

  /**
   * Asynchroneously retrieve multiple succeeding Cube keys.
   * Note that you always need to provide a meaningful option object, as otherwise
   * you will just get the first 1000 Cubes from the database.
   * @param options An object containing filtering and limiting options.
   *   - gt (greater than) or gte (greater than or equal):
   *     Defines at which key to start retrieving.
   *   - lt (less than) or lte (less than or equal):
   *     Defines at which key to stop retrieving.
   *   - limit (number, default: 1000): Limits the number of Cubes retrieved.
   *     Note that in contrast to level's interface we impose a default limit
   *     of 1000 to prevent accidental CubeStore walks, which can be very slow,
   *     completely impractical and block an application for basically forever.
   *   - wraparound: If true, will wrap around to the beginning of the key range
   *     if the end is reached and the limit has not been reached yet.
   *     This only makes sense if you have set a lower bound (gt or gte) and
   *     effectively means that you will first receive all keys matching your
   *     filter and then keys not matching your filter. Note that there is
   *     no further guarantee about the order of keys returned.
   */
  getKeyRange(options?: CubeIteratorOptions & CubeIteratorOptionsSublevel & { asString: true}): AsyncGenerator<string>;
  getKeyRange(options?: CubeIteratorOptions & CubeIteratorOptionsSublevel): AsyncGenerator<CubeKey>;
  async *getKeyRange(
    options?: CubeIteratorOptions & CubeIteratorOptionsSublevel,
  ): AsyncGenerator<CubeKey | string> {
    // create or copy options object
    options = options ? { ...options } : {};
    // set default options
    options.sublevel ??= Sublevels.CUBES;
    options.getRawSublevelKeys ??= false;
    options.limit ??= 1000;

    let first: string = undefined;
    let count: number = 0;

    for await (let key of this.leveldb.getKeyRange(options.sublevel, options)) {
      if (!options.getRawSublevelKeys && options.sublevel !== Sublevels.CUBES) {
        // HACKHACK:
        // Only in the CUBES sublevel ("the main DB") is a key actually a Cube key.
        // All others are just indexing concatenations containing the actual
        // Cube key at the very end.
        key = key.subarray(key.length - NetConstants.CUBE_KEY_SIZE);
      }

      // We will keep track of the first key returned, this is only used
      // in case wraparound is true.
      if (first === undefined) first = keyVariants(key).keyString;
      if (options.asString) {
        yield keyVariants(key).keyString;
      }
      else {
        yield keyVariants(key).binaryKey as CubeKey;
      }
      // Keep track of number of keys returned
      count++;
    }

    if (  // handle wraparound
      options.wraparound &&  // if requested
      (options.limit === undefined || count < options.limit) &&  // if output limit not reached
      // wraparound only makes sense if we filtered anything in the first place
      (options.gt || options.gte) &&
      // forward-iterating wraparound make no sense combined with lower bound
      !options.lt && !options.lte
    ) {
      // If we haven't collected enough keys, wrap around to the beginning
      for await (const key of this.getKeyRange({
        lte: options.gt,  // include everything including just what we skipped before
        lt: options.gte,  // include everything up to but excluding what we started with before
        limit: options.limit - count,
        asString: options.asString,
        wraparound: false,
      })) {
        if (count >= options.limit) break;  // respect limit
        // even on wraparound we don't want to return the same key twice
        // note: this should never happen as the filtering above should
        //       already have taken care of this
        // yield key and keep count
        yield key;
        count++;
      }
    }
  }

  /**
   * Asynchroneously retrieve multiple succeeding CubeInfos.
   * Note that you always need to provide a meaningful option object, as otherwise
   * you will just get the first 1000 Cubes from the database.
   * @param options An object containing filtering and limiting options.
   *   See getKeyRange() for options documentation.
   */
  async *getCubeInfoRange(
    options: CubeIteratorOptions & CubeIteratorOptionsSublevel = {},
  ): AsyncGenerator<CubeInfo> {
    for await (const key of this.getKeyRange(options)) {
      yield await this.getCubeInfo(key);
    }
  }

  async *getCubeInfos(keys: Iterable<CubeKey | string>): AsyncGenerator<CubeInfo> {
    for (const key of keys) yield this.getCubeInfo(key);
  }

  async *getAllCubeInfos(): AsyncGenerator<CubeInfo> {
    for await (const key of this.getKeyRange()) yield this.getCubeInfo(key);
  }

  async getKeyAtPosition(position: number): Promise<CubeKey> {
    const key = await this.leveldb.getKeyAtPosition(Sublevels.CUBES, position)
    if (key)
      return asCubeKey(key);
    else
      return undefined;
  }

  async *getNotificationCubeInfos(recipientKey: Buffer|string): AsyncGenerator<CubeInfo> {
    const recipient: CubeKey = asCubeKey(recipientKey);
    if (!recipient || recipient.length !== NetConstants.NOTIFY_SIZE) {
      logger.error('CubeStore.getNotificationCubeInfos(): Invalid recipient buffer.');
      return;
    }

    // We have CubeStore.NOTIFY_INDEX_PREFIX indices, we iterate the date/timestamp index in this method.
    const maxBuffer = Buffer.alloc(NetConstants.TIMESTAMP_SIZE + NetConstants.CUBE_KEY_SIZE, 0xff);
    const iteratorOptions: CubeIteratorOptions = {
      gte: recipient,
      lte: Buffer.concat([recipient, maxBuffer]) as CubeKey,
    };

    const iterator = this.leveldb.getKeyRange(Sublevels.INDEX_TIME, iteratorOptions);
    for await (const key of iterator) {
        const cKey = asCubeKey(key.slice(recipient.length + NetConstants.TIMESTAMP_SIZE)); // Extract the cube key part, skipping recipient and date
        const cubeInfo = await this.getCubeInfo(cKey);
        if (cubeInfo) {
          yield cubeInfo;
      }
    }
  }

  async *getNotifications(recipientKey: Buffer|string, options?: {}): AsyncGenerator<CoreCube> {
    for await (const cubeInfo of this.getNotificationCubeInfos(recipientKey)) {
      yield cubeInfo.getCube();
    }
  }

  /** @deprecated This method is not efficient -- O(n) */
  async getNumberOfNotificationRecipients(): Promise<number> {
    logger.warn('CubeStore.getNumberOfNotificationRecipients(): This method is deprecated and should be avoided.');
    let count = 0;
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    for await (const key of this.leveldb.getKeyRange(Sublevels.INDEX_TIME, { limit: Infinity })) count++;
    return count;
  }

  async deleteCube(keyInput: CubeKey | string | CubeInfo): Promise<void> {
    // TODO: We currently re-activate the Cube just before deletion
    // just to get any potential notifications. This is not very efficient.
    // It'd make much more sense to parse the binary Cube directly.
    // We could either implement this specifically for this case, or defer
    // till we implement an optimised core-only parser for full nodes.
    let cubeInfo: CubeInfo;
    // normalize input
    if (!(keyInput instanceof CubeInfo)) {
      cubeInfo = await this.getCubeInfo(keyInput);
    }
    // Note: Do not abort if cubeInfo is undefined. This could be caused by
    // a corrupt Cube in store which we still want to delete.
    const key = keyVariants(cubeInfo?.key ?? keyInput as CubeKey);

    // if there are any notifications indexed to this Cube, delete them first
    const recipient: Buffer = cubeInfo?.getCube?.()?.getFirstField?.(
      CubeFieldType.NOTIFY)?.value;
    if (recipient) await this.deleteNotification(cubeInfo);

    // delete Cube from all possible kinds of storage
    this.cubesWeakRefCache?.delete(key.keyString);  // in-memory cache
    this.treeOfWisdom?.delete(key.keyString);  // Merkle-Patricia-Trie
    await this.leveldb?.delete(Sublevels.CUBES, key.binaryKey);  // persistent storage
  }

  async pruneCubes(): Promise<void> {
    // TODO determine if this needs additional tests now that we removed in-memory storage
    if (!this.options.enableCubeRetentionPolicy) return; // feature disabled?
    const currentEpoch = getCurrentEpoch();
    const cubeKeys = [];
    for await (const key of this.getKeyRange({ limit: Infinity })) cubeKeys.push(key); // TODO use async Generator directly instead of copying to Array
    let index = 0;

    // pruning will be performed in batches to prevent main thread lags --
    // prepare batch function
    // maybe TODO: remove batching logic; control is yielded after each key
    //   anyway due to await
    const checkAndPruneCubes = async () => {
      const batchSize = 50;
      for (let i = 0; i < batchSize && index < cubeKeys.length; i++, index++) {
        const key = cubeKeys[index];
        const cubeInfo = await this.getCubeInfo(key);
        if (!cubeInfo) continue;

        if (!shouldRetainCube(cubeInfo.date, cubeInfo.difficulty, currentEpoch)) {
          await this.deleteCube(cubeInfo.keyString);
          logger.trace(`CubeStore.pruneCubes(): Pruned cube ${key}`);
        }
      }

      if (index < cubeKeys.length) {
        setTimeout(checkAndPruneCubes, 0);
      } else {
        logger.info(`Completed pruning process.`);
      }
    };

    await checkAndPruneCubes(); // start pruning
  }

  /**
   * For testing mostly: Returns an awaitable Promise enabling you to wait
   * until a Cube has been added to the store.
   * @param keyInput - The expected Cube's key
   * @returns - A Promise resolving to the expected Cube's CubeInfo once received
   */
  // maybe TODO: add timeout?
  expectCube(key: CubeKey): Promise<CubeInfo> {
    let resolve: (cubeInfo: CubeInfo) => void;
    const eventHandler = (cubeInfo: CubeInfo) => {
      if (cubeInfo.key.equals(key)) {
        this.removeListener('cubeAdded', eventHandler);
        resolve(cubeInfo);
      }
    };
    return new Promise(actualResolve => {
      resolve = actualResolve;
      this.on('cubeAdded', (cubeInfo: CubeInfo) => eventHandler(cubeInfo));
    });
  }

  activateCube(binaryCube: Buffer): CoreCube {
    return activateCube(
      binaryCube,
      // Rationale for cast: Our constructor always normalises
      // this.options.family into a list, even if the user only
      // passed a single family or no family at all.
      this.options.family as Iterable<CubeFamilyDefinition>
    );
  }

  /**
   * Ever feel crushed by the weight of all those Cubes on your shoulders?
   * Fancy a more quiet life without Cubes? wipeAll() is the answer.
   * Handle with care.
   */
  async wipeAll(): Promise<void> {
    // first, wipe the cache
    this.cubesWeakRefCache?.clear();
    // then wipe the notification index so nobody we won't have callers
    // retrieving notification keys and then don't finding the associated Cubes
    await this.leveldb?.wipeAll(Sublevels.INDEX_DIFF);
    await this.leveldb?.wipeAll(Sublevels.INDEX_TIME);
    // finallly, wipe Cube storage
    await this.leveldb?.wipeAll(Sublevels.CUBES);
  }

  private async addNotification(cube: CoreCube): Promise<void> {
    // does this Cube even have a notification field?
    const recipient: Buffer = cube.getFirstField(CubeFieldType.NOTIFY)?.value;
    if (!recipient) return;
    if (Settings.RUNTIME_ASSERTIONS &&
      recipient?.length !== NetConstants.NOTIFY_SIZE) {
      logger.error(`CubeStore.addNotification(): CoreCube ${cube.getKeyStringIfAvailable()} has a notify field of invalid size ${recipient?.length}, should be ${NetConstants.NOTIFY_SIZE}; skipping. This should never happen.`);
      return;
    }

    let dateIndexKey: Buffer = await getNotificationDateKey(cube);
    if(await this.leveldb.get(Sublevels.INDEX_TIME, dateIndexKey, true)) return; // already indexed - levelDB is sequentially consistent
    let difficultyIndexKey: Buffer = await getNotificationDifficultyKey(cube);
    // There may not be a need to await this.
    await this.leveldb.store(Sublevels.INDEX_TIME, dateIndexKey, Buffer.alloc(0));
    await this.leveldb.store(Sublevels.INDEX_DIFF, difficultyIndexKey, Buffer.alloc(0));
    this.emit('notificationAdded', asNotificationKey(recipient), cube);
  }

  private async deleteNotification(cubeInfo: CubeInfo): Promise<void> {
    const cube: CoreCube = cubeInfo.getCube();
    // does this Cube even have a notification field?
    const recipient: Buffer = cube.getFirstField(CubeFieldType.NOTIFY)?.value;
    if (!recipient) return;
    if (Settings.RUNTIME_ASSERTIONS &&
      recipient?.length !== NetConstants.NOTIFY_SIZE) {
      logger.error(`CubeStore.deleteNotification(): CoreCube ${cubeInfo.keyString} has a notify field of invalid size ${recipient?.length}, should be ${NetConstants.NOTIFY_SIZE}; skipping. This should never happen.`);
      return;
    }

    let dateIndexKey: Buffer = await getNotificationDateKey(cube);
    let difficultyIndexKey: Buffer = await getNotificationDifficultyKey(cube);

    // We don't await deletion
    this.leveldb.delete(Sublevels.INDEX_TIME, dateIndexKey);
    this.leveldb.delete(Sublevels.INDEX_DIFF, difficultyIndexKey);
  }

  get getCacheStatistics(): { hits: number, misses: number }
  {
    return this.cacheStatistics;
  }

  // implement Shuttable
  private _shutdown: boolean = false;
  get shuttingDown(): boolean { return this._shutdown }
  private shutdownPromiseResolve: () => void;
  shutdownPromise: Promise<void> =
    new Promise(resolve => this.shutdownPromiseResolve = resolve);
  shutdown(): Promise<void> {
    this._shutdown = true;
    // Local waiters cannot be fulfilled after shutdown, so release them before
    // closing the backing database.
    for (const waiters of this.waiting.values()) waiters.finish();
    Promise.all([
      this.leveldb?.shutdown(Sublevels.CUBES),
      this.leveldb?.shutdown(Sublevels.INDEX_DIFF),
      this.leveldb?.shutdown(Sublevels.INDEX_TIME),
      this.leveldb?.shutdown(Sublevels.BASE_DB),
    ]).then(() => this.shutdownPromiseResolve());
    return this.shutdownPromise;
  }
}
