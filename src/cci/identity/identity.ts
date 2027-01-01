import type { Shuttable } from '../../core/helpers/coreInterfaces';

import { ApiMisuseError, Settings, VerityError } from '../../core/settings';
import { NetConstants } from '../../core/networking/networkDefinitions';

import { unixtime } from '../../core/helpers/misc';
import { eventsToGenerator, mergeAsyncGenerators, resolveAndYield } from '../../core/helpers/asyncGenerators';
import { RecursiveEmitter } from '../../core/helpers/recursiveEmitter';
import { logger } from '../../core/logger';

import { CoreVeritable } from '../../core/cube/coreVeritable.definition';
import { CoreCube } from '../../core/cube/coreCube';
import { asCubeKey, KeyVariants, keyVariants } from '../../core/cube/keyUtil';
import { CubeStore } from '../../core/cube/cubeStore';
import { CubeEmitter, CubeRetrievalInterface } from "../../core/cube/cubeRetrieval.definitions";
import { CubeInfo } from '../../core/cube/cubeInfo';
import { combineAbortSignals } from '../../core/cube/cubeRetrievalUtil';
import { CubeKey, CubeType } from '../../core/cube/coreCube.definitions';
import { CubeRetriever } from '../../core/networking/cubeRetrieval/cubeRetriever';

import { FieldLength, FieldType } from '../cube/cube.definitions';
import { KeyMismatchError, deriveEncryptionKeypair, deriveSigningKeypair } from '../helpers/cryptography';
import { KeyPair } from '../../core/cube/coreCube.definitions';
import { VerityField } from '../cube/verityField';
import { VerityFields, cciPmucFieldDefinition, cciPmucParser } from '../cube/verityFields';
import { Relationship, RelationshipType } from '../cube/relationship';
import { Cube, cciFamily } from '../cube/cube';
import { ensureCci, extensionMuc } from '../cube/cubeUtil';

import { RetrievalFormat } from '../veritum/veritum.definitions';
import { Veritum } from '../veritum/veritum';
import { GetVeritumOptions, VeritumRetrievalInterface } from '../veritum/veritumRetriever';
import { resolveRels, resolveRelsRecursive, ResolveRelsRecursiveResult, ResolveRelsResult } from '../veritum/veritumRetrievalUtil';

import { DEFAULT_IDMUC_APPLICATION_STRING, DEFAULT_IDMUC_CONTEXT_STRING, DEFAULT_IDMUC_ENCRYPTION_CONTEXT_STRING, DEFAULT_IDMUC_ENCRYPTION_KEY_INDEX, DEFAULT_MIN_MUC_REBUILD_DELAY, DEFAULT_SUBSCRIPTION_RECURSION_DEPTH, GetPostsGenerator, GetPostsOptions, GetRecursiveEmitterOptions, IdentityEvents, IdentityLoadOptions, IdentityOptions, IDMUC_MASTERINDEX, PostFormatEventMap, PostInfo, RecursiveRelResolvingGetPostsGenerator, RelResolvingGetPostsGenerator } from './identity.definitions';
import { deriveIdentityMasterKey, deriveIdentityRootCubeKeypair, validateIdentityRoot } from './identityHelpers';
import { IdentityPersistence } from './identityPersistence';
import { AvatarScheme, Avatar, DEFAULT_AVATARSCHEME } from './avatar';
import { IdentityStore } from './identityStore';

import { Buffer } from 'buffer';
import sodium from 'libsodium-wrappers-sumo';
import EventEmitter from 'events';
import * as bip39 from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import { Veritable } from '../cube/veritable.definition';

// TODO: Split out the MUC management code.
//   Much of it (like writing multi-cube long indexes of cube keys) are not even
//   Identity specific and should be exposed as common CCI building blocks.

// TODO: For both post and subscription/recommendation referenced, introduce a
//   parameter governing whether those references should be kept in dedicated,
//   separate extension MUCs or whether they should be piggy-backed on top of posts.
// Partially related TODO:
//   Introduce a parameter governing which data (posts, public subscriptions)
//   is automatically retrieved by the Identity object, and allowing the user
//   to supply limits. Currently, simply constructing an Identity object could
//   potentially lead to *A LOT* of data being retrieved.
//   (This is not so much a problem in a public / hashcash-governed /
//   microblogging-style network where posting stuff is severely limited, but
//   could be a complete showstopper in private networks carrying larger files.)

// TODO: Once we properly merge conflicting remote changes, deleting stuff
//   will be essentially broken. Implement a way to delete stuff without it being
//   synced back from another node.
//   Maybe a Lamport clock? Did I mention that I like Lamport clocks? :)
//   (turns out a simple Lamport clock isn't enough :( )

/**
 * !!! May only be used after awaiting sodium.ready !!!
 * @classdesc An identity describes who a user is.
 * - We could also just call this a "user" or a "profile" maybe.
 * - Identities can be "local" (representing a user of this node) or "remote"
 *   (representing a different user). The only really difference is that we
 *   obviously don't know the private key for remote Identites and therefore
 *   cannot edit them.
 * - An Identity is represented in the core / network as a Mutable User Cube, or MUC.
 *   Therefore, this class is at least partially just an interface to a MUC.
 * - An identity is defined by its key pair, and an identity's key (pair) is
 *   the only part that's immutable.
 * - You should probably never instantiate Identity directly. Instead always call
 *   Identity.retrieve(), which either gets your existing Identity from persistant
 *   storage or creates a new one for you.
 * - Constructing a new identity creates a new cryptographic key pair.
 *
 * To represent a identities for this application, we use MUCs containing these
 * fields.
 *   - USER_NAME (mandatory, only once): Self-explanatory.
 *       UTF-8, maximum 60 bytes by default. Note this might be less than 60 chars.
 *   - RELATES_TO/USER_PROFILEPIC (only once): (TODO rework)
 *       Links to the first cube of a continuation chain containing
 *       this user's profile picture in JPEG format. Maximum size of three
 *       cubes, i.e. just below 3kB.
 *       This is currently UNUSED and NOT IMPLEMENTED.
 *   - RELATES_TO/MYPOST: Links to a post made by this user.
 *       (These posts itself will contain more RELATES_TO/MYPOST fields, building
 *       a kind of linked list of a user's posts.)
 *   - RELATES_TO/SUBSCRIPTION_RECOMMENDATION: Links to another user's MUC which
 *       this user recommends.
 *       (A "recommendation" is a publically visible subscription.)
 *       This is used to build a multi-level web-of-trust. Users can (and are
 *       expected to) only view posts made by their subscribed creators, their
 *       recommended creators, and potentially beyond depending on user settings.
 *       This is to mitigate spam which will be unavoidable due to the
 *       uncensorable nature of Verity.
 *       It also segments our users into distinct filter bubbles which has
 *       proven to be one of the most successful features of all social media :)
 *   - RELATES_TO/SUBSCRIPTION_RECOMMENDATION_INDEX: I kinda sorta lied to you.
 *       We usually don't actually put SUBSCRIPTION_RECOMMENDATIONs directly
 *       into the master Identity MUC. We could, but we won't.
 *       Even for moderately active users they wouldn't fit.
 *       Instead, we create an "extension MUC", which is just another MUC
 *       derived from our key, put the SUBSCRIPTION_RECOMMENDATIONs into the
 *       extension MUC and link the extension MUC here.
 *       Makes much more sense, doesn't it?
 * We don't require fields to be in any particular order above the core lib
 * requirements.
 *
 * TODO: Specify maximums to make sure all of that nicely fits into a single MUC.
 */
export class Identity extends EventEmitter<IdentityEvents> implements CubeEmitter, Shuttable {

  //###
  // #region Static Construction methods
  //###

  /** @static
   * Tries to load an existing Identity from the network or the CubeStore.
   * @returns The requested Identity, or undefined if not found.
   **/
  static async Load(
      retriever: CubeRetrievalInterface<any>,
      options: IdentityLoadOptions,
  ): Promise<Identity> {
    // Normalise input, await dependency
    options = options? { ...options } : {};
    await sodium.ready;
    // If no IdentityStore was supplied, create one
    if (!options.identityStore) options.identityStore = new IdentityStore(retriever);

    // Did we get the master key supplied directly, or shall we reconstruct it
    // through an alternative method?
    if (options.masterKey) {
      options.masterKey = keyVariants(options.masterKey).binaryKey;
    } else {
      if (options.recoveryPhrase) {
        if (!bip39.validateMnemonic(options.recoveryPhrase, wordlist)) {
          logger.error("Identity.Load(): Invalid recovery phrase");
          return undefined;
        }
        options.masterKey = Buffer.from(
          bip39.mnemonicToEntropy(options.recoveryPhrase, wordlist)
        );
      }
      else if (options.username !== undefined && options.password !== undefined) {
        options.masterKey = deriveIdentityMasterKey(
          options.username, options.password,
          options.argonCpuHardness, options.argonMemoryHardness);
      } else {
        logger.error("Identity.Load(): Must either supply masterkey or an alternative retrieval method (e.g. username/password or recovery phrase)");
        return undefined;
      }
      // TODO: add further recovery methods here as we implement them
    }

    // Derive signing key pair
    const keyPair: KeyPair = deriveIdentityRootCubeKeypair(options.masterKey as Buffer, options);

    // Fetch Identity -- either from IdentityStore if already constructed, or
    // reconstruct it from the network
    const identity: Identity =
      await options.identityStore.retrieveIdentity(keyPair.publicKey as CubeKey, options);

    // If the Identity was found, supply the master key
    identity?.supplyMasterKey?.(options.masterKey);

    // Return the retrieved Identity, or undefined if not found
    return identity;
  }

