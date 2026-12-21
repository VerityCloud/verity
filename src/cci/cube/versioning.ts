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

export type VersionSource = Veritable | VersionInfo;
export type VersionLoader<T extends VersionSource = VersionSource> = (key: CubeKey) => Promise<T | undefined>;

/**
 * Separate caller-facing version values from the metadata used to traverse ancestry.
 * A caller may need a complete application-specific value such as a Questionnaire,
 * while locally available Veritum fragments may be enough to continue following
 * REPLACES claims when that value cannot yet be reconstructed.
 */
export interface VersionAccess<T extends VersionSource = VersionSource> {
  /**
   * Load a version value from local storage. `availableAncestors()` yields these
   * values to its caller, so application adapters can keep returning their own
   * complete model type here.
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

/** Adapt a Cockpit or VeritumRetriever while preserving its retrieval context. */
export function versionAccess(retriever: VeritumRetrievalInterface): VersionAccess<Veritable> {
  return {
    local: (key: CubeKey): Promise<Veritable> => retriever.getVeritum(key, { localOnly: true }),
    // REPLACES may appear in any Cube. Recombine every locally available continuation,
    // then keep only the key and claims needed for traversal. Missing continuations do
    // not hide relationships already received, and the partial Veritum is not exposed as
    // a caller-facing historical value.
    loadLocalMetadata: async (key: CubeKey): Promise<VersionInfo | undefined> => {
      const partial: Veritable = await retriever.getVeritum(key, { localOnly: true, allowPartial: true });
      return partial ? { key, predecessors: predecessorKeys(partial) } : undefined;
    },
    remote: (key: CubeKey): Promise<Veritable> => retriever.getVeritum(key),
  };
}

/** Choose the local path unless the application explicitly authorises peer requests. */
function loader<T extends VersionSource>(access: VersionAccess<T>, options: VersionOptions): VersionLoader {
  return options.fetchRemotePredecessors && access.remote
    ? access.remote
    : access.loadLocalMetadata ?? access.local;
}
type VersionReference = VersionSource | CubeKey | string;

/**
 * Return every obsolete target in field order. Publishers should list the
 * immediate predecessor first, but readers cannot assume this.
 */
export function predecessorKeys(value: VersionSource): readonly CubeKey[] {
  return "predecessors" in value ? value.predecessors :
    value.getRelationships(RelationshipType.REPLACES).map((rel: Relationship): CubeKey => rel.remoteKey);
}

async function referenceKey(value: VersionReference): Promise<CubeKey> {
  if (typeof value === "string" || Buffer.isBuffer(value)) {
    return keyVariants(value).binaryKey as CubeKey;
  }
  return "getKey" in value ? value.getKey() : value.key;
}

/** Controls whether readers consult historical bodies for additional claims. */
export interface VersionOptions {
  /** Follow indirect links by default. Set false to use only direct claims. */
  followReplacements?: boolean;
  /** Permit network requests for missing predecessors. Defaults to false. */
  fetchRemotePredecessors?: boolean;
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
export interface ReplacementOptions extends VersionOptions {
  /** Positive integer including the explicitly supplied predecessor. */
  maxReplacements?: number;
}

/** Validate the field budget before making any retrieval requests. */
function publicationLimit(options: ReplacementOptions): number {
  const limit: number = options.maxReplacements ?? cciConstants.maxReplacements;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Expected a positive replacement limit");
  return limit;
}

/**
 * Yield each advertised key once, optionally following indirect links. Visit direct claims before loading
 * any bodies so membership checks work even when historical content is missing.
 * Discovery order carries no chronological guarantee.
 */
export async function* ancestorKeys(value: VersionSource, access: VersionAccess, options: VersionOptions = {}): AsyncGenerator<CubeKey> {
  const seen: Set<string> = new Set([keyVariants(await referenceKey(value)).keyString]);
  const pending: CubeKey[] = [];
  let current: VersionSource | undefined = value;

  // Breadth-first traversal keeps other paths alive across gaps and cycles.
  for (let next: number = 0; ; next++) {
    if (current) {
      for (const key of predecessorKeys(current)) {
        const id: string = keyVariants(key).keyString;
        if (seen.has(id)) continue;
        seen.add(id);
        pending.push(key);
        yield key;
      }
    }
    if (options.followReplacements === false || next === pending.length) return;
    current = await loader(access, options)(pending[next]);
  }
}

/** Copy distinct claims in discovery order without replacing the source itself. */
export async function inheritedReplacementRelationships(
  source: VersionSource, access: VersionAccess, options: ReplacementOptions = {},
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
 * Yield complete historical bodies in discovery order at concurrency 1, or
 * as lookups finish at higher concurrency. Larger limits suit complete histories,
 * but each remote Veritum may require many Cube requests (see VersionOptions.concurrency).
 * Failed reads are treated as misses. Local metadata may still reveal older
 * versions, and failures on one branch do not prevent reading another.
 * Stopping iteration prevents further scheduling. Already started reads may finish.
 */
export async function* availableAncestors<T extends VersionSource>(
  value: VersionSource, access: VersionAccess<T>, options: VersionOptions = {},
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
  /** Queue direct targets in field order for breadth-first sequential reads. */
  function enqueue(source: VersionSource): void {
    for (const key of predecessorKeys(source)) {
      const id: string = keyVariants(key).keyString;
      if (seen.has(id)) continue;
      seen.add(id);
      pending.push(key);
    }
  }

  // Record completions in arrival order, including misses and failures. Observe
  // every rejection even if the caller stops while another request is pending.
  type Result = { body?: T, fragment?: VersionInfo };
  const ready: Result[] = [];
  let wake: DeferredPromise<void> = new DeferredPromise();
  let outstanding: number = 0;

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
}

/** Collect canonical keys for batch filtering and incremental replacement. */
export async function ancestorKeyStrings(value: VersionSource, access: VersionAccess, options: VersionOptions = {}): Promise<Set<string>> {
  const keys: Set<string> = new Set();
  for await (const key of ancestorKeys(value, access, options)) keys.add(keyVariants(key).keyString);
  return keys;
}

/** Directional match. An old version cannot fulfil a requirement for a newer one. */
export async function isSameOrSuccessor(
  candidate: VersionReference, required: VersionReference, access: VersionAccess, options: VersionOptions = {},
): Promise<boolean> {
  const target: CubeKey = await referenceKey(required);
  const key: CubeKey = await referenceKey(candidate);
  if (key.equals(target)) return true;
  const source: VersionSource | undefined =
    typeof candidate === "string" || Buffer.isBuffer(candidate) ? await loader(access, options)(key) : candidate;
  if (!source) return false;
  for await (const ancestor of ancestorKeys(source, access, options)) {
    if (ancestor.equals(target)) return true;
  }
  return false;
}

/** Put the supplied predecessor first, then copy claims until the field budget is exhausted. */
export async function replacementRelationships(
  previous: VersionReference, access: VersionAccess, options: ReplacementOptions = {},
): Promise<Relationship[]> {
  const limit: number = publicationLimit(options);
  const key: CubeKey = await referenceKey(previous);
  const result: Relationship[] = [new Relationship(RelationshipType.REPLACES, key)];
  if (limit === 1) return result;
  const source: VersionSource | undefined =
    typeof previous === "string" || Buffer.isBuffer(previous) ? await loader(access, options)(key) : previous;
  if (source) result.push(...await inheritedReplacementRelationships(source, access, { ...options, maxReplacements: limit - 1 }));
  return result;
}

/** Resolve a saved key through a linear successor map, stopping at cycles. */
export function latestVersionKey(key: string, successors: ReadonlyMap<string, string>): string {
  const seen: Set<string> = new Set();
  while (successors.has(key) && !seen.has(key)) {
    seen.add(key);
    key = successors.get(key);
  }
  return key;
}

/**
 * One collection of trusted posts. The caller admits only authoritative claims
 * with a single successor per predecessor. Historical keys need not be posts.
 */
export class VeritableVersionIndex<T = Veritable> {
  private readonly successors: Map<string, string> = new Map();
  private readonly models: Map<string, T> = new Map();

  get current(): ReadonlyMap<string, T> { return this.models; }

  latest(key: string): string { return latestVersionKey(key, this.successors); }

  isReplaced(key: string): boolean { return this.successors.has(key); }

  /** Apply resolved ancestry synchronously after the caller checks its current visit.
   * Return true only for a newly visible version. Preserve existing models on duplicates.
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

  /** Convenience for callers consuming Veritables directly. */
  async add(value: T & Veritable, access: VersionAccess, options: VersionOptions = {}): Promise<boolean> {
    return this.record(await value.getKeyString(), value, await ancestorKeyStrings(value, access, options));
  }
}
