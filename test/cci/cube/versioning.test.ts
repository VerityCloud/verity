import { beforeAll, describe, expect, it } from "vitest";
import sodium from "libsodium-wrappers-sumo";
import type { CubeKey } from "../../../src/core/cube/coreCube.definitions";
import { Cube } from "../../../src/cci/cube/cube";
import { VerityField } from "../../../src/cci/cube/verityField";
import { Relationship, RelationshipType } from "../../../src/cci/cube/relationship";
import { inheritedReplacementRelationships, availableAncestors, ancestorKeyStrings, isSameOrSuccessor, replacementRelationships,
  VeritableVersionIndex, type VersionInfo, type VersionLoader, type VersionAccess, type VersionSource } from "../../../src/cci/cube/versioning";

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
    expect(await isSameOrSuccessor(last, await first.getKeyString(), { local: unexpected })).toBe(true);
    expect(await isSameOrSuccessor(first, last, { local: unexpected })).toBe(false);

    // Even recursive publication stops before looking beyond the requested fields.
    expect(await replacementRelationships(last, { local: unexpected }, { maxReplacements: 1 })).toHaveLength(1);
    const links: Relationship[] = await replacementRelationships(last, { local: unexpected }, { maxReplacements: 2, followReplacements: true });
    expect(links.map((rel: Relationship): string => rel.remoteKeyString))
      .toEqual([await last.getKeyString(), await middle.getKeyString()]);
  });

  /**
   * An index receiving only V1 and a single-link V3 cannot connect them
   * without V2. By default indexing must not start a network search.
   */
  it("resolves indirect claims as soon as the missing body is local", async () => {
    const single: Cube = Cube.Create({ requiredDifficulty: 0, fields: [
      VerityField.RelatesTo(RelationshipType.REPLACES, await middle.getKey())] });
    const index: VeritableVersionIndex = new VeritableVersionIndex();
    const unexpected: VersionLoader = async (): Promise<never> => { throw new Error("unexpected lookup"); };
    await index.add(first, { local: unexpected });
    await index.add(single, { local: missing, remote: unexpected });
    expect(index.current.size).toBe(2);

    // Revisit the same post after the missing edge becomes locally available.
    const key: CubeKey = await middle.getKey();
    await index.add(single, { local: async (id: CubeKey): Promise<Cube | undefined> =>
      id.equals(key) ? middle : undefined, remote: unexpected });
    expect([...index.current.values()]).toEqual([single]);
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
    for await (const version of availableAncestors(last, { local: load })) history.push(version);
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
    await index.add(first, { local: missing });
    await index.add(single, { local: missing });
    expect(index.current.size).toBe(2);

    // The late post resolves the first key through the already known successor.
    expect(await index.add(middle, { local: missing })).toBe(false);
    expect(await index.add(single, { local: missing })).toBe(false);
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
      { local: async (): Promise<VersionInfo> => back })).toEqual(new Set([await middle.getKeyString()]));
  });
});