  /** @static Creates a new Identity for a given username and password combination. */
  static async Create(
    cubeStoreOrRetriever: CubeRetrievalInterface<any>,
    username: string,
    password: string,
    options?: IdentityOptions,
  ): Promise<Identity> {
    await sodium.ready;
    const masterKey: Buffer = deriveIdentityMasterKey(
      username, password,
      options?.argonCpuHardness, options?.argonMemoryHardness);
    return Identity.Construct(cubeStoreOrRetriever, masterKey, options);
  }

  /**
   * @static Creates a new passwordless Identity at random
   * !!! May only be called after awaiting sodium.ready !!!
   **/
  static New(
      cubeStoreOrRetriever: CubeRetrievalInterface,
      options: IdentityOptions,
  ): Identity {
    const masterKey: Buffer = Buffer.from(
      sodium.randombytes_buf(sodium.crypto_kdf_KEYBYTES));
    return new Identity(cubeStoreOrRetriever, masterKey, options);
  }

  /**
   * @deprecated Identity.ready should not be awaited in production code, TODO refine API
   * @static Convenient await-able wrapper around the constructor.
   * Depending on whether you provide a key pair or an existing Identity MUC,
   * this will either create a brand new Identity or parse an existing one
   * from the supplied MUC.
   * Usage note: Consider using Identity.retrieve() instead which automatically
   * handles loading existing Identities from local storage.
   * @param [cubeStoreOrRetriever] Please provide your node's CubeStore or
   *        CubeRetriever reference here. This param can be explicitly set to
   *        undefined to run an Identity without CubeStore access; this however
   *        severely limits functionality and is really only useful for unit
   *        testing.
   * @param [mucOrMasterkey] Either a cryptographic key pair to create a new
   *        Identity with or a valid existing Identity MUC.
   *        Exisiting Identities can be loaded this way even if you don't have
   *        the private key; however, they can obviously not be store()d.
   * @param [persistance] If you want to locally store this Identity to disk,
   *        please construct an IdentityPersistance object and supply it here.
   *        Does only make sense for local Identities, i.e. one for which you
   *        have the private key.
   * @param [minMucRebuildDelay] Set this to override the system-defined minimum
   *        time between Identity MUC updates.
   * @param [required_difficulty] Set this to override tbe system-defined
   *        minimum Cube challenge difficulty. For example, you may want to set
   *        this to 0 for testing.
   * !!! Identity may only be constructed after awaiting sodium.ready !!!
   **/
  static async Construct(
    cubeStoreOrRetriever: CubeRetrievalInterface<any>,
    mucOrMasterkey: Cube | Buffer,
    options?: IdentityOptions,
  ): Promise<Identity> {
    await sodium.ready;
    const id = new Identity(cubeStoreOrRetriever, mucOrMasterkey, options);
    // The root is parsed synchronously; referenced Cubes arrive in the background.
    return id;
  }

  /* @static Retrieves all Identity objects stored in persistant storage. */
  static async Retrieve(
    cubeStoreOrRetriever: CubeRetrievalInterface<any>,
    options?: IdentityOptions
  ): Promise<Identity[]> {
    await sodium.ready;
    if (options.identityPersistence === false) {
      logger.info("Identity.Retrieve(): I was called even though identityPersistence is set to false (i.e. explicitly disabled). This makes no sense. I'll return an empty array.");
      return [];
    }
    const persistance: IdentityPersistence =
      options.identityPersistence || await IdentityPersistence.Construct(options);
    const ids: Array<Identity> = await persistance.retrieve(cubeStoreOrRetriever);
    return ids;
  }

  //###
  // #endregion
  // #region Other static methods
  //###

  /**
   * This is a normalisation method converting various ways an Identity might
   * be represented into a key.
   * @param identity - A string or binary Identity key, or the full Identity
   *   object.
   * @returns - A KeyVariants object containing the key in both its binary
   *   and string representations.
   */
  static KeyVariantsOf(identity: Identity|Buffer|string): KeyVariants {
    const keyInput: Buffer|string = (identity instanceof Identity) ?
      identity.key : identity;
    return keyVariants(keyInput);
  }
  static KeyOf(identity: Identity|Buffer|string): Buffer {
    return Identity.KeyVariantsOf(identity)?.binaryKey;
  }
  static KeyStringOf(identity: Identity|Buffer|string): string {
    return Identity.KeyVariantsOf(identity)?.keyString;
  }

  //###
  // #endregion
  // #region Attribute definitions
  //###

  /** @member This Identity's display name */
  name: string = undefined;

  /**
   * This Identity's auto-generated, guaranteed safe-to-show avatar picture.
   * Avatars are an alternative to actual, fully-custom profile pictures
   * which are always available and always guaranteed safe-to-show.
   * Usage note: Calling this.avatar.render() yields a valid image which
   * can directly be used as an img's src.
   */
  private _avatar: Avatar = undefined;
  get avatar(): Avatar { return this._avatar ?? this.defaultAvatar() }
  set avatar(obj: Avatar) { this._avatar = obj }

  /**
   * If this Identity object knows an IdentityPersistant object
   * it can be stored in a local database. If it doesn't... then it can't.
   */
  get persistance(): IdentityPersistence { return this.options.identityPersistence || undefined}

  /**
   * Identity requires CubeStore for loading and parsing Identity extension
   * Cubes as well as storing locally owned Identities.
   * It can, however, also run in "read-only mode" without a CubeStore reference,
   * which is mainly used for testing.
   **/
  readonly cubeStore: CubeStore;
  /**
   * For light nodes, Identity can additionally use a CubeRetriever to help
   * reconstruct Identity data from the network. If this is not required,
   * it will simply work on the local CubeStore instead.
   */
  readonly cubeRetriever: CubeRetrievalInterface<any> = undefined;
  readonly veritumRetriever: VeritumRetrievalInterface<any> = undefined;
  get retriever(): CubeRetrievalInterface {
    return this.veritumRetriever ?? this.cubeRetriever ?? this.cubeStore;
  }

  private _masterKey: Buffer = undefined;
  get masterKey(): Buffer { return this._masterKey }  // maybe TODO: return copy to improve encapsulation?
  private _encryptionPrivateKey: Buffer;
  private _encryptionPublicKey: Buffer;

  /** @member - The MUC in which this Identity information is stored and published */
  private _muc: Cube = undefined;

  /** List of own posts, in undefined order */
  private _posts: Set<string> = new Set();

  /** Backlog of pending post retrievals, with the option to cancel them */
  private readonly postRetrievals: Map<string, AbortController> = new Map();
  /** Post notifications stop when the post is removed or the Identity closes. */
  private readonly postNotifications: Map<string, AbortController> = new Map();

  /** Backlog of pending subscription index retrievals, with the option to cancel them */
  private readonly subscriptionIndexRetrievals: Map<string, AbortController> = new Map();

  /**
   * Subscriptions of other identities which are publicly visible to other users.
   * They are also currently the only available type of subscriptions.
   * TODO: Implement private/"secret" subscriptions, too.
   *       Those will need to be stored in a separate, private, encrypted settings MUC.
   */
  private _publicSubscriptions: Set<string> = new Set();

  private _publicSubscriptionIndices: Array<Cube> = [];
  get publicSubscriptionIndices(): Array<Cube> {
    return this._publicSubscriptionIndices;
  }

  /** @member - Points to first cube in the profile picture continuation chain */
  profilepic: CubeKey = undefined;

  /** When the user tries to rebuild their Identity MUC too often, we'll
   * remember their request in this promise. Any subsequent Identity changes
   * will then be handles in a single rebuild.
   */
  private makeMucPromise: Promise<Cube> = undefined;

  /**
   * For testing only, DO NOT use in production code:
   * Resolves after all advertised posts, recursive post references, and
   * subscription index Cubes have been retrieved and parsed. If a required
   * Cube remains unavailable, this promise can stay pending indefinitely.
   * @deprecated DO NOT await this in production code, it might very well
   *   never resolve!
   **/
  get fullyParsed(): Promise<Identity> { return this._fullyParsed }
  private fullyParsedPromiseResolve: (identity: Identity) => void;
  private _fullyParsed: Promise<Identity> = new Promise<Identity>( resolve => {
    this.fullyParsedPromiseResolve = resolve;
  });

  // The root can be ready while referenced Cubes are still arriving; only
  // fullyParsed waits for those persistent background reads to finish.
  /** True once the root has been parsed and its references registered. */
  private initialParseComplete: boolean = false;
  /** Prevent duplicate resolution when multiple background branches finish. */
  private fullyParsedResolved: boolean = false;

  /** Finish root parsing and resolve full parsing if no references remain. */
  private finishInitialParse(): void {
    this.initialParseComplete = true;
    this.resolveFullyParsedIfReady();
  }

  /** Complete fullyParsed only after root parsing and every active extension wait. */
  private resolveFullyParsedIfReady(): void {
    if (
      !this.initialParseComplete ||
      this.shuttingDown ||
      this.postRetrievals.size > 0 ||
      this.subscriptionIndexRetrievals.size > 0 ||
      this.fullyParsedResolved
    ) return;
    this.fullyParsedResolved = true;
    this.fullyParsedPromiseResolve(this);
  }

