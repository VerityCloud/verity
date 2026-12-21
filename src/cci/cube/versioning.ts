/**
 * @module cci/cube/versioning
 *
 * This module provides helpers to deal with CCI Veritable versioning,
 * i.e. the ability for one Veritable to declare it replaces another
 * Veritable by including a REPLACES relationship.
 *
 * This is a purely semantic CCI level feature.
 * It is completely different from the core level feature of mutable Cubes,
 * i.e. MUCs and PMUCs actually changing their content while retaining
 * their key.
 *
 * A REPLACES link is a claim by the publisher. Verify that the publisher
 * has authority over the referenced posts before hiding them. Apply the
 * same trust policy to older versions accepted by your loaders. Each
 * accepted target is independently obsolete, even if a missing root or
 * continuation Cube prevents reconstructing its body.
 *
 * Pass a Cube or Veritum directly, or expose a domain model's key and
 * direct links as VersionInfo. Use ancestorKeys() for the advertised
 * history and availableAncestors() for values you can actually display.
 */

import { DeferredPromise } from "../../core/helpers/promises";
import type { VeritumRetrievalInterface } from "../veritum/veritumRetriever";
import { cciConstants } from "../cciDefinitions";
import { Buffer } from "buffer";
import type { CubeKey } from "../../core/cube/coreCube.definitions";
import { keyVariants } from "../../core/cube/keyUtil";
import type { Veritable } from "./veritable.definition";
import { Relationship, RelationshipType } from "./relationship";

/**
 * The claims needed to walk version ancestry when a consumer does not retain the
 * source Veritable. This projection deliberately carries neither its fields nor
 * its application-specific model; traversal only needs the key and direct claims.
 */
export interface VersionInfo {
  readonly key: CubeKey;
  readonly predecessors: readonly CubeKey[];
}

/** A full Veritable or a model exposing just its version claims. */
export type VersionSource = Veritable | VersionInfo;

/** Resolve one key, returning undefined for an unavailable version. */
export type VersionLoader<T extends VersionSource = VersionSource> = (key: CubeKey) => Promise<T | undefined>;

/**
 * Separate caller-facing version values from the metadata used to traverse ancestry.
 * A caller may need a complete application-specific value such as a Questionnaire,
 * while locally available Veritum fragments may be enough to continue following
 * REPLACES claims when that value cannot yet be reconstructed.
 */
export interface VersionAccess<T extends VersionSource = VersionSource> {
  /**
   * Load a version value from local storage. This loader and loadLocalMetadata
   * must never contact peers. Reserve network access for the remote loader.
   * Return the complete model type callers expect from `availableAncestors()`.
   */
  local: VersionLoader<T>;
  /**
   * Load only the key and REPLACES targets observable in the locally available
   * Veritum fragments. This result is used only to discover more ancestors; it is
   * never yielded in place of `T`. Keeping it as `VersionInfo` lets a partial
   * Veritum contribute claims without pretending it is a complete application model.
   */
  loadLocalMetadata?: VersionLoader<VersionInfo>;
  /**
   * Optional network-capable loader for explicit remote retrieval. Like `local`,
   * it returns the caller-facing type and is used only when remote access is opted in.
   */
  remote?: VersionLoader<T>;
}

/** Controls whether readers consult historical bodies for additional claims. */
export interface VersionTraversalOptions {
  /** Follow indirect links by default. Set false to use only direct claims. */
  followReplacements?: boolean;
  /** Permit network requests for missing predecessors. Defaults to false. */
  fetchRemotePredecessors?: boolean;
}

/** Options for streaming historical values with availableAncestors(). */
export interface AvailableAncestorsOptions extends VersionTraversalOptions {
  /**
   * Maximum simultaneous predecessor lookups per availableAncestors() call.
   * Defaults to 1 for lazy sequential retrieval. Accepts a positive safe integer
   * or Infinity for unrestricted concurrency. This does not limit history depth.
   *
   * For a complete history or more than the first one or two predecessors,
   * consider 10 to match the recommended maximum number of REPLACES relationships
   * per Veritum. With fetchRemotePredecessors enabled, concurrent retrieval of
   * old versions can cause significant unexpected network load, especially for
   * large Verita whose bodies each require many Cube requests.
   */
  concurrency?: number;
}

