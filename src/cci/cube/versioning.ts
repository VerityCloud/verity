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

import { mergeAsyncGenerators, type MergedAsyncGenerator } from "../../core/helpers/asyncGenerators";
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
  /** Let availableAncestors yield independent bodies in completion order. Defaults to false. */
  concurrent?: boolean;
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
 * Read independent branches concurrently. Only complete bodies reach the caller.
 * A local fragment can still reveal predecessors when the body is unavailable.
 */
async function* concurrentAncestors<T extends VersionSource>(
  value: VersionSource, read: VersionLoader<T>, metadata: VersionLoader<VersionInfo> | undefined,
  follow: boolean,
): AsyncGenerator<T> {
  // Mark keys at scheduling time. Two concurrent branches may name the same
  // ancestor before either request completes, or point back to the root.
  const seen: Set<string> = new Set([keyVariants(await referenceKey(value)).keyString]);
  const pending: MergedAsyncGenerator<{ body?: T, source: VersionSource }> = mergeAsyncGenerators();

  /** Resolve one key and keep traversal metadata separate from displayable data. */
  async function* lookup(key: CubeKey): AsyncGenerator<{ body?: T, source: VersionSource }> {
    const body: T | undefined = await read(key);
    if (body) yield { body, source: body };
    else if (follow && metadata) {
      // Inspect a local fragment only when its links can extend the search.
      const fragment: VersionInfo | undefined = await metadata(key);
      if (fragment) yield { source: fragment };
    }
  }

  /** Add each unseen target to the running stream without waiting for siblings. */
  function schedule(source: VersionSource): void {
    for (const key of predecessorKeys(source)) {
      const id: string = keyVariants(key).keyString;
      if (seen.has(id)) continue;
      seen.add(id);
      pending.addInputGenerator(lookup(key));
    }
  }

  // Yield before expanding the next branch. A reader stopping at a particular
  // version should not initiate another generation of requests for its parents.
  schedule(value);
  for await (const { body, source } of pending) {
    if (body) yield body;
    if (follow) schedule(source);
  }
}

/**
 * Yield historical bodies in discovery order by default. Concurrent readers
 * receive each available body as it arrives, with no chronological guarantee.
 * Remote access requires a separate explicit opt-in in either mode.
 */
export async function* availableAncestors<T extends VersionSource>(
  value: VersionSource, access: VersionAccess<T>, options: VersionOptions = {},
): AsyncGenerator<T> {
  // Decide where to read independently of how many branches can be active.
  const bodyLoader: VersionLoader<T> = options.fetchRemotePredecessors && access.remote
    ? access.remote
    : access.local;
  if (options.concurrent) {
    yield* concurrentAncestors(value, bodyLoader, access.loadLocalMetadata, options.followReplacements !== false);
    return;
  }

  // Recursive discovery revisits a yielded key to examine its links. Reuse the
  // complete model already fetched for the caller, or inspect its first Cube if
  // that model could not be reconstructed from the available continuations.
  const pending: Map<string, T | undefined> = new Map();
  const consume = async (key: CubeKey): Promise<VersionSource | undefined> => {
    const id: string = keyVariants(key).keyString;
    if (pending.has(id)) {
      const body: T | undefined = pending.get(id);
      pending.delete(id);
      if (body) return body;
    }
    return access.loadLocalMetadata?.(key);
  };
  const discoveryAccess: VersionAccess = { local: consume, remote: consume };
  for await (const key of ancestorKeys(value, discoveryAccess, options)) {
    const id: string = keyVariants(key).keyString;
    const body: T | undefined = await bodyLoader(key);
    pending.set(id, body);
    if (body) yield body;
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