  get identityStore(): IdentityStore { return this.options.identityStore }

  //###
  // #endregion
  // #region Constructor and post-construction initialization methods
  //###

  /**
   * This constructor may only be called after awaiting sodium.ready.
   * Consider using Identity.Construct() instead of calling the constructor
   * directly which will take care of everything for you.
   * Identity.Construct() has the exact same signature as this constructor;
   * see there for param documentation.
   */
    constructor(
      cubeStoreOrRetriever: CubeRetrievalInterface<any>|undefined,
      mucOrMasterkey: Cube | Buffer,
      readonly options: IdentityOptions = {},
  ){
    super();
    // Remember my Cube retrieval thingie.
    // It could be a CubeStore, a CubeRetriever, a VeritumRetriever, or any
    // custom class implementing the appropriate interface.
    if (typeof cubeStoreOrRetriever?.['getVeritum'] === 'function') {
      // we have a VeritumRetriever!
      this.veritumRetriever = cubeStoreOrRetriever as VeritumRetrievalInterface<any>;
      this.cubeRetriever = cubeStoreOrRetriever;
      this.cubeStore = cubeStoreOrRetriever.cubeStore;
    } else {
      this.veritumRetriever = undefined;
      this.cubeRetriever = cubeStoreOrRetriever;
      this.cubeStore = cubeStoreOrRetriever?.cubeStore;
    }
    // Adopt or initialise Identity store.
    // Note that we deliberately seed this into the user-supplied options object
    // to encourage IdentityStore sharing between Identities.
    if (options.identityStore === undefined) {
      options.identityStore = new IdentityStore(this.veritumRetriever ?? this.cubeRetriever);
    }
    // Copy options and set defaults
    this.options = { ...options };
    this.options.minMucRebuildDelay ??= DEFAULT_MIN_MUC_REBUILD_DELAY;
    this.options.requiredDifficulty ??= Settings.REQUIRED_DIFFICULTY;
    this.options.idmucContextString ??= DEFAULT_IDMUC_CONTEXT_STRING;
    this.options.idmucApplicationString ??= DEFAULT_IDMUC_APPLICATION_STRING;
    this.options.idmucEncryptionContextString ??= DEFAULT_IDMUC_ENCRYPTION_CONTEXT_STRING;

    // are we loading or creating an Identity?
    if (mucOrMasterkey instanceof CoreCube) {  // checking for the more generic Cube instead of cciCube as this is the more correct branch compared to handling this as a KeyPair (also Cube subclass handling is not completely clean yet throughout our codebase)
      // Parse the root now and allow referenced Cubes to arrive later.
      void this.demarshall(mucOrMasterkey);
      this.finishInitialParse();
    } else {  // create new Identity
      if (Settings.RUNTIME_ASSERTIONS && !(Buffer.isBuffer(mucOrMasterkey))) {
        throw new ApiMisuseError("Identity constructor: Master key must be a NodeJS Buffer (make sure you passed the right argument and no library [e.g. jsdom] has polluted the environment with incompatible types of Buffers)");
      }
      this._masterKey = mucOrMasterkey;
      this._muc = extensionMuc(
        this._masterKey,
        {
          subkeyIndex: IDMUC_MASTERINDEX,
          contextString: this.options.idmucContextString,
        }
      );
      this.deriveEncryptionKeys();  // must be called after MUC creation as it sets a MUC field
      this.finishInitialParse();
    }

    // Subscribe to remote Identity updates (i.e. same user using multiple devices)
    if (!(options?.subscribeRemoteChanges === false)) {  // unless explicitly opted out
      // TODO: We should probably just require subscribeCube() in
      //   CubeRetrievalInterface, including an option to yield the current
      //   version
      // listen for root Cube updates
      if (this.cubeStore) {
        // process incoming changes; this should always work unless this
        // Identity has been constructed without any Cube storage access
        // whatsoever
        this.cubeStore?.on?.("cubeAdded", this.mergeRemoteChanges);
      }
      if ((this.cubeRetriever as CubeRetriever)?.requestScheduler) {
        // network-subscribe to remote changes
        (this.cubeRetriever as CubeRetriever).requestScheduler.subscribeCube(this.key);
        // re-retrieve root Cube to ensure we're on the current version
        (this.cubeRetriever as CubeRetriever).requestScheduler.requestCube(this.key);
      }
    }

    // ensure we are present in the IdentityStore
    const added: boolean = options.identityStore.addIdentity(this);
    if (!added) {
      logger.warn(`Identity constructor ${this.keyString}: Conflicting Identity of same key already present in IdentityStore. This is most likely a bug in application code; please check your Identity management.`);
    }
  }

  /**
   * Suppose you learn an existing Identity's master key... somehow...
   * Use this method to supply them it :)
   * @throws KeyMismatchError - If supplied master key does not match this Identity's key
   *   (which is supposed to have been derived from the master key).
   */
  supplyMasterKey(masterKey: Buffer) {
    this._masterKey = masterKey;
    this.deriveEncryptionKeys(true);  // will throw on key mismatch
    this.deriveSigningKeys(true);  // will throw on key mismatch
  }

  //###
  // #endregion
  // #region Key-related getters
  //###

  get privateKey(): Buffer { return this._muc?.privateKey; }
  get publicKey(): Buffer { return this._muc?.publicKey; }
  // Note that there are no public setters for keys:
  // Setting new keys is equivalent to creating a new Identity
  // (yes, I know you can reset the keys by going directly to the MUC,
  // just be nice and don't do it)
  private set privateKey(val: Buffer) { this._muc.privateKey = val }
  private set publicKey(val: Buffer) { this._muc.publicKey = val }

  get encryptionPrivateKey(): Buffer { return this._encryptionPrivateKey }
  get encryptionPublicKey(): Buffer { return this._encryptionPublicKey }

  /**
   * @member Get this Identity's key, which equals its MUC's cube key,
   * which is its cryptographic public key.
   * (Yes, I know this is functionally identical with publicKey(), but it's
   * about the semantics :-P )
  */
  get key(): CubeKey { return this._muc?.publicKey as CubeKey; }
  get keyString(): string { return this._muc?.publicKey?.toString('hex') }

  get recoveryPhrase(): string {
    if (!this.masterKey) return undefined;
    const phrase: string = bip39.entropyToMnemonic(this.masterKey, wordlist);
    return phrase;
  }

  get muc(): Cube { return this._muc; }

  //###
  // #endregion
  // #region Post and subscription managment
  //###

  /** Stores a new cube key a the the beginning of my post list */
  addPost(keyInput: CubeKey | string): boolean {
    const key = keyVariants(keyInput);  // normalise input
    // maybe TODO optimise: remove unnecessary conversion to binary in case
    //   of string input
    // sanity check
    if (key?.binaryKey?.length != NetConstants.CUBE_KEY_SIZE) return false;

    // everything looks good, let's remember this post
    this._posts.add(key.keyString);

    // emit events
    this.emitPostKeyAdded(asCubeKey(key.binaryKey));
    this.emitCubeAdded(asCubeKey(key.binaryKey));
    this.emitPostAdded(asCubeKey(key.binaryKey));
    return true;
  }

  /** Removes a cube key from my post list */
  removePost(keyInput: CubeKey | string) {
    const key = keyVariants(keyInput);
    this._posts.delete(key.keyString);

    // Removing a post also ends any outstanding attempt to discover its
    // descendants; the Identity itself can remain active.
    this.postNotifications.get(key.keyString)?.abort();
    this.postNotifications.delete(key.keyString);
    this.postRetrievals.get(key.keyString)?.abort();
    this.postRetrievals.delete(key.keyString);
    this.resolveFullyParsedIfReady();
  }

  addPublicSubscription(remoteIdentity: CubeKey | string | Identity): Promise<void> {
    const key: string = Identity.KeyStringOf(remoteIdentity);
    if (key) {
      if (!this._publicSubscriptions.has(key)) {
        this._publicSubscriptions.add(key);
        // emit events
        this.emitCubeAdded(key);
        this.emit("subscriptionAdded", key);

        // TODO: ensure that any existing RecursiveEmitters as well as any
        //   getPosts() generators are updated to emit/yield from the new sub
      }
      return Promise.resolve();
    } else {
      logger.warn("Identity: Ignoring subscription request to something that does not at all look like a CubeKey");
      return Promise.resolve();
    }
  }

  removePublicSubscription(remoteIdentity: CubeKey | string | Identity) {
    const key: string = Identity.KeyStringOf(remoteIdentity);
    if (key) {
      this._publicSubscriptions.delete(key);
      this.emit("subscriptionRemoved", key);
    } else {
      logger.warn("Identity: Ignoring unsubscription request to something that does not at all look like a CubeKey");
    }
  }

  /**
   * When using distributed inline post reference storage (i.e. storing previous
   * post references with every new post rather than in a separate data structure,
   * which is the only currently supported mode),
   * this will enrich a given post with referrences to previous posts.
   * Note that this method is *not* idempotent; on each call, it will add at
   * least the minimum amount of post references as configured in MIN_POST_REFS.
   * @param post
   */
  enrichPostWithReferences(post: Veritable): void {

  }



  //###
  // #endregion
  // #region Post/Subscription/Cube getters, Generators and Emission
  //###

