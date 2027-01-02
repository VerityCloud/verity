// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { VerityUI } from "../../../../src/webui/verityUI";
import { VerityNode } from "../../../../src/cci/verityNode";
import { Identity } from "../../../../src/cci/identity/identity";
import { Cube, cciFamily } from "../../../../src/cci/cube/cube";
import { VerityField } from "../../../../src/cci/cube/verityField";
import { RelationshipType } from "../../../../src/cci/cube/relationship";
import { CubeKey } from "../../../../src/core/cube/coreCube.definitions";
import { NetworkPeerIf } from "../../../../src/core/networking/networkPeerIf";
import { SupportedTransports } from "../../../../src/core/networking/networkDefinitions";
import { Peer } from "../../../../src/core/peering/peer";
import { WebSocketAddress } from "../../../../src/core/peering/addressing";
import { testCciOptions } from "../../../cci/testcci.definitions";
import { loadZwTemplate } from "../ui/zwUiTestSetup";

/**
 * A second device logs in while the first device has only the profile and
 * the oldest post. The advertised post linking them appears after login.
 * The profile must remain usable during the outage, then discover the older
 * post over loopback without a second login or a change to the profile.
 */
it('recovers the rest of the post list after a missing post becomes available', async () => {
  await loadZwTemplate();
  const remote: VerityNode = await VerityNode.Create({
    ...testCciOptions, autoConnect: false, lightNode: true,
    transports: new Map([[SupportedTransports.ws, 18267]]),
  });
  const ui: VerityUI = await VerityUI.Construct({
    ...testCciOptions, autoConnect: false, lightNode: true, startupAnimation: false,
    transports: new Map([[SupportedTransports.ws, 18268]]),
    requestTimeout: 250, interactiveRequestDelay: 5, networkTimeoutMillis: 100,
    requestInterval: 30,
  });
  const author: Identity = await Identity.Create(remote.veritumRetriever,
    'late-reader', 'test password', { ...testCciOptions, subscribeRemoteChanges: false });
  try {
    // Only the missing middle link contains the older key.
    const older: Cube = Cube.Create({ ...testCciOptions, family: cciFamily, fields: [VerityField.Payload('earlier')] });
    await remote.cubeStore.addCube(older);
    const olderKey: CubeKey = await older.getKey();
    const missing: Cube = Cube.Create({ ...testCciOptions, family: cciFamily, fields: [
      VerityField.Payload('later'), VerityField.RelatesTo(RelationshipType.MYPOST, olderKey),
    ] });
    const key: CubeKey = await missing.getKey();
    author.addPost(key);
    await author.store();

    // Neither node performs full-node sync. Log in through the UI so the
    // reader must explicitly request the advertised post over loopback.
    const peer: NetworkPeerIf = ui.node.networkManager.connect(new Peer(new WebSocketAddress('127.0.0.1', 18267)));
    await peer.onlinePromise;
    document.querySelector<HTMLElement>('.verityIdentityLoginLink').click();
    await vi.waitFor((): void => { expect(document.querySelector('.verityLoginUsernameInput')).toBeTruthy(); });
    document.querySelector<HTMLInputElement>('.verityLoginUsernameInput').value = 'late-reader';
    document.querySelector<HTMLInputElement>('.verityLoginPasswordInput').value = 'test password';
    document.querySelector<HTMLButtonElement>('.verityLoginPasswordSubmitButton').click();

    // Login's full-parse promise stays pending while its advertised post is
    // unavailable, even though its retry attempts continue in the background.
    await vi.waitFor((): void => {
      expect(ui.node.networkManager.scheduler.cubeRequestDetails(key)?.lastTry?.timedOut).toBe(true);
    }, { timeout: 3000 });
    // Login is usable while the post is still absent; parsing remains pending.
    await vi.waitFor((): void => { expect(ui.identity?.key).toEqual(author.key); }, { timeout: 3000 });
    let fullyParsed: boolean = false;
    void ui.identity.fullyParsed.then((): void => { fullyParsed = true; });
    await Promise.resolve();
    expect(fullyParsed).toBe(false);
    expect(ui.identity.hasPost(olderKey)).toBe(false);
    // Publish the missing middle post only after the reader has timed out at
    // least once; its embedded reference reveals the older post's key.
    await remote.cubeStore.addCube(missing);
    await vi.waitFor((): void => { expect(ui.identity?.key).toEqual(author.key); }, { timeout: 3000 });
    await ui.identity.fullyParsed;
    await vi.waitFor((): void => { expect(ui.identity.hasPost(olderKey)).toBe(true); }, { timeout: 3000 });
    expect(ui.identity.getPostCount()).toBe(2);
    // The successful retry must leave no stale request for the middle post.
    expect(ui.node.networkManager.scheduler.cubeAlreadyRequested(key, false)).toBe(false);
  } finally {
    await ui.identity?.shutdown();
    await author.shutdown();
    await Promise.all([remote.shutdown(), ui.node.shutdown()]);
  }
}, 15000);
