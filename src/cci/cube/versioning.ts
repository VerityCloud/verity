import { cciConstants } from "../cciDefinitions";
import { Buffer } from "buffer";
import type { CubeKey } from "../../core/cube/coreCube.definitions";
import { keyVariants } from "../../core/cube/keyUtil";
import type { Veritable } from "./veritable.definition";
import { Relationship, RelationshipType } from "./relationship";

/** A projection for application models that do not retain their source Veritable. */
export interface VersionInfo {
  readonly key: CubeKey;
  readonly predecessors: readonly CubeKey[];
}

export type VersionSource = Veritable | VersionInfo;
export type VersionLoader = (key: CubeKey) => Promise<VersionSource | undefined>;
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
  /** Follow indirect links. Defaults to direct claims only. */
  followReplacements?: boolean;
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
export async function* ancestorKeys(value: VersionSource, load: VersionLoader, options: VersionOptions = {}): AsyncGenerator<CubeKey> {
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
    if (!options.followReplacements || next === pending.length) return;
    current = await load(pending[next]);
  }
}

/** Copy distinct claims in discovery order without replacing the source itself. */
export async function inheritedReplacementRelationships(
  source: VersionSource, load: VersionLoader, options: ReplacementOptions = {},
): Promise<Relationship[]> {
  const limit: number = publicationLimit(options);
  const links: Relationship[] = [];
  for await (const key of ancestorKeys(source, load, options)) {
    links.push(new Relationship(RelationshipType.REPLACES, key));
    if (links.length === limit) break;
  }
  return links;
}

/**
 * Fetch explicitly requested historical bodies lazily in discovery order.
 * Only inspect those bodies for further links when the caller opts in.
 */
export async function* availableAncestors<T extends VersionSource>(
  value: VersionSource, load: (key: CubeKey) => Promise<T | undefined>, options: VersionOptions = {},
): AsyncGenerator<T> {
  // Recursive discovery revisits a yielded key to examine its links. Reuse
  // the body until then, including an unavailable result, without a second fetch.
  const pending: Map<string, T | undefined> = new Map();
  const consume: VersionLoader = async (key: CubeKey): Promise<T | undefined> => {
    const id: string = keyVariants(key).keyString;
    const body: T | undefined = pending.get(id);
    pending.delete(id);
    return body;
  };
  for await (const key of ancestorKeys(value, consume, options)) {
    const body: T | undefined = await load(key);
    if (options.followReplacements) pending.set(keyVariants(key).keyString, body);
    if (body) yield body;
  }
}

/** Collect canonical keys for batch filtering and incremental replacement. */
export async function ancestorKeyStrings(value: VersionSource, load: VersionLoader, options: VersionOptions = {}): Promise<Set<string>> {
  const keys: Set<string> = new Set();
  for await (const key of ancestorKeys(value, load, options)) keys.add(keyVariants(key).keyString);
  return keys;
}

/** Directional match. An old version cannot fulfil a requirement for a newer one. */
export async function isSameOrSuccessor(
  candidate: VersionReference, required: VersionReference, load: VersionLoader, options: VersionOptions = {},
): Promise<boolean> {
  const target: CubeKey = await referenceKey(required);
  const key: CubeKey = await referenceKey(candidate);
  if (key.equals(target)) return true;
  const source: VersionSource | undefined =
    typeof candidate === "string" || Buffer.isBuffer(candidate) ? await load(key) : candidate;
  if (!source) return false;
  for await (const ancestor of ancestorKeys(source, load, options)) {
    if (ancestor.equals(target)) return true;
  }
  return false;
}

/** Put the supplied predecessor first, then copy claims until the field budget is exhausted. */
export async function replacementRelationships(
  previous: VersionReference, load: VersionLoader, options: ReplacementOptions = {},
): Promise<Relationship[]> {
  const limit: number = publicationLimit(options);
  const key: CubeKey = await referenceKey(previous);
  const result: Relationship[] = [new Relationship(RelationshipType.REPLACES, key)];
  if (limit === 1) return result;
  const source: VersionSource | undefined =
    typeof previous === "string" || Buffer.isBuffer(previous) ? await load(key) : previous;
  if (source) result.push(...await inheritedReplacementRelationships(source, load, { ...options, maxReplacements: limit - 1 }));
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
  async add(value: T & Veritable, load: VersionLoader, options: VersionOptions = {}): Promise<boolean> {
    return this.record(await value.getKeyString(), value, await ancestorKeyStrings(value, load, options));
  }
}