  /**
   * @yields The keys of all of this user's posts as binary keys.
   * Note that this is a synchroneous method and there is no recursion option.
   */
  *getPostKeys(): Iterable<CubeKey> {
    for (const key of this._posts) yield asCubeKey(key);
  }

  /**
   * @returns The keys of all of this user's posts as hex strings.
   * Note that this is a synchroneous method and there is no recursion option.
   */
  getPostKeyStrings(): Iterable<string> { return this._posts.values() }

  /** @returns The number of this user's posts */
  getPostCount(): number { return this._posts.size }

  /** @returns Whether or not this user has a post by this key */
  hasPost(keyInput: CubeKey | string): boolean {
    return this._posts.has(keyVariants(keyInput).keyString);
  }

  /** @deprecated */
  async *getPostCubeInfos(): AsyncGenerator<CubeInfo, void, undefined> {
    const promises: Promise<CubeInfo>[] = [];
    for (const post of this.getPostKeyStrings()) {
      promises.push(this.cubeRetriever.getCubeInfo(post));
    }
    yield *resolveAndYield(promises);
  }

  getPosts(options: GetPostsOptions & { format: RetrievalFormat.Veritum, metadata: true, resolveRels: true }): RelResolvingGetPostsGenerator<Veritum>;
  getPosts(options: GetPostsOptions & { format: RetrievalFormat.Cube, metadata: true, resolveRels: true} ): RelResolvingGetPostsGenerator<CoreCube>;
  getPosts(options: GetPostsOptions & { format: RetrievalFormat.Veritum, metadata: true, resolveRels: 'recursive' }): RecursiveRelResolvingGetPostsGenerator<Veritum>;
  getPosts(options: GetPostsOptions & { format: RetrievalFormat.Cube, metadata: true, resolveRels: 'recursive'} ): RecursiveRelResolvingGetPostsGenerator<CoreCube>;
  getPosts(options: GetPostsOptions & { format: RetrievalFormat.Veritum, metadata: true }): GetPostsGenerator<PostInfo<Veritum>>;
  getPosts(options: GetPostsOptions & { format: RetrievalFormat.Cube, metadata: true} ): GetPostsGenerator<PostInfo<CoreCube>>;
  getPosts(options: GetPostsOptions & { format: RetrievalFormat.Veritum, metadata?: false} ): GetPostsGenerator<Veritum>;
  getPosts(options: GetPostsOptions & { format: RetrievalFormat.Cube, metadata?: false} ): GetPostsGenerator<CoreCube>;
  getPosts(options?: GetPostsOptions): GetPostsGenerator<Veritum>;
  getPosts(
    options: GetPostsOptions = {},
  ): GetPostsGenerator<CoreCube|Veritum|PostInfo<CoreCube|Veritum>> {
    // set default options
    options.format ??= this.veritumRetriever? RetrievalFormat.Veritum: RetrievalFormat.Cube;
    options.subscriptionDepth ??= 0;

    // Prepare output partials:
    // - a list of post generators
    const generators: AsyncGenerator<CoreCube|Veritum|PostInfo<CoreCube|Veritum>>[] = [];
    // - and a counter to keep track of how many of those represent Generators
    //   yielding already-existing posts,
    //   rather than subscribe-mode generators anticipating future posts.
    let existingPostGens = 0;

    // In case of subscription mode, define a cancellation func
    // which will be called when our client cancels us;
    // in this case we need to stop our internal endless operations.
    let cancelSubscriptionMode: (() => void) | undefined;

    // check if we even have the means to fulfil this request
    if (this.cubeStore === undefined) {
      logger.error(`Identity ${this.keyString} getPosts(): This Identity was created without CubeStore or CubeRetriever access; cannot fulfil request.`);
    }
    else if (options.format === RetrievalFormat.Veritum && this.veritumRetriever === undefined) {
      logger.error(`Identity ${this.keyString} getPosts(): Requested posts to be retrieved as Verita, but this Identity was created without a VeritumRetriever reference; cannot fulfil request.`);
    }
    else if (options.resolveRels && this.veritumRetriever === undefined) {
      logger.error(`Identity ${this.keyString} getPosts(): Requested posts to be enhanced with auto-resolved relationships, but this Identity was created without a VeritumRetriever reference; cannot fulfil request.`);
    } else {
      // Yes, this should work (i.e. not an invalid combination of options)

      // Avoid ping-ponging recursion by keeping track of already visited IDs
      options.recursionExclude ??= new Set();
      if (options.recursionExclude.has(this.keyString)) return;
      else options.recursionExclude.add(this.keyString);

      // Get all my posts (as retrieval promises)
      const minePromises: Promise<CoreCube|Veritum|PostInfo<CoreCube|Veritum>>[] = [];
      // TODO BUGBUG FIXME: metadata resolution only works with a VeritumRetriever, not with a CubeRetriever
      const retrievalFn: (key: CubeKey|string, options: GetVeritumOptions) => Promise<CoreCube|Veritum|PostInfo<CoreCube|Veritum>> =
        options.format === RetrievalFormat.Veritum
          ? this.veritumRetriever.getVeritum.bind(this.veritumRetriever)
          : this.retriever.getCube.bind(this.cubeRetriever);
      for (const post of this.getPostKeyStrings()) {
        const promise: Promise<CoreCube|Veritum|PostInfo<CoreCube|Veritum>> =
          retrievalFn(post, { ...options, recipient: this });
        if (promise !== undefined) {
          if (options.metadata) {
            minePromises.push(promise.then(struct => {
              if ((struct as PostInfo<any>)?.main === undefined) return undefined;
              else {
                (struct as PostInfo<any>).author = this;
                return struct;
              }
            }));
          } else {
            minePromises.push(promise);
          }
        }
      }
      // Prepare Generator for my posts
      generators.push(resolveAndYield(minePromises));
      existingPostGens++;

      // Prepare Generators for my subscription's posts
      if (options.subscriptionDepth > 0) {
        for (const subKey of this.getPublicSubscriptionStrings()) {
          const subGen = this.getPublicSubscriptionPosts(subKey, {
            ...options,
            subscriptionDepth: options.subscriptionDepth - 1,
            subscribe: false,  // subscription mode is always handled through events
          });
          generators.push(subGen);
          existingPostGens++;
        }
      }

      // In subscription mode, our generator keeps going endlessly
      // and yields new data as it arrives.
      if (options.subscribe) {
        // Spawn an appropriate event emitter
        const emitter = this.getRecursiveEmitter({
          event: PostFormatEventMap[options.format],
          depth: options.subscriptionDepth,
        });
        // Will we need to pre-process those events before yielding?
        let transform: (postInfo: PostInfo<any>) => any = undefined;
        if (!options.metadata) {
        // In case raw post output (i.e. no PostInfo) is requested, prepare a
        // stub to un-wrap the post from the PostInfo object.
          transform = (postInfo: PostInfo<any>) => postInfo.main;
        } else if (options.resolveRels === true) {
          // Did the caller wanted inter-Veritum relations resolved (single layer)?
          transform = (postInfo: PostInfo<any>) => {
            const ret = resolveRels(
              postInfo.main,
              retrievalFn as (key: CubeKey, options: GetVeritumOptions|Object) => Promise<CoreVeritable>,
              { ...options },
            ) as ResolveRelsResult & PostInfo<CoreVeritable>;
            // Merge native PostInfo data (i.e. authorship) back in
            ret.author = postInfo.author;
            return ret;
          }
        } else if (options.resolveRels === 'recursive') {
          // Did the caller wanted inter-Veritum relations resolved recursively?
          transform = (postInfo: PostInfo<any>) => {
            const ret = resolveRelsRecursive(
              postInfo.main,
              retrievalFn as (key: CubeKey, options: GetVeritumOptions|Object) => Promise<CoreVeritable>,
              { ...options },
            ) as ResolveRelsRecursiveResult & PostInfo<CoreVeritable>;
            // Merge native PostInfo data (i.e. authorship) back in
            ret.author = postInfo.author;
            return ret;
          }
        }
        // Adapt the event emitter into an AsyncGenerator
        const subGen =
          eventsToGenerator(
            [{
              emitter: emitter,
              event: PostFormatEventMap[options.format],
            }], { transform },
        );
        generators.push(subGen);
        // Keep cancellation attached to both the event stream and the
        // recursive emitter that supplies it.
        cancelSubscriptionMode = (): void => {
          subGen.cancel();
          void emitter.shutdown();
        };
      }
    }

    // Merge all those generators
    const ret: GetPostsGenerator<CoreCube|Veritum|PostInfo<CoreCube|Veritum>> =
      mergeAsyncGenerators(...generators);
    const cancelMerged: () => void = ret.cancel;
    ret.cancel = (): void => {
      cancelSubscriptionMode?.();
      cancelMerged();
    };

    // For subscription mode, let the caller know when we're done yielding
    // existing posts.
    ret.existingYielded = Promise.all(
      ret.completions.slice(0, existingPostGens)).then();

    return ret;
  }

  /**
   * @yields The keys of all other Identities this user has publically
   * subscribed, as binary keys.
   * Note that this is a synchroneous method and there is no recursion option.
   **/
  *getPublicSubscriptionKeys(): Iterable<CubeKey> {
    for (const key of this._publicSubscriptions) yield asCubeKey(key);
  }

  /**
   * @returns The keys of all other Identities this user has publically
   * subscribed, as hex strings.
   * Note that this is a synchroneous method and there is no recursion option.
   **/
  getPublicSubscriptionStrings(): Iterable<string> {
    return this._publicSubscriptions.values()
  }