describe("Unordered replacement claims", () => {
  // Specify the remote links independently of our own publication algorithm.
  const a: CubeKey = Buffer.alloc(32, 1) as CubeKey;
  const b: CubeKey = Buffer.alloc(32, 2) as CubeKey;
  const c: CubeKey = Buffer.alloc(32, 3) as CubeKey;
  const d: CubeKey = Buffer.alloc(32, 4) as CubeKey;
  const history: VersionInfo[] = [
    { key: a, predecessors: [] },
    { key: b, predecessors: [a] },
    { key: c, predecessors: [b] },
  ];

  /** Resolve the single-link history by key, independent of object identity. */
  const load: VersionLoader = async (key: CubeKey): Promise<VersionInfo | undefined> =>
    history.find((version: VersionInfo): boolean => version.key.equals(key));

  /**
   * Every advertised target is obsolete. Vary order, coverage and repetition
   * to catch readers that follow only the final field or stop at a duplicate.
   */
  it.each([
    { targets: [b, c], scenario: "reversed fields" },
    { targets: [c, a], scenario: "a skipped generation" },
    { targets: [a, a, c], scenario: "a duplicate before a distinct field" },
  ])("finds all ancestors with $scenario", async ({ targets }) => {
    const source: VersionInfo = { key: d, predecessors: targets };
    expect(await ancestorKeyStrings(source, { local: load })).toEqual(
      new Set([a, b, c].map((key: CubeKey): string => key.toString("hex"))));
  });

  /**
   * A missing final target must not hide an older object reachable through
   * another link. The missing key itself still counts as obsolete.
   */
  it("explores other paths across a gap", async () => {
    const source: VersionInfo = { key: d, predecessors: [b, c] };
    const partial: VersionLoader = async (key: CubeKey): Promise<VersionSource | undefined> =>
      key.equals(c) ? undefined : load(key);
    expect(await isSameOrSuccessor(source, a, { local: partial })).toBe(true);
    expect(await isSameOrSuccessor(source, c, { local: partial })).toBe(true);
  });

  /**
   * A path back to the root and a repeated target must leave independent
   * paths usable. Count requests to catch repeated network retrievals.
   */
  it("skips cyclic and overlapping edges without losing siblings", async () => {
    const requests: CubeKey[] = [];
    const source: VersionInfo = { key: d, predecessors: [b, c] };
    const read: VersionLoader = async (key: CubeKey): Promise<VersionSource | undefined> => {
      requests.push(key);
      return key.equals(c) ? { key: c, predecessors: [d, b] } : load(key);
    };

    // Exhaust the history so even redundant lookups after the last result count.
    const bodies: CubeKey[] = [];
    for await (const body of availableAncestors(source, { local: read })) {
      if ("key" in body) bodies.push(body.key);
    }
    expect(bodies).toEqual([b, c, a]);
    expect(requests).toHaveLength(3);
    expect(new Set(requests)).toEqual(new Set([a, b, c]));
  });

  /**
   * Two authors encode the same relationships in different orders. Neither
   * order may keep a stale post current or change which successor wins.
   */
  it("retires the same posts for either field order", async () => {
    for (const targets of [[b, c], [c, b]]) {
      const index: VeritableVersionIndex<VersionInfo> = new VeritableVersionIndex();
      for (const version of history) index.record(version.key.toString("hex"), version, []);
      const source: VersionInfo = { key: d, predecessors: targets };
      index.record(d.toString("hex"), source, await ancestorKeyStrings(source, { local: load }));
      expect([...index.current.values()]).toEqual([source]);
      expect(index.latest(a.toString("hex"))).toBe(d.toString("hex"));
    }
  });

  /**
   * A counterparty lists the oldest key first. Keep the edited version first
   * without guessing the chronology of the remaining fields.
   */
  it("puts the edited version first and preserves advertised order", async () => {
    const source: VersionInfo = { key: d, predecessors: [a, b, c] };
    const links: Relationship[] = await replacementRelationships(source, { local: load }, { maxReplacements: 3 });
    expect(links.map((link: Relationship): CubeKey => link.remoteKey)).toEqual([d, a, b]);
  });

  /**
   * A relay re-encodes a history with a gap. Keep unavailable claims in
   * discovery order where the remaining evidence cannot distinguish them.
   */
  it("preserves unresolved targets without replacing the relayed object", async () => {
    const source: VersionInfo = { key: d, predecessors: [c, a, b, a] };
    const missing: VersionLoader = async (): Promise<undefined> => undefined;
    const links: Relationship[] = await inheritedReplacementRelationships(source, { local: missing });
    expect(links.map((link: Relationship): CubeKey => link.remoteKey)).toEqual([c, a, b]);
  });

  /**
   * A cycle among historical bodies cannot be ranked. Still retain each
   * member once, and keep an unrelated, rankable claim visible.
   */
  it("retains cyclic ancestors alongside independent claims", async () => {
    const source: VersionInfo = { key: d, predecessors: [a, c] };
    const cyclic: VersionLoader = async (key: CubeKey): Promise<VersionInfo> =>
      ({ key, predecessors: key.equals(a) ? [b] : key.equals(b) ? [a] : [] });
    const links: Relationship[] = await inheritedReplacementRelationships(source, { local: cyclic });
    expect(links).toHaveLength(3);
    expect(new Set(links.map((link: Relationship): CubeKey => link.remoteKey))).toEqual(new Set([a, b, c]));
  });

  /**
   * Eleven direct claims exceed the default budget. The publisher must
   * reserve one slot for the edited object and avoid all historical lookups.
   */
  it("writes ten fields by default without reading older bodies", async () => {
    const keys: CubeKey[] = Array.from({ length: 11 },
      (_: unknown, i: number): CubeKey => Buffer.alloc(32, i + 10) as CubeKey);
    const source: VersionInfo = { key: d, predecessors: keys };
    const unexpected: VersionLoader = async (): Promise<never> => { throw new Error("unexpected lookup"); };
    const links: Relationship[] = await replacementRelationships(source, { local: unexpected });
    expect(links.map((link: Relationship): CubeKey => link.remoteKey)).toEqual([d, ...keys.slice(0, 9)]);
  });

  /**
   * The local chain ends at C. Remote access would reveal B and A, but
   * only an explicit request should reach that loader.
   */
  it("uses local history by default and allows explicit remote resolution", async () => {
    const source: VersionInfo = { key: d, predecessors: [c] };
    const missing: VersionLoader = async (): Promise<undefined> => undefined;
    const unexpected: VersionLoader = async (): Promise<never> => { throw new Error("unexpected lookup"); };
    const access: VersionAccess = { local: missing, remote: unexpected };
    expect(await ancestorKeyStrings(source, access)).toEqual(new Set([c.toString("hex")]));
    expect(await isSameOrSuccessor(source, a, access)).toBe(false);
    expect(await replacementRelationships(source, access)).toHaveLength(2);

    // Explicit remote permission recovers the missing chain.
    expect(await isSameOrSuccessor(source, a, { local: missing, remote: load },
      { fetchRemotePredecessors: true })).toBe(true);
    const bodies: VersionSource[] = [];
    for await (const body of availableAncestors(source, { local: load })) bodies.push(body);
    expect(bodies).toEqual([...history].reverse());
  });

  /**
   * A legacy chain requires extra lookups. Stop as soon as the last slot
   * fills so a local publication still avoids reading the rest of the chain.
   */
  it("bounds recursive publication by the requested number of fields", async () => {
    const requests: CubeKey[] = [];
    const read: VersionLoader = async (key: CubeKey): Promise<VersionSource | undefined> => {
      requests.push(key);
      return load(key);
    };
    const links: Relationship[] = await replacementRelationships({ key: d, predecessors: [c] },
      { local: read }, { maxReplacements: 3 });
    expect(links.map((link: Relationship): CubeKey => link.remoteKey)).toEqual([d, c, b]);
    expect(requests).toEqual([c]);
  });
});
