import type { CubeKey } from "../../../src/core/cube/coreCube.definitions";
import { expect, it, vi } from "vitest";
import { Cube, cciFamily } from "../../../src/cci/cube/cube";
import { Identity } from "../../../src/cci/identity/identity";
import { VerityNode } from "../../../src/cci/verityNode";
import { VerityField } from "../../../src/cci/cube/verityField";
import { RelationshipType } from "../../../src/cci/cube/relationship";
import { SupportedTransports } from "../../../src/core/networking/networkDefinitions";
import { Peer } from "../../../src/core/peering/peer";
import { WebSocketAddress } from "../../../src/core/peering/addressing";
import { testCciOptions } from "../testcci.definitions";

/**
 * The publisher's Identity advertises a post whose Cube is not yet available
 * on the reader's node. That post links to an older post. After the reader has
 * timed out, the publisher stores the missing Cube; the reader must keep the
 * Identity usable and eventually discover both posts through the link.
 *
 * If construction were top stop retrying after its first timeout, the reader
 * would remain stuck with an incomplete post list even though the missing
 * data later arrives.
 */
it("discovers an older post when its missing linked post arrives later", async (): Promise<void> => {
  let publisherNode: VerityNode | undefined;
  let readerNode: VerityNode | undefined;
  let publisherIdentity: Identity | undefined;
  let readerIdentity: Identity | undefined;

  try {
    // Keep the nodes independent and connect them only over local loopback.
    const publisher: VerityNode = await VerityNode.Create({
      ...testCciOptions,
      autoConnect: false,
      lightNode: true,
      transports: new Map([[SupportedTransports.ws, 18269]]),
    });
    publisherNode = publisher;
    const reader: VerityNode = await VerityNode.Create({
      ...testCciOptions,
      autoConnect: false,
      lightNode: true,
      transports: new Map([[SupportedTransports.ws, 18270]]),
      requestTimeout: 250,
      interactiveRequestDelay: 5,
      requestInterval: 30,
    });
    readerNode = reader;

    publisherIdentity = await Identity.Create(
      publisher.veritumRetriever,
      "late-reader",
      "test password",
      { ...testCciOptions, subscribeRemoteChanges: false },
    );

    // Store the older post, but keep the advertised post absent until the
    // reader has observed a failed network attempt for it.
    const olderPost: Cube = Cube.Create({
      ...testCciOptions,
      family: cciFamily,
      fields: [VerityField.Payload("earlier")],
    });
    await publisher.cubeStore.addCube(olderPost);
    const olderPostKey: CubeKey = await olderPost.getKey();

    const laterPost: Cube = Cube.Create({
      ...testCciOptions,
      family: cciFamily,
      fields: [
        VerityField.Payload("later"),
        VerityField.RelatesTo(RelationshipType.MYPOST, olderPostKey),
      ],
    });
    const laterPostKey: CubeKey = await laterPost.getKey();
    publisherIdentity.addPost(laterPostKey);
    await publisherIdentity.store();

    // Fetch the published Identity root, then construct the reader's Identity
    // directly so its background extension retrieval is the behavior tested.
    const peer = reader.networkManager.connect(
      new Peer(new WebSocketAddress("127.0.0.1", 18269)),
    );
    await peer.onlinePromise;
    const identityRoot: Cube = await reader.cubeRetriever.getCube(
      publisherIdentity.key,
    ) as Cube;
    readerIdentity = await Identity.Construct(
      reader.veritumRetriever,
      identityRoot,
      { ...testCciOptions, subscribeRemoteChanges: false },
    );
    readerIdentity = readerIdentity;

    // Wait until the missing advertised post has failed once; this proves the
    // later success depends on a retry rather than the first request.
    await vi.waitFor((): void => {
      expect(
        reader.networkManager.scheduler.cubeRequestDetails(laterPostKey)?.lastTry?.timedOut,
      ).toBe(true);
    }, { timeout: 3000 });

    let fullyParsed: boolean = false;
    void readerIdentity.fullyParsed.then((): void => { fullyParsed = true; });
    await Promise.resolve();
    expect(fullyParsed).toBe(false);
    expect(readerIdentity.key).toEqual(publisherIdentity.key);
    expect(readerIdentity.getPostCount()).toBe(1);
    expect(readerIdentity.hasPost(olderPostKey)).toBe(false);

    // The later post's MYPOST reference is the only way to learn the older
    // post's key, so add it after the timeout and let Identity follow it.
    await publisher.cubeStore.addCube(laterPost);
    await readerIdentity.fullyParsed;

    expect(readerIdentity.hasPost(laterPostKey)).toBe(true);
    expect(readerIdentity.hasPost(olderPostKey)).toBe(true);
    expect(readerIdentity.getPostCount()).toBe(2);
    // verify the now-succeeded request has been removed from the request queue
    expect(reader.networkManager.scheduler.cubeAlreadyRequested(laterPostKey, false)).toBe(false);
  } finally {
    await readerIdentity?.shutdown();
    await publisherIdentity?.shutdown();
    const nodes: Promise<void>[] = [];
    if (readerNode) nodes.push(readerNode.shutdown());
    if (publisherNode) nodes.push(publisherNode.shutdown());
    await Promise.all(nodes);
  }
}, 15000);
