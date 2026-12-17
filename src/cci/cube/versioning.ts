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

/** REPLACES order is significant. The first target is the immediate predecessor. */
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
 * Read a linear history newest first. Yield advertised keys before fetching any
 * content, so unavailable objects still count. Older single-link publications
 * simply require more lookups. Callers supply their own retrieval and trust policy.
 */
export async function* ancestorKeys(value: VersionSource, load: VersionLoader): AsyncGenerator<CubeKey> {
  const seen: Set<string> = new Set([keyVariants(await referenceKey(value)).keyString]);
  let current: VersionSource | undefined = value;
  while (current) {
    const keys: readonly CubeKey[] = predecessorKeys(current);
    if (!keys.length) return;
    for (const key of keys) {
      const id: string = keyVariants(key).keyString;
      if (seen.has(id)) return;
      seen.add(id);
      yield key;
    }
    current = await load(keys[keys.length - 1]);
  }
}

/**
 * Enumerate retrievable versions for a history view. Missing bodies do not hide
 * older advertised versions. Reuse the last lookup when traversal follows its links.
 */
export async function* availableAncestors<T extends VersionSource>(
  value: VersionSource, load: (key: CubeKey) => Promise<T | undefined>,
): AsyncGenerator<T> {
  let lastKey: CubeKey | undefined;
  let lastValue: T | undefined;
  const read: VersionLoader = (key: CubeKey): Promise<T | undefined> =>
    lastKey?.equals(key) ? Promise.resolve(lastValue) : load(key);
  for await (const key of ancestorKeys(value, read)) {
    lastValue = await load(key);
    lastKey = key;
    if (lastValue) yield lastValue;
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

/** Build ordered REPLACES relationships without fetching beyond the publication limit. */
export async function replacementRelationships(
  previous: VersionReference, load: VersionLoader, limit: number = 10,
): Promise<Relationship[]> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Expected a positive replacement limit");
  const key: CubeKey = await referenceKey(previous);
  const result: Relationship[] = [new Relationship(RelationshipType.REPLACES, key)];
  if (limit === 1) return result;
  const source: VersionSource | undefined =
    typeof previous === "string" || Buffer.isBuffer(previous) ? await load(key) : previous;
  if (source) {
    for await (const ancestor of ancestorKeys(source, load)) {
      result.push(new Relationship(RelationshipType.REPLACES, ancestor));
      if (result.length === limit) break;
    }
  }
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