  /** @returns The amount of other Identities this user has publically subscribed. */
  getPublicSubscriptionCount(): number { return this._publicSubscriptions.size }

  /** @returns Whether or not this user has publically subscribed that other Identity */
  hasPublicSubscription(other: CubeKey | string | Identity): boolean {
    return this._publicSubscriptions.has(Identity.KeyStringOf(other));
  }

  /** @yields CubeInfo objects for all of this user's public subscriptions. */
  async *getPublicSubscriptionCubeInfos(): AsyncGenerator<CubeInfo, void, undefined> {
    const promises: Promise<CubeInfo>[] = [];
    for (const sub of this.getPublicSubscriptionStrings()) {
      promises.push(this.cubeRetriever.getCubeInfo(sub));
    }
    yield *resolveAndYield(promises);
  }

  /** @yields Identity objects for all of this user's public subscriptions */
  async *getPublicSubscriptionIdentities(): AsyncGenerator<Identity> {
    // An Identity may rely on a separately supplied IdentityStore to retrieve subscriptions.
    const cubeStore: CubeStore = this.cubeStore ?? this.identityStore?.cubeStore;
    if (!cubeStore) return;

    // Request all subscriptions together so an unavailable Identity cannot
    // hold up other subscriptions that are already available.
    const controller: AbortController = new AbortController();
    const lifetime: AbortSignal = combineAbortSignals([controller.signal, cubeStore.retrievalLifetimes.signalFor(this.shutdownPromise)]);
    const retrievals: Promise<Identity>[] = Array.from(this.getPublicSubscriptionStrings(),
      (sub: string): Promise<Identity> => this.identityStore.retrieveIdentity(sub, { retryUntil: lifetime }));

    // Yield each Identity as it arrives and release outstanding lookups when
    // the consumer stops reading.
    try {
      yield* resolveAndYield(retrievals);
    } finally {
      controller.abort();
    }
  }
  // Alias to satisfy the RecursiveEmitterConstituent interface
  getSubemitters = this.getPublicSubscriptionIdentities;

  /**
   * @returns An Identity object for the specified subscribed user
   * Note that this actually also works for non-subscribed users;
   * Note that the returned Identity is no necessarily fully ready yet;
   * caller should await the returned Identity's ready promise if required.
   **/
  getPublicSubscriptionIdentity(keyInput: CubeKey|string): Promise<Identity> {
    return this.identityStore.retrieveIdentity(keyInput, {
      retryUntil: this.shutdownPromise,
    });
  }

  getPublicSubscriptionPosts(keyInput: CubeKey|string, options: { format: RetrievalFormat.Veritum, postInfo: true, subscribe?: boolean } ): AsyncGenerator<PostInfo<Veritum>>;
  getPublicSubscriptionPosts(keyInput: CubeKey|string, options: { format: RetrievalFormat.Cube, postInfo: true, subscribe?: boolean } ): AsyncGenerator<PostInfo<CoreCube>>;
  getPublicSubscriptionPosts(keyInput: CubeKey|string, options: { format: RetrievalFormat.Veritum, postInfo?: false, subscribe?: boolean } ): AsyncGenerator<Veritum>;
  getPublicSubscriptionPosts(keyInput: CubeKey|string, options: { format: RetrievalFormat.Cube, postInfo?: false, subscribe?: boolean } ): AsyncGenerator<CoreCube>;
  /**
   * Retrieves the posts by a specific subscribed Identity.
   * Note that this actually also works for non-subscribed users.
   */
  getPublicSubscriptionPosts(keyInput: CubeKey|string, options?: GetPostsOptions): AsyncGenerator<CoreCube|Veritum|PostInfo<CoreCube|Veritum>>;
  async *getPublicSubscriptionPosts(keyInput: CubeKey|string, options?: GetPostsOptions): AsyncGenerator<CoreCube|Veritum|PostInfo<CoreCube|Veritum>> {
    const identity: Identity = await this.getPublicSubscriptionIdentity(keyInput);
    if (identity !== undefined) {
      const gen = identity.getPosts(options);
      if (gen) yield* gen;
    }
  }


  /**
   * Persuant to the CubeEmitter interface, this Generator yields CubeInfos
   * for all events that we either have or would have emitted "cubeAdded" for.
   * Those include:
   *  - this Identity's MUC
   *  - all of this Identity's posts
   *  - all of this Identity's subscriptions
   *  - once setSubscriptionRecursion() has been called:
   *    - all of our subscribed Identity's posts
   *    - all of our subscribed Identity's subscriptions
   *    - and if setSubscriptionRecursion() was called with a depth > 1, the
   *      same for all of our indirect subscriptions up to the specified depth
   */
  async *getAllCubeInfos(
    subscriptionRecursionDepth: number = 0,
    exclude: Set<string> = new Set(),
  ): AsyncGenerator<CubeInfo> {
    // Avoid ping-ponging recursion by keeping track of already visited IDs
    if (exclude.has(this.keyString)) return;
    else exclude.add(this.keyString);

    // yield myself
    yield this.muc.getCubeInfo();

    // will also yield:
    // - my posts
    const posts: AsyncGenerator<CubeInfo> = this.getPostCubeInfos();
    // - my subscriptions
    // maybe TODO avoid double fetch (CubeInfos here, Identites below)?
    const subs: AsyncGenerator<CubeInfo> = this.getPublicSubscriptionCubeInfos();
    // - recurse through my subscriptions
    const rGens: AsyncGenerator<CubeInfo>[] = [];
    if (subscriptionRecursionDepth > 0) {
      for await (const sub of this.getPublicSubscriptionIdentities()) {
        rGens.push(sub.getAllCubeInfos(subscriptionRecursionDepth - 1, exclude));
      }
    }
    const ret: AsyncGenerator<CubeInfo> = mergeAsyncGenerators(posts, subs, ...rGens);
    yield* ret;
  }

  /**
   * Returns a recursive emitter that will re-emit events from this Identity
   * as well as any of this Identity's subscriptions.
   * By default, it will emit posts through the postAdded event.
   */
  getRecursiveEmitter(options: GetRecursiveEmitterOptions = {}): RecursiveEmitter {
    // set default options
    options.depth ??= DEFAULT_SUBSCRIPTION_RECURSION_DEPTH;
    options.event ??= 'postAdded';

    return new RecursiveEmitter(
      [{emitter: this, event: options.event}],
      { depth: options.depth },
    );
  }

  //###
  // #endregion
  // #region Marshalling and Demarshalling (public)
  //###

  /**
   * Save this Identity locally by storing it in the local database
   * and publish it by inserting it into the CubeStore.
   * (You could also provide a private cubeStore instead, but why should you?)
   */
  // TODO guard this against double access similar to makeMUC() now that compilation
  //   is triggered here rather than there
  async store():Promise<Cube>{
    // sanity checks
    if (this.cubeStore === undefined) {
      throw new VerityError("Identity.store(): This Identity is running in read-only mode (i.e. does not have a CubeStore reference), thus store() is not possible.");
    }
    if (!this.privateKey || !this.masterKey) {
      throw new VerityError("Identity.store(): Cannot store an Identity whose private and master key I don't have");
    }
    logger.trace("Identity: Storing identity " + (this.name ?? this.keyString));
    const muc = await this.marshall();
    for (const extensionMuc of this.publicSubscriptionIndices) {
      await this.cubeStore.addCube(extensionMuc);
    }
    await this.cubeStore.addCube(muc);
    if (this.persistance) {
      await this.persistance.store(this);
    }
    return muc;
  }