/** Publication policy. The field count does not limit membership checks. */
export interface VersionReplacementOptions extends VersionTraversalOptions {
  /** Positive integer including the explicitly supplied predecessor. */
  maxReplacements?: number;
}

/**
 * Use a Cockpit or VeritumRetriever as the data source for version lookups.
 * Pass the result to any history helper, e.g. `ancestorKeys(post, versionAccess(cockpit))`.
 * Prefer the active Identity's Cockpit when reading its encrypted posts.
 *
 * Local fragments can reveal further REPLACES links even when the complete
 * Veritum is unavailable. Only complete Verita are returned as historical
 * values. The remote loader is used only with `fetchRemotePredecessors: true`.
 * For a custom domain model, implement {@link VersionAccess} directly.
 */
export function versionAccess(retriever: VeritumRetrievalInterface): VersionAccess<Veritable> {
  return {
    local: (key: CubeKey): Promise<Veritable> => retriever.getVeritum(key, { localOnly: true }),
    // REPLACES may appear in any Cube. Recombine every locally available continuation,
    // then keep only the key and claims needed for traversal. Missing continuations do
    // not hide relationships already received, and the partial Veritum is not exposed as
    // a caller-facing historical value.
    loadLocalMetadata: async (key: CubeKey): Promise<VersionInfo | undefined> => {
      const partial: Veritable = await retriever.getVeritum(key, { localOnly: true, allowPartial: true });
      return partial ? { key, predecessors: directlyReferencedAncestorKeys(partial) } : undefined;
    },
    remote: (key: CubeKey): Promise<Veritable> => retriever.getVeritum(key),
  };
}

/**
 * Read the REPLACES targets listed on this version, synchronously and
 * without looking up any other version. Preserves field order and duplicates.
 * A publisher can name several old versions directly, so the first entry
 * is not guaranteed to be the immediate predecessor.
 *
 * If V3 names only V2 and V2 names V1, this returns only V2's key for V3.
 * Use {@link ancestorKeys} to discover V1 through V2 as well.
 */
export function directlyReferencedAncestorKeys(value: VersionSource): readonly CubeKey[] {
  return "predecessors" in value ? value.predecessors :
    value.getRelationships(RelationshipType.REPLACES).map((rel: Relationship): CubeKey => rel.remoteKey);
}

/**
 * Stream the distinct binary keys this version replaces, excluding its own
 * key. Direct targets are yielded in field order before any lookup. Continuing
 * iteration follows links breadth first, one lookup at a time. Already seen
 * keys are skipped, so cycles and overlapping paths terminate. Discovery order
 * does not establish which version was published first.
 *
 * A referenced key counts even if its body is missing. Local metadata can
 * reveal more links. An undefined lookup ends that path, while a thrown
 * loader error propagates to the caller. By default all lookups are local.
 * Set `fetchRemotePredecessors: true` to allow peer requests, or
 * `followReplacements: false` to stop after the direct targets without reads.
 *
 * Use {@link ancestorKeyStrings} for repeated membership checks or
 * {@link availableAncestors} when you need the actual historical values.
 *
 * @example
 * // If a known key is named directly, no historical retrieval is needed.
 * for await (const key of ancestorKeys(current, versionAccess(cockpit))) {
 *   if (knownKeys.has(key.toString("hex"))) break;
 * }
 */
export async function* ancestorKeys(
  value: VersionSource, access: VersionAccess, options: VersionTraversalOptions = {},
): AsyncGenerator<CubeKey> {
  const seen: Set<string> = new Set([keyVariants(await referenceKey(value)).keyString]);
  const pending: CubeKey[] = [];
  let current: VersionSource | undefined = value;

  // Breadth-first traversal keeps other paths alive across gaps and cycles.
  for (let next: number = 0; ; next++) {
    if (current) {
      for (const key of directlyReferencedAncestorKeys(current)) {
        const id: string = keyVariants(key).keyString;
        if (seen.has(id)) continue;
        seen.add(id);
        pending.push(key);
        yield key;
      }
    }
    if (options.followReplacements === false || next === pending.length) return;
    current = await loadClaims(pending[next], access, options);
  }
}

/**
 * Collect {@link ancestorKeys} into a set of canonical hexadecimal strings.
 * This waits for traversal to finish. Use the generator instead if you can
 * act on each key as it arrives or stop early. The set excludes the source
 * and includes advertised keys whose historical bodies could not be loaded.
 *
 * @example
 * const obsolete = await ancestorKeyStrings(current, versionAccess(cockpit));
 * const remaining = savedKeys.filter(key => !obsolete.has(key));
 */
