import { beforeAll, describe, expect, it } from "vitest";
import sodium from "libsodium-wrappers-sumo";
import type { CubeKey } from "../../../src/core/cube/coreCube.definitions";
import { Cube } from "../../../src/cci/cube/cube";
import { VerityField } from "../../../src/cci/cube/verityField";
import { Relationship, RelationshipType } from "../../../src/cci/cube/relationship";
import { availableAncestors, ancestorKeyStrings, isSameOrSuccessor, replacementRelationships,
  VeritableVersionIndex, type VersionInfo, type VersionLoader, type VersionSource } from "../../../src/cci/cube/versioning";

describe("Veritable histories", (): void => {
  let first: Cube, middle: Cube, last: Cube;
  const missing: VersionLoader = async (): Promise<undefined> => undefined;

  beforeAll(async (): Promise<void> => {
    await sodium.ready;
    // Real Cubes exercise key derivation and relationship parsing independently of any app.
    first = Cube.Create({ requiredDifficulty: 0, fields: [VerityField.Payload("first")] });
    middle = Cube.Create({ requiredDifficulty: 0, fields: [
      VerityField.RelatesTo(RelationshipType.REPLACES, await first.getKey())] });
    last = Cube.Create({ requiredDifficulty: 0, fields: [
      VerityField.RelatesTo(RelationshipType.REPLACES, await middle.getKey()),
      VerityField.RelatesTo(RelationshipType.REPLACES, await first.getKey())] });
  });

  /**
   * A reader has only the newest post. Its explicit links must match without
   * fetching missing content, while reverse matches would admit obsolete data.
   */
  it("matches directed links without fetching advertised ancestors", async (): Promise<void> => {
    const unexpected: VersionLoader = async (): Promise<never> => { throw new Error("unexpected lookup"); };
    expect(await isSameOrSuccessor(last, await first.getKeyString(), unexpected)).toBe(true);
    expect(await isSameOrSuccessor(first, last, unexpected)).toBe(false);

    // Reaching the publication limit must also stop before the next retrieval.
    const links: Relationship[] = await replacementRelationships(last, unexpected, 2);
    expect(links.map((rel: Relationship): string => rel.remoteKeyString))
      .toEqual([await last.getKeyString(), await middle.getKeyString()]);
  });

  /**
   * The middle body is missing but the oldest one is directly referenced.
   * Keep it available for review without requesting the same body twice.
   */
  it("lists available historical bodies across gaps", async (): Promise<void> => {
    const original: CubeKey = await first.getKey();
    const requests: CubeKey[] = [];
    const load: VersionLoader = async (key: CubeKey): Promise<Cube | undefined> => {
      requests.push(key);
      return key.equals(original) ? first : undefined;
    };

    // Exhaust the stream to include the final lookup for any older links.
    const history: VersionSource[] = [];
    for await (const version of availableAncestors(last, load)) history.push(version);
    expect(history).toEqual([first]);
    expect(requests).toEqual([await middle.getKey(), original]);
  });

  /**
   * A single-link post arrives before its predecessor. Learn the missing edge
   * later without ever promoting the stale intermediate to a current post.
   */
  it("incorporates late ancestry and preserves duplicate identity", async (): Promise<void> => {
    const index: VeritableVersionIndex = new VeritableVersionIndex();
    const single: Cube = Cube.Create({ requiredDifficulty: 0, fields: [
      VerityField.RelatesTo(RelationshipType.REPLACES, await middle.getKey())] });
    await index.add(first, missing);
    await index.add(single, missing);
    expect(index.current.size).toBe(2);

    // The late post resolves the first key through the already known successor.
    expect(await index.add(middle, missing)).toBe(false);
    expect(await index.add(single, missing)).toBe(false);
    expect(index.latest(await first.getKeyString())).toBe(await single.getKeyString());
    expect([...index.current.values()]).toEqual([single]);
  });

  /**
   * A malformed chain links back to its start. Traversal must terminate without
   * retiring the starting object or fetching either link repeatedly.
   */
  it("stops at a cycle", async (): Promise<void> => {
    const a: CubeKey = await first.getKey();
    const b: CubeKey = await middle.getKey();
    const back: VersionInfo = { key: b, predecessors: [a] };
    expect(await ancestorKeyStrings({ key: a, predecessors: [b] },
      async (): Promise<VersionInfo> => back)).toEqual(new Set([await middle.getKeyString()]));
  });
});