  /**
  * Compiles this Identity into a PMUC for publishing.
  * Make sure to call this after changes have been performed so they
  * will be visible to other users, and make sure to only call it once *all*
  * changes have been performed to avoid spamming multiple MUC versions
  * (and having to compute hashcash for all of them).
  */
  async marshall(): Promise<Cube> {
    // Pre-run check:
    // Is there already a PMUC compilation in progress?
    // If so, do not start a competing process but just return their promise.
    let makeMucPromiseResolve: Function;
    if (this.makeMucPromise) {
      return this.makeMucPromise;
    }
    else {
      // Register our run so there to prevent later concurrent attempts
      this.makeMucPromise = new Promise(function(resolve){
        makeMucPromiseResolve = resolve;
      });
    }

    // Make sure we don't rebuild our root PMUC too often. This is to limit spam,
    // reduce local hash cash load.
    const earliestAllowed: number = this.muc.getDate() + this.options.minMucRebuildDelay;
    if (unixtime() < earliestAllowed) {
      const waitFor = earliestAllowed - (Math.floor(Date.now() / 1000));
      await new Promise(resolve => setTimeout(resolve, waitFor*1000));
    }

    const initialFields: VerityField[] = [];
    // Write notification key if requested
    if (this.options.idmucNotificationKey?.length === NetConstants.NOTIFY_SIZE) {
      initialFields.push(VerityField.Notify(this.options.idmucNotificationKey));
    }

    // Include application header if requested
    if (this.options.idmucApplicationString) {
      initialFields.push(
        VerityField.Application(this.options.idmucApplicationString));
    }

    // Write username
    if (this.name) {
      initialFields.push(VerityField.Username(this.name));
    }

    // Write encryption public key
    if (this.encryptionPublicKey) {
      initialFields.push(VerityField.CryptoPubkey(this.encryptionPublicKey));
    }

    // Write avatar string
    if (this._avatar !== undefined &&
        this.avatar.scheme != AvatarScheme.UNKNOWN &&
        !(this._avatar.equals(this.defaultAvatar()))) {
          initialFields.push(this.avatar.toField());
    }

    // Write profile picture reference
    if (this.profilepic) {
      initialFields.push(VerityField.RelatesTo(
        new Relationship(RelationshipType.ILLUSTRATION, this.profilepic)
      ));
    }

    // Write subscription recommendations
    // (these will be in their own sub-PMUCs and we'll reference the first one
    // of those here)
    this.marshallPublicSubscriptions();
    if (this.publicSubscriptionIndices.length) {  // any subs at all?
      initialFields.push(VerityField.RelatesTo(
        new Relationship(RelationshipType.SUBSCRIPTION_RECOMMENDATION_INDEX,
          this.publicSubscriptionIndices[0].getKeyIfAvailable())));
          // note: key is always available as this is a MUC
    }

    const newPmuc: Cube = Cube.Create({
      cubeType: CubeType.PMUC,
      publicKey: this.publicKey,
      privateKey: this._muc.privateKey,
      fields: initialFields,
      requiredDifficulty: this.options.requiredDifficulty
    });

    // Write my post references, as many as will fit into the PMUC.
    // Note: We currently just include our newest post here, and then include
    // reference to older posts within our new posts themselves.
    // We might need to change that again as it basically precludes us from ever
    // de-referencing ("deleting") as post.
    // TODO BUGBUG: This assumes that posts themselves take care of inserting
    //   older post references, which no CCI layer primitive currently provides;
    //   only the ZW app layer makePost() does this!
    // TODO: get rid of intermediate Array
    // TODO: find a smarter way to determine reference order than local insertion
    //   order, as local insertion order is not guaranteed to be stable when it
    //   has itself been restored from a PMUC.
    const newestPostsFirst: string[] = Array.from(this.getPostKeyStrings()).reverse();
    newPmuc.fields.insertTillFull(VerityField.FromRelationships(
      Relationship.fromKeys(RelationshipType.MYPOST, newestPostsFirst)));

    this.emitCubeAdded(newPmuc);
    this._muc = newPmuc;

    makeMucPromiseResolve(newPmuc);
    this.makeMucPromise = undefined;  // all done, no more open promises!
    return newPmuc;
  }

  //###
  // #endregion
  // #region Misc public methods
  //###

  /**
   * Returns this Identity's default Avatar, i.e. the one used as long as
   * the user didn't choose one. It's based on this Identity's public key.
   */
  defaultAvatar(): Avatar {
    const def = new Avatar(this.publicKey, DEFAULT_AVATARSCHEME);
    return def;
  }

  // implement Shuttable
  private _shutdown: boolean = false;
  get shuttingDown(): boolean { return this._shutdown }
  private shutdownPromiseResolve: () => void;
  shutdownPromise: Promise<void> =
    new Promise(resolve => this.shutdownPromiseResolve = resolve);

  shutdown(): Promise<void> {
    // mark myself as shutting down
    this._shutdown = true;
    // Cancel ongoing extension discovery. The full-parse promise intentionally
    // stays pending because a closed Identity can no longer finish its work.
    for (const notification of this.postNotifications.values()) notification.abort();
    this.postNotifications.clear();
    for (const retrieval of this.postRetrievals.values()) retrieval.abort();
    for (const retrieval of this.subscriptionIndexRetrievals.values()) retrieval.abort();
    this.postRetrievals.clear();
    this.subscriptionIndexRetrievals.clear();
    // cancel event subscriptions
    this.cubeStore?.removeListener("cubeAdded", this.mergeRemoteChanges);
    // TODO cancel subscriptions with my subscribed Identites
    // remove myself from my IdentityStore
    this.identityStore?.deleteIdentity(this);
    // resolve shutdown promise
    this.shutdownPromiseResolve();
    return this.shutdownPromise;
  }

  /**
   * @deprecated
   * Unused except for a single test, still uses the old low level API :(
   **/
  async recursiveWebOfSubscriptions(maxDepth: number = 1, curDepth: number = 0): Promise<Set<string>> {
    // sanity checks
    if (this.cubeRetriever === undefined) {
      throw new VerityError("Identity.recursiveWebOfSubscriptions(): This Identity is running in read-only mode (i.e. does not have a CubeStore/CubeRetriever reference), thus recursiveWebOfSubscriptions() is not possible.");
    }
    let recursiveSubs: Set<string> = new Set(this._publicSubscriptions);
    if (curDepth < maxDepth) {
      for (const sub of this._publicSubscriptions) {
        let id: Identity;
        try {
          // Reuse discovered Identities so their background parsing can keep
          // making progress between calls to this snapshot method.
          id = await this.identityStore.retrieveIdentity(sub, {
            retryUntil: this.shutdownPromise,
          });
        } catch(err) { continue; }
        if (!id) continue;
        recursiveSubs = new Set([...recursiveSubs,
          ...(await id.recursiveWebOfSubscriptions(maxDepth, curDepth+1))]
        );  // TODO: use Set.union() instead once it's widely available
      }
    }
    return recursiveSubs;
  }

  //###
  // #endregion
  // #region PRIVATE marshalling and demarshalling
  //###

  private marshallPublicSubscriptions(): void {
    // Prepare index field sets, one for each index cube.
    // The cubes themselves will be sculpted in the next step.
    const fieldSets: VerityFields[] = [];
    let fields: VerityFields;  // will be lazily constructed within the loop

    // In each cube, reserve space for a further index references
    const reservedBytes =
      FieldLength[FieldType.RELATES_TO]  // rel itself
      + cciPmucParser.getFieldHeaderLength(FieldType.RELATES_TO);  // field header

    // Not let's go ahead and build those field sets
    // maybe TODO: get rid of intermediate Array
    const subs: string[] = Array.from(this._publicSubscriptions).reverse();
    for (let i=0; i<subs.length; i++) {
      // first check if it's time to roll over to the field set for the next cube
      if (fields === undefined ||  // initial construction
          fields.bytesRemaining() - reservedBytes < FieldLength[FieldType.RELATES_TO]  // rollover
      ) {
        if (fields !== undefined) fieldSets.push(fields);
        fields = VerityFields.DefaultPositionals(cciPmucFieldDefinition);
        if (this.options.idmucApplicationString) {
          fields.insertFieldAfterFrontPositionals(
            VerityField.Application(this.options.idmucApplicationString));
        }
      }

      // write rel
      fields.insertFieldBeforeBackPositionals(VerityField.RelatesTo(new Relationship(
        RelationshipType.SUBSCRIPTION_RECOMMENDATION,
        asCubeKey(subs[i])
      )));
    }
    if (fields !== undefined) fieldSets.push(fields);  // push last chunk, if any

    // Now sculpt the index cubes using the field sets generated before,
    // in reverse order so we can link them together
    for (let i=fieldSets.length - 1; i>=0; i--) {
      fields = fieldSets[i];
      // chain the index cubes together:
      if (i < fieldSets.length - 1 ) {  // last one has no successor, obviously
        fields.appendField(VerityField.RelatesTo(new Relationship(
          RelationshipType.SUBSCRIPTION_RECOMMENDATION_INDEX,
            this.publicSubscriptionIndices[i+1].
              getKeyIfAvailable())));  // it's a MUC, the key is always available
      }
      // do we actually need to rewrite this index cube?
      if (!this.publicSubscriptionIndices[i] ||
          !fields.equals(this.publicSubscriptionIndices[i].fields)) {
        // TODO: Further minimize unnecessary extension MUC update.
        // For example, if a user having let's say 10000 subscriptions ever
        // unsubscribes one of the first ones, this would currently lead to a very
        // expensive reinsert of ALL extension MUCs. In this case, it would be much
        // cheaper to just keep an open slot on the first extension MUC.
        // TODO BUGBUG: This will currently not delete an unnecessary index cube
        //   if enough subs have been removed, effectively retaining the removed
        //   subs. The same applies if the number of subs is reduced to zero.
        const indexCube: Cube = extensionMuc(this.masterKey, {
          fields,
          subkeyIndex: i,
          contextString: "Subscription recommendation index",
          family: cciFamily,
          cubeType: CubeType.PMUC,
          requiredDifficulty: this.options.requiredDifficulty,
        });
        this.publicSubscriptionIndices[i] = indexCube;
      }
      // Note: Once calling store(), we will still try to reinsert non-changed
      // extension MUCs -- CubeStore will however discard them as they're unchanged.
      // TODO: We need to keep in mind that unchanged index cubes
      // must still be updated/reinserted once in a while to prevent them from
      // reaching end of life. We currently ignore that.
    }
  }