export async function ancestorKeyStrings(value: VersionSource, access: VersionAccess, options: VersionTraversalOptions = {}): Promise<Set<string>> {
  const keys: Set<string> = new Set();
  for await (const key of ancestorKeys(value, access, options)) keys.add(keyVariants(key).keyString);
  return keys;
}

/**
 * Stream complete historical values, excluding the starting version.
 * Each key is looked up at most once for a full value. Missing or failed
 * reads are skipped. Local fragments can still lead to older versions,
 * but are never yielded. Use {@link ancestorKeys} if missing keys matter.
 *
 * By default, reads are local, sequential and breadth first. Set
 * `followReplacements: false` to load only explicitly named versions.
 * With concurrency above 1, results arrive in completion order. Breaking
 * the loop stops new lookups. Already started reads may finish.
 *
 * @example
 * // Populate a history selector as versions arrive. Concurrent remote
 * // reads of large Verita can generate substantial network traffic.
 * const access = versionAccess(cockpit);
 * for await (const version of availableAncestors(current, access, {
 *   fetchRemotePredecessors: true, concurrency: 10,
 * })) {
 *   addToSelector(version);
 * }
 */
export async function* availableAncestors<T extends VersionSource>(
  value: VersionSource, access: VersionAccess<T>, options: AvailableAncestorsOptions = {},
): AsyncGenerator<T> {
  // Validate before touching storage. Permission to contact peers is independent
  // of the number of lookups that can run together.
  const limit: number = options.concurrency ?? 1;
  if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new RangeError("Expected a positive integer concurrency or Infinity");
  }
  const read: VersionLoader<T> = options.fetchRemotePredecessors && access.remote
    ? access.remote : access.local;
  const follow: boolean = options.followReplacements !== false;

  // Reserve each key when discovered so cycles and overlapping branches cannot
  // create duplicate work, even while the first request is still in flight.
  const seen: Set<string> = new Set([keyVariants(await referenceKey(value)).keyString]);
  const pending: CubeKey[] = [];
  let next: number = 0;

  // Record completions in arrival order, including misses and failures. Observe
  // every rejection even if the caller stops while another request is pending.
  type Result = { body?: T, fragment?: VersionInfo };
  const ready: Result[] = [];
  let wake: DeferredPromise<void> = new DeferredPromise();
  let outstanding: number = 0;

  // Count buffered completions against the limit. A paused consumer cannot
  // trigger more network traffic or accumulate the rest of the history.
  enqueue(value);
  while (next < pending.length || outstanding > 0) {
    while (next < pending.length && outstanding < limit) {
      outstanding++;
      void lookup(pending[next++]);
    }
    if (!ready.length) await wake.promise;
    const result: Result = ready.shift()!;
    if (!ready.length) wake = new DeferredPromise();
    outstanding--;

    // Yield before refilling the slot. With the default limit a caller can
    // take one version and stop without ever starting a second retrieval.
    if (result.body) yield result.body;
    const source: VersionSource | undefined = result.body ?? result.fragment;
    if (follow && source) enqueue(source);
  }

  /** Queue direct targets in field order for breadth-first sequential reads. */
  function enqueue(source: VersionSource): void {
    for (const key of directlyReferencedAncestorKeys(source)) {
      const id: string = keyVariants(key).keyString;
      if (seen.has(id)) continue;
      seen.add(id);
      pending.push(key);
    }
  }

  /** Treat both synchronous loader errors and rejected reads as unavailable data. */
  async function tryRead<V extends VersionSource>(load: VersionLoader<V>, key: CubeKey): Promise<V | undefined> {
    try {
      return await load.call(access, key);
    } catch {
      return undefined;
    }
  }

  /** Keep the same slot while checking an incomplete body's local metadata. */
  async function lookup(key: CubeKey): Promise<void> {
    // A failed full read can still leave usable links in a local fragment.
    const body: T | undefined = await tryRead(read, key);
    const fragment: VersionInfo | undefined = !body && follow && access.loadLocalMetadata
      ? await tryRead(access.loadLocalMetadata, key) : undefined;

    // Even a complete miss must wake the reader and release its slot so
    // queued versions can be fetched or the stream can finish.
    ready.push({ body, fragment });
    wake.resolve();
  }
}

