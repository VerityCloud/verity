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

/**
 * Yield each reachable obsolete key once. Visit direct claims before loading
 * any bodies so membership checks work even when historical content is missing.
 * Discovery order carries no chronological guarantee.
 */
export async function* ancestorKeys(value: VersionSource, load: VersionLoader): AsyncGenerator<CubeKey> {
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
    if (next === pending.length) return;
    current = await load(pending[next]);
  }
}

/** A referenced version can be obsolete even when its body is unavailable. */
interface HistoricalVersion<T> {
  /** Advertised key, retained for publication across gaps. */
  key: CubeKey;
  /** Historical content retrieved during discovery. */
  body?: T;
  /** Number of known newer ancestors still to be listed before this one. */
  incoming: number;
}

/**
 * Order the reachable history by evidence from the ancestors themselves.
 * Each edge places its source before its target. Discovery order breaks ties
 * when missing content leaves multiple possible orders.
 */
async function orderedHistory<T extends VersionSource>(
  value: VersionSource, load: (key: CubeKey) => Promise<T | undefined>,
): Promise<HistoricalVersion<T>[]> {
  const history: Map<string, HistoricalVersion<T>> = new Map();

  // Retain the bodies retrieved by ancestorKeys so the editor never fetches twice.
  const read: VersionLoader = async (key: CubeKey): Promise<T | undefined> => {
    const entry: HistoricalVersion<T> = history.get(keyVariants(key).keyString);
    entry.body = await load(key);
    return entry.body;
  };
  for await (const key of ancestorKeys(value, read)) {
    history.set(keyVariants(key).keyString, { key, incoming: 0 });
  }

  /** Count edges among ancestors only. A link back to the root cannot retire it. */
  function* targets(entry: HistoricalVersion<T>): Generator<HistoricalVersion<T>> {
    if (!entry.body) return;
    for (const key of predecessorKeys(entry.body)) {
      const target: HistoricalVersion<T> | undefined = history.get(keyVariants(key).keyString);
      if (target && target !== entry) yield target;
    }
  }
  for (const entry of history.values()) {
    for (const target of targets(entry)) target.incoming++;
  }

  // Kahn's algorithm appends each target when its last newer version is emitted.
  const ordered: HistoricalVersion<T>[] = [...history.values()].filter(
    (entry: HistoricalVersion<T>): boolean => entry.incoming === 0);
  for (const entry of ordered) {
    for (const target of targets(entry)) {
      if (--target.incoming === 0) ordered.push(target);
    }
  }

  // Malformed cycles have no chronological solution. Preserve all remaining claims.
  for (const entry of history.values()) {
    if (entry.incoming > 0) ordered.push(entry);
  }
  return ordered;
}

/** Default number of REPLACES fields written by a publisher. */
const defaultReplacementLimit: number = 10;

/**
 * Re-encode existing claims without declaring the source itself obsolete.
 * Include unavailable keys and apply the field limit only after ranking.
 */
export async function inheritedReplacementRelationships(
  source: VersionSource, load: VersionLoader, limit: number = defaultReplacementLimit,
): Promise<Relationship[]> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Expected a positive replacement limit");
  const history: HistoricalVersion<VersionSource>[] = await orderedHistory(source, load);
  return history.slice(0, limit).map((entry: HistoricalVersion<VersionSource>): Relationship =>
    new Relationship(RelationshipType.REPLACES, entry.key));
}

/** List retrievable bodies newest first wherever replacement evidence permits. */
export async function* availableAncestors<T extends VersionSource>(
  value: VersionSource, load: (key: CubeKey) => Promise<T | undefined>,
): AsyncGenerator<T> {
  for (const entry of await orderedHistory(value, load)) {
    if (entry.body) yield entry.body;
  }
}

/** Collect canonical keys for batch filtering and incremental replacement. */
export async function ancestorKeyStrings(value: VersionSource, load: VersionLoader): Promise<Set<string>> {
  const keys: Set<string> = new Set();
  for await (const key of ancestorKeys(value, load)) keys.add(keyVariants(key).keyString);
  return keys;
}

/** Directional match. An old version cannot fulfil a requirement for a newer one. */
export async function isSameOrSuccessor(
  candidate: VersionReference, required: VersionReference, load: VersionLoader,
): Promise<boolean> {
  const target: CubeKey = await referenceKey(required);
  const key: CubeKey = await referenceKey(candidate);
  if (key.equals(target)) return true;
  const source: VersionSource | undefined =
    typeof candidate === "string" || Buffer.isBuffer(candidate) ? await load(key) : candidate;
  if (!source) return false;
  for await (const ancestor of ancestorKeys(source, load)) {
    if (ancestor.equals(target)) return true;
  }
  return false;
}

/** Put the supplied predecessor first, then rank known history before applying the field limit. */
export async function replacementRelationships(
  previous: VersionReference, load: VersionLoader, limit: number = defaultReplacementLimit,
): Promise<Relationship[]> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Expected a positive replacement limit");
  const key: CubeKey = await referenceKey(previous);
  const result: Relationship[] = [new Relationship(RelationshipType.REPLACES, key)];
  if (limit === 1) return result;
  const source: VersionSource | undefined =
    typeof previous === "string" || Buffer.isBuffer(previous) ? await load(key) : previous;
  if (source) result.push(...await inheritedReplacementRelationships(source, load, limit - 1));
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
  async add(value: T & Veritable, load: VersionLoader): Promise<boolean> {
    return this.record(await value.getKeyString(), value, await ancestorKeyStrings(value, load));
  }
}