  /**
   * Restore this Identity from its root Cube (and its extension Cubes, if any).
   * Should only be used on construction.
   * @returns A promise that will resolve once the Identity reconstruction
   *   process has completed, no matter how successfully so.
   *   The returned promise should *not* be awaited in any interactive context:
   *   (Implementation note / TODO following... whatever, I'll just put that here.)
   *   At least with "foreign" Identities (i.e. Identities not owned by this
   *   node's user) it is expected that some older sub-referenced information
   *   (e.g. lists of old posts) may at some point drop out of the network.
   *   Whenever that happens, the returned promise will not resolve until
   *   after the final timeout, which defaults to at least 60 seconds.
   *   This makes it completely unacceptable to await this promise in any
   *   interactive use case.
   *   Furthermore, this promise finally resolving confers no information
   *   whatsoever on whether the Identity was restored successfully.
   *   In the extreme case of trying to restore on an offline node,
   *   it will just resolve after the retrieval timeout and still be no good.
   *   We need to rethink that...
   */
  private demarshall(muc: Cube): Promise<void> {
    if (Settings.RUNTIME_ASSERTIONS) {
      // disabled for now: Identity doesn't *really* require a cciCube object
      // and our codebase currently does not cleanly distinguish required
      // Cube classes yet
      // if (!(muc instanceof Cube)) {
      //   this.readyPromiseReject(new CubeError("Identity: Supplied Cube is not as CCI Cube"));
      //   return;
      // }
      if (muc.cubeType !== CubeType.MUC &&
          muc.cubeType !== CubeType.MUC_NOTIFY &&
          muc.cubeType !== CubeType.PMUC &&
          muc.cubeType !== CubeType.PMUC_NOTIFY
      ) {
        logger.error("Identity.demarshall(): Supplied Cube is not mutable/signed; thus not a valid Identity root.");
        return;
      }

      if (this.key !== undefined && !this.key.equals(muc.publicKey)) {
        logger.error("Identity.demarshall(): Supplied Cube has wrong key");
        return;
      }
    }

    // Store the supplied Cube as our new Identity root
    this._muc = muc;

    // read name
    const nameField: VerityField = muc.getFirstField(FieldType.USERNAME);
    if (nameField) this.name = nameField.value.toString('utf-8');

    // read encryption public key
    const encryptionPublicKeyField: VerityField =
      muc.getFirstField(FieldType.CRYPTO_PUBKEY);
    if (encryptionPublicKeyField) {
      this._encryptionPublicKey = encryptionPublicKeyField.value;
    }

    // read cube references, these being:
    // - avatar seed
    const avatarSeedField: VerityField = muc.getFirstField(FieldType.AVATAR);
    if (avatarSeedField) {
      this._avatar = new Avatar(avatarSeedField);
    }

    // - profile picture reference
    const profilePictureRel: Relationship = muc.fields.getFirstRelationship(
      RelationshipType.ILLUSTRATION);
    if (profilePictureRel) this.profilepic = profilePictureRel.remoteKey;

    // - recursively fetch my-post references
    const postPromise: Promise<void> =
      this.recursiveDemarshallPostReferences(muc, []);

    // recursively fetch my own SUBSCRIPTION_RECOMMENDATION references
    const subRecPromise: Promise<void> =
      this.recursiveDemarshallPublicSubscriptions(muc);

    return Promise.all(  // HACKHACK typecast
      [postPromise, subRecPromise]) as unknown as Promise<void>;
  }

  // TODO: implement an actual merge
  private mergeRemoteChanges = (incoming: CubeInfo): void => {
    // check if this is even our MUC
    if (!this.key ||  // can't perform merge if we don't even know our own key
        !(incoming.key?.equals(this.key))) return;
    // optimization: check if this is even an update and skip if it isn't
    if (
        this.muc.getHashIfAvailable() &&  // need to know own hash for skipping,
        incoming.getCube().getHashIfAvailable() &&  // need to know incoming hash,
        this.muc.getHashIfAvailable().equals(  // and they need to be equal
          incoming.getCube().getHashIfAvailable())
    ){ return }
    // check if this MUC is even valid
    if (!validateIdentityRoot(incoming)) return;
    // TODO: This does not actually perform a merge;
    //   it just prefers the newer version and is thus prone to lost updates.
    //   Also note that we don't actually need to do another comparison;
    //   CubeStore would reject an older version anyway and will prefer PMUCs
    //   over plain MUCs. So let's remove that crap once we implement an actual merge.
    if (
        ((incoming.cubeType === CubeType.MUC || incoming.cubeType === CubeType.MUC_NOTIFY) &&
          incoming.date > this.muc.getDate()) ||
        ((incoming.cubeType === CubeType.PMUC || incoming.cubeType === CubeType.PMUC_NOTIFY) &&
          incoming.updatecount > this.muc.getFirstField(FieldType.PMUC_UPDATE_COUNT)?.value?.readUintBE?.(0, NetConstants.PMUC_UPDATE_COUNT_SIZE))
    ) {
      this.demarshall(incoming.getCube() as Cube);
      logger.trace("Identity.mergeRemoteChanges: Adopting incoming root Cube");
    } else {
      logger.trace("Identity.mergeRemoteChanges: Rejecting incoming root Cube as mine is newer");
    }
  }

  /** Follow one referenced Cube while this Identity still needs it. */
  private retrieveExtensionCube(
      keyString: string,
      pendingRetrievals: Map<string, AbortController>,
      shouldContinue: () => boolean,
      parse: (info: CubeInfo) => Promise<void>,
  ): void {
    // Sanity check: If this retrieval is already running, do nothing.
    if (pendingRetrievals.has(keyString)) return;

    // Register this retrieval task and define it's abort condition,
    // i.e. retrieval should be aborted when expressly requested or when the
    // requesting Identity shuts down.
    const controller: AbortController = new AbortController();
    pendingRetrievals.set(keyString, controller);
    const lifetime: AbortSignal = combineAbortSignals([controller.signal, this.cubeStore.retrievalLifetimes.signalFor(this.shutdownPromise)]);

    // Fire off the retrieval
    void this.cubeRetriever.getCubeInfo(keyString, { retryUntil: lifetime })
      .then(async (info: CubeInfo): Promise<void> => {
        // Abort if retrieval permanently failed,
        // or if there's an external cancellation signal
        if (!info || !shouldContinue() || pendingRetrievals.get(keyString) !== controller) return;

        // Parse this Cube, then remove it from the backlog,
        // This order ensures further extension Cube references get queued
        // for retrieval first, avoiding the impression of Identity parsing
        // being completed if in fact it isn't.
        await parse(info);
        if (pendingRetrievals.get(keyString) === controller) {
          pendingRetrievals.delete(keyString);
          controller.abort();
          this.resolveFullyParsedIfReady();
        }
      })
      .catch((error: unknown): void => {
        controller.abort();
        logger.warn(`Identity.retrieveExtensionCube(): Could not parse ${keyString}: ${error}`);
      });
  }

  // TODO: check and limit recursion
  private async recursiveDemarshallPublicSubscriptions(
      mucOrMucExtension: Cube,
      alreadyTraversedCubes: string[] = []
  ): Promise<void> {
    // sanity check
    if (this.cubeRetriever === undefined) {
      logger.error("Identity.recursiveParsePublicSubscriptions(): This Identity is running in read-only mode (i.e. does not have a CubeRetriever reference), thus recursiveParsePublicSubscriptions() is not possible.");
      return;
    }
    // do we even have this cube?
    if (!mucOrMucExtension) return;
    // have we been here before? avoid endless recursion
    const thisCubesKeyString = mucOrMucExtension.getKeyStringIfAvailable();
    if (thisCubesKeyString === undefined || alreadyTraversedCubes.includes(thisCubesKeyString)) return;
    else alreadyTraversedCubes.push(thisCubesKeyString);

    // Keep each discovered index available as soon as it arrives, even while
    // later links in the chain are still being retrieved.
    // accept this index Cube
    // maybe TODO: this duplicates alreadyTraversedCubes...
    if (
        !mucOrMucExtension.getKeyIfAvailable().equals(this.key) &&
        !this._publicSubscriptionIndices.some((cube) => cube.getKeyStringIfAvailable() === thisCubesKeyString)
    ) {
      this._publicSubscriptionIndices.push(mucOrMucExtension);
    }
    // now parse it!
    if (!(mucOrMucExtension.fields instanceof VerityFields)) return;  // no CCI, no rels
    const fields: VerityFields = mucOrMucExtension.fields as VerityFields;
    if (!fields) return;
    // Apply each recommendation before starting persistent reads for the next
    // index Cubes, so the Identity can expose partial discovery as it proceeds.
    // save the subscriptions recommendations provided:
    const subs = fields.getRelationships(
      RelationshipType.SUBSCRIPTION_RECOMMENDATION);
    for (const sub of subs) {
      this.addPublicSubscription(sub.remoteKey);
    }
    // recurse through further index cubes, if any:
    const furtherIndices = fields.getRelationships(
      RelationshipType.SUBSCRIPTION_RECOMMENDATION_INDEX);
    for (const furtherIndex of furtherIndices) {
      if (this.shuttingDown) break;
      this.retrieveExtensionCube(
        furtherIndex.remoteKeyString,
        this.subscriptionIndexRetrievals,
        (): boolean => !this.shuttingDown,
        (info: CubeInfo): Promise<void> =>
          this.recursiveDemarshallPublicSubscriptions(info.getCube() as Cube, alreadyTraversedCubes),
      );
    }
  }