/**
 * Check whether candidate equals required or declares it obsolete, directly
 * or through reachable REPLACES links. Both arguments accept a version,
 * binary key or hexadecimal key. Equal keys match without retrieval.
 *
 * For a bare candidate key, the candidate's claims must first be loaded.
 * A direct match needs no lookup of the required version. A false result
 * can mean that a connecting version was unavailable under the chosen
 * retrieval policy. If V2 replaces V1, V2 satisfies V1, but V1 cannot
 * satisfy V2. Verify the publisher separately before trusting the claims.
 */
export async function isSameOrSuccessor(
  candidate: VersionReference, required: VersionReference, access: VersionAccess, options: VersionTraversalOptions = {},
): Promise<boolean> {
  const target: CubeKey = await referenceKey(required);
  const key: CubeKey = await referenceKey(candidate);
  if (key.equals(target)) return true;
  const source: VersionSource | undefined =
    isKey(candidate) ? await loadClaims(key, access, options) : candidate;
  if (!source) return false;
  for await (const ancestor of ancestorKeys(source, access, options)) {
    if (ancestor.equals(target)) return true;
  }
  return false;
}

/**
 * Build the REPLACES relationships to include when publishing a new revision.
 * Pass the version being edited, its binary key or its hexadecimal key.
 * The first relationship always names that version, even if it cannot be
 * retrieved. Remaining slots copy distinct older targets in discovery order.
 *
 * `maxReplacements` includes the first link and defaults to
 * `cciConstants.maxReplacements` (ten). Traversal stops as soon as the
 * budget is filled. Set the limit to 1 to avoid historical lookups entirely.
 * With `followReplacements: false`, explicit targets on the previous
 * version can still fill remaining slots.
 * A bare key may require loading that version to read its targets. Lookups
 * are local unless `fetchRemotePredecessors` is enabled.
 *
 * This helper only builds relationships. The caller publishes the edited
 * content. For a versioned post, ensure the author's post list advertises
 * the successor and remove the previous version from that list.
 * To preserve claims while serialising the same version, use
 * {@link inheritedReplacementRelationships} instead.
 *
 * @example
 * // Editing V2, which names V1, produces links to V2 and V1 in that order.
 * const links = await replacementRelationships(v2, versionAccess(cockpit), {
 *   maxReplacements: 2,
 * });
 * const v3 = await cockpit.publishVeritum({
 *   fields: [
 *     VerityField.Application("MYAPP"),
 *     ...VerityField.FromRelationships(links),
 *     VerityField.Payload(editedText),
 *   ],
 * });
 *
 * @remarks Currently used by applications such as VerityDS. Within the
 * Verity library itself only tests call this helper.
 * @todo Add a Cockpit operation for publishing a new version of an existing
 * Veritum and use this helper to build its REPLACES relationships.
 */
export async function replacementRelationships(
  previous: VersionReference, access: VersionAccess, options: VersionReplacementOptions = {},
): Promise<Relationship[]> {
  const limit: number = publicationLimit(options);
  const key: CubeKey = await referenceKey(previous);
  const result: Relationship[] = [new Relationship(RelationshipType.REPLACES, key)];
  if (limit === 1) return result;
  const source: VersionSource | undefined =
    isKey(previous) ? await loadClaims(key, access, options) : previous;
  if (source) result.push(...await inheritedReplacementRelationships(source, access, { ...options, maxReplacements: limit - 1 }));
  return result;
}

/**
 * Copy the source's REPLACES claims without adding a link to the source.
 * Use this when serialising an existing version. If V2 names V1, copying
 * V2's claims produces a link to V1 alone. Publishing V3 from V2 with
 * {@link replacementRelationships} would instead name V2 first.
 *
 * Distinct targets are copied in {@link ancestorKeys} order until
 * `maxReplacements` is reached. Set `followReplacements: false` to preserve
 * only claims explicitly present on the source, without any lookups.
 */
export async function inheritedReplacementRelationships(
  source: VersionSource, access: VersionAccess, options: VersionReplacementOptions = {},
): Promise<Relationship[]> {
  const limit: number = publicationLimit(options);
  const links: Relationship[] = [];
  for await (const key of ancestorKeys(source, access, options)) {
    links.push(new Relationship(RelationshipType.REPLACES, key));
    if (links.length === limit) break;
  }
  return links;
}

/**
 * Resolve a saved key through a caller-supplied map from each obsolete key
 * to its successor. Returns the original key when no successor is known.
 * A cycle stops at the first repeated key. No versions are fetched and no
 * timestamps are compared. Use {@link VeritableVersionIndex.latest} when
 * the index already manages the successor map for you.
 */
export function latestVersionKey(key: string, successors: ReadonlyMap<string, string>): string {
  const seen: Set<string> = new Set();
  while (successors.has(key) && !seen.has(key)) {
    seen.add(key);
    key = successors.get(key);
  }
  return key;
}

/**
 * Track the currently visible models in one trusted collection, even when
 * older versions arrive after their successors. Use a separate index per
 * collection. The index tracks additions and replacements. It cannot infer
 * withdrawals, so rebuild it from the authoritative list after a withdrawal.
 *
 * For live updates, call listener.begin() on a PostListener and observe
 * each Identity before enumerating posts. This catches additions that
 * arrive during enumeration.
 * After awaiting ancestorKeyStrings(), check listener.isCurrent(generation)
 * before calling record() to avoid updating a collection you have left.
 * Call listener.stop() and await listener.drain() before closing storage.
 *
 * The caller must validate authorship and decide which successor to accept
 * if revisions conflict. The index assumes one successor per obsolete key.
 * Use `add` for Veritables or `record` for models whose ancestry you have
 * already resolved. An ancestor need never have been visible as a post.
 */
export class VeritableVersionIndex<T = Veritable> {
  private readonly successors: Map<string, string> = new Map();
  private readonly models: Map<string, T> = new Map();

  /** Visible models, excluding any known to have been replaced. */
  get current(): ReadonlyMap<string, T> { return this.models; }

  /** Resolve a saved key using the successors recorded in this collection. */
  latest(key: string): string { return latestVersionKey(key, this.successors); }

  /** A key may already be obsolete before its model arrives. */
  isReplaced(key: string): boolean { return this.successors.has(key); }

  /**
   * Apply canonical ancestor key strings synchronously, removing obsolete
   * models from current. Returns true only for a newly visible model.
   * Recording the same key again preserves its model but still applies
   * newly discovered ancestry, so previously missing links can retire posts.
   */
  record(key: string, model: T, ancestors: Iterable<string>): boolean {
    const latest: string = this.latest(key);
    for (const ancestor of ancestors) {
      if (ancestor === latest || ancestor === key) continue;
      this.successors.set(ancestor, latest);
      this.models.delete(ancestor);
    }
    if (this.isReplaced(key) || this.models.has(key)) return false;
    this.models.set(key, model);
    return true;
  }

  /**
   * Resolve the Veritable's ancestor keys and record it in one operation.
   * Returns true if the value became newly visible. If the collection may
   * change during retrieval, await ancestorKeyStrings() yourself, check that
   * the collection is still active, then call record() synchronously.
   */
  async add(value: T & Veritable, access: VersionAccess, options: VersionTraversalOptions = {}): Promise<boolean> {
    return this.record(await value.getKeyString(), value, await ancestorKeyStrings(value, access, options));
  }
}

// Private helpers

type VersionReference = VersionSource | CubeKey | string;

/** Distinguish bare references from values that already carry their own claims. */
function isKey(value: VersionReference): value is string | CubeKey {
  return typeof value === "string" || Buffer.isBuffer(value);
}

/** Normalize keys for binary comparisons without fetching a version. */
async function referenceKey(value: VersionReference): Promise<CubeKey> {
  if (isKey(value)) {
    return keyVariants(value).binaryKey as CubeKey;
  }
  return "getKey" in value ? value.getKey() : value.key;
}

/** Prefer local metadata for claim traversal unless the caller opts into remote reads. */
function loadClaims(key: CubeKey, access: VersionAccess, options: VersionTraversalOptions): Promise<VersionSource | undefined> {
  if (options.fetchRemotePredecessors && access.remote) return access.remote(key);
  return access.loadLocalMetadata ? access.loadLocalMetadata(key) : access.local(key);
}

/** Validate the field budget before making any retrieval requests. */
function publicationLimit(options: VersionReplacementOptions): number {
  const limit: number = options.maxReplacements ?? cciConstants.maxReplacements;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Expected a positive replacement limit");
  return limit;
}