  /**
   * Extension of and only to be called by demarshall().
   * Parsing a MUC involves retrieving all own-post references from the MUC
   * as well as indirect my-post references contained down the line in other
   * posts (can't fit them all in the MUC, cube space is fixed, remember?).
   * This is the recursive part of that.
   */
  // TODO: check and limit recursion
  private recursiveDemarshallPostReferences(
      mucOrMucExtension: CoreCube,
      alreadyTraversedCubes: string[],  // TODO make this a Set
  ): Promise<void> {
    // sanity check
    if (this.cubeRetriever === undefined) {
      logger.warn("Identity.recursiveParsePostReferences(): This Identity is running in read-only mode (i.e. does not have a CubeRetriever reference), thus posts will not be parsed.");
      return;
    }
    // do we even have this cube?
    if (!mucOrMucExtension) {
      // Nothing to do here, so just return a resolved promise
      return new Promise<void>(resolve => resolve());
    }
    // have we been here before? avoid endless recursion
    const thisCubesKeyString = (mucOrMucExtension.getKeyStringIfAvailable());
    if (thisCubesKeyString === undefined ||
        alreadyTraversedCubes.includes(thisCubesKeyString)
    ){
      // Nothing to do here, so just return a resolved promise
      return new Promise<void>(resolve => resolve());
    }
    else { alreadyTraversedCubes.push(thisCubesKeyString) }

    if (!(mucOrMucExtension.fields instanceof VerityFields)) {
      return new Promise<void>(resolve => resolve());  // no CCI, no rels
    }
    const fields: VerityFields = mucOrMucExtension.fields as VerityFields;
    if (!fields) return new Promise<void>(resolve => resolve());

    // prepare return promises
    const retPromises: Promise<void>[] = [];

    // parse this Cube's post references
    const myPostRels: Relationship[] = fields.getRelationships(
      RelationshipType.MYPOST);
    for (const postrel of myPostRels) {
      if (this.hasPost(postrel.remoteKey)) {
        // if we'we already parsed this post, skip it
        continue;
      }

      // Add post to post list.
      // Unlike in earlier version, we do that no matter if the post is currently
      // retrievable -- even a currently unavailable post is still a post.
      if (!this.addPost(postrel.remoteKey)) return;  // if this fails something's seriously wrong

      // Parse the post and follow any older references it reveals.
      const parsePost = (info: CubeInfo): Promise<void> => {
        if (!info || this.shuttingDown || !this.hasPost(postrel.remoteKey)) return;
        return this.recursiveDemarshallPostReferences(info.getCube(), alreadyTraversedCubes);
      };
      this.retrieveExtensionCube(
        postrel.remoteKeyString,
        this.postRetrievals,
        (): boolean => !this.shuttingDown && this.hasPost(postrel.remoteKey),
        parsePost,
      );
    }
    return Promise.all(retPromises) as unknown as Promise<void>;  // HACKHACK typecast
  }

  //###
  // #endregion
  // #region PRIVATE key management methods
  //###

  /**
   * Derives this Identity's encryption keys from its master key
   * @param throwOnMismatch Whether to throw an error if the derived keys do not match
   */
  private deriveEncryptionKeys(throwOnMismatch: boolean = true) {
    // derive key
    const encryptionKeyPair: KeyPair = deriveEncryptionKeypair(
      this.masterKey,
      DEFAULT_IDMUC_ENCRYPTION_KEY_INDEX,
      this.options.idmucEncryptionContextString
    );
    // check for potential mismatches
    if (throwOnMismatch) {
      if (this._encryptionPrivateKey &&
          !this._encryptionPrivateKey.equals(encryptionKeyPair.privateKey)) {
        throw new KeyMismatchError("Identity.deriveEncryptionKeys(): Deriving the master key does not yield the already supplied encryption private key. At some point, you must have supplied keys that do not match.");
      }
      if (this.encryptionPublicKey &&
          !this.encryptionPublicKey.equals(encryptionKeyPair.publicKey)) {
        throw new KeyMismatchError("Identity.deriveEncryptionKeys(): Deriving the master key does not yield the already supplied encryption public key. At some point, you must have supplied keys that do not match.");
      }
    }
    // set derived keys
    this._encryptionPrivateKey = Buffer.from(encryptionKeyPair.privateKey);
    this._encryptionPublicKey = Buffer.from(encryptionKeyPair.publicKey);
  }

  /**
   * Derives this Identity's signing keys from its master key
   * @param throwOnMismatch Whether to throw an error if the derived keys do not match
   */
  private deriveSigningKeys(throwOnMismatch: boolean = true) {
    // derive key
    const signingKeyPair: KeyPair = deriveSigningKeypair(
      this.masterKey,
      IDMUC_MASTERINDEX,
      this.options.idmucContextString
    );
    // check for potential mismatches
    if (throwOnMismatch) {
      if (this.privateKey &&
          !this.privateKey.equals(signingKeyPair.privateKey)) {
        throw new KeyMismatchError("Identity.deriveSigningKeys(): Deriving the master key does not yield the already supplied signing private key. At some point, you must have supplied keys that do not match.");
      }
      if (this.publicKey &&
          !this.publicKey.equals(signingKeyPair.publicKey)) {
        throw new KeyMismatchError("Identity.deriveSigningKeys(): Deriving the master key does not yield the already supplied signing public key. At some point, you must have supplied keys that do not match.");
      }
    }
    // set derived keys
    this.privateKey = signingKeyPair.privateKey;
    this.publicKey = signingKeyPair.publicKey;
  }

  //###
  // #endregion
  // #region PRIVATE Post/Subscription/Cube Emission
  //###

  private async emitCubeAdded(
      input: CubeKey|string|CubeInfo|CoreCube|Promise<CubeInfo>,
  ): Promise<void> {
    if (!this.shouldIEmit('cubeAdded')) return;  // should I even emit?
    const cubeInfo = await this.retrieveCubeInfo(input);  // normalise input

    // assert that we have a CubeInfo -- this also covers invalid input
    if (cubeInfo === undefined) {
      logger.warn(`Identity ${this.keyString}.emitCubeAdded() was called for an unavailable CubeInfo; skipping.`);
      return;
    }

    if (this.shouldIEmit('cubeAdded')) {
      this.emit('cubeAdded', cubeInfo);
    }
  }

  private retrieveCubeInfo(input: CubeKey|string|CubeInfo|CoreCube|Promise<CubeInfo>): Promise<CubeInfo> {
    if (input instanceof CubeInfo) {
      return Promise.resolve(input);
    } else if (input instanceof CoreCube) {
      return input.getCubeInfo();
    } else if (input instanceof Promise) {
      return input;
    } else if (typeof input === 'string' || Buffer.isBuffer(input)) {
      return this.retriever?.getCubeInfo?.(input) ?? Promise.resolve(undefined);  // TODO implement dummy retriever
    }
  }

  /** Notify listeners once each requested post representation is available. */
  private emitPostAdded(key: CubeKey): Promise<void> {
    // normalise input
    const keyString: string = keyVariants(key).keyString;

    // abort early if feature is not in use
    if ((!this.shouldIEmit('postAdded') && !this.shouldIEmit('postAddedCube')) || !this.cubeStore) return;

    // Register the task to emit this post
    // (which of course can only be done once it has been retrieved).
    // Only keep one task per post; if for some unexpected reason there already
    // is one for the same key, cancel it first.
    this.postNotifications.get(keyString)?.abort();
    const controller: AbortController = new AbortController();
    this.postNotifications.set(keyString, controller);

    // Prepare the retrieval lifetime params, i.e. before we initiate
    // retrieving the post we decide when this retrieval should eventually be cancelled.
    const lifetime: AbortSignal = combineAbortSignals([controller.signal, this.cubeStore.retrievalLifetimes.signalFor(this.shutdownPromise)]);
    const stillNeeded = (): boolean => !lifetime.aborted && this.hasPost(key) &&
      this.postNotifications.get(keyString) === controller;

    // Based on which events clients are listening for,
    // retrieve & emit the post as Veritum, or single Cube, or both.
    const tasks: Promise<void>[] = [];

    // Veritum emit requested:
    if (this.shouldIEmit('postAdded') && this.veritumRetriever) {
      tasks.push(this.veritumRetriever.getVeritum(key, { retryUntil: lifetime }).then((veritum: Veritum): void => {
        // A Veritum can require several Cubes;
        // emit only after the full Veritum is available.
        if (veritum && stillNeeded() && this.shouldIEmit('postAdded')) {
          this.emit('postAdded', { main: veritum, author: this, done: Promise.resolve(), isDone: true });
        }
      }));
    }

    // Single-Cube emit requested:
    if (this.shouldIEmit('postAddedCube') && this.cubeRetriever) {
      tasks.push(this.cubeRetriever.getCube<CoreCube>(key, { retryUntil: lifetime }).then((cube: CoreCube): void => {
        if (cube && stillNeeded() && this.shouldIEmit('postAddedCube')) {
          this.emit('postAddedCube', { main: cube, author: this, done: Promise.resolve(), isDone: true });
        }
      }));
    }

    // Wait for every requested representation, then clear the shared
    // controller after success or failure so no stale read remains active.
    return Promise.all(tasks).catch(error => {
      logger.warn(`Identity.emitPostAdded(): Could not retrieve ${keyString}, error: ${error}`);
    }).finally(() => {
      if (this.postNotifications.get(keyString) === controller) this.postNotifications.delete(keyString);
      controller.abort();
    }).then();
  }

  private async emitPostKeyAdded(key: CubeKey): Promise<void> {
    // we always emit this even as it does not require any preperatory work
    this.emit('postKeyAdded', key);
  }

  private shouldIEmit(
    eventName: string,
  ): boolean {
    // only emit if there is a listener
    if (this.listenerCount(eventName) === 0) return false;
    else return true;
  }


  //###
  // #endregion
  //###
}
