// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { VerityUI } from "../../../../src/webui/verityUI";
import { PostController } from "../../../../src/app/zw/webui/post/postController";
import { makePost } from "../../../../src/app/zw/model/zwUtil";
import type { NavItem } from "../../../../src/webui/navigation/navigationDefinitions";
import { VerityNode } from "../../../../src/cci/verityNode";
import { Identity } from "../../../../src/cci/identity/identity";
import type { Cube } from "../../../../src/cci/cube/cube";
import type { CubeKey } from "../../../../src/core/cube/coreCube.definitions";
import { NetworkPeerIf } from "../../../../src/core/networking/networkPeerIf";
import { SupportedTransports } from "../../../../src/core/networking/networkDefinitions";
import { Peer } from "../../../../src/core/peering/peer";
import { WebSocketAddress } from "../../../../src/core/peering/addressing";
import { testCciOptions } from "../../../cci/testcci.definitions";
import { loadZwTemplate } from "../ui/zwUiTestSetup";

/**
 * A user logs into ZW on a second device while their Identity advertises a
 * later post that is missing, as it hasn't actually been published yet.
 * That later post refers to an earlier post, which is available but not
 * directly advertised through the Identity root.
 * Once the later post arrives, the feed must render both posts.
 *
 * If the app were not to receive the continued retrieval result, the user would see
 * an incomplete feed even though the missing content later becomes available.
 */
it('recovers the rest of the post list after a missing post becomes available', async () => {
  await loadZwTemplate();
  const myNetwork: NavItem = {
    controller: PostController,
    navAction: PostController.prototype.navWot,
    text: "My Network",
    exclusive: true,
  };
  const remote: VerityNode = await VerityNode.Create({
    ...testCciOptions, autoConnect: false, lightNode: true,
    transports: new Map([[SupportedTransports.ws, 18267]]),
  });
  const ui: VerityUI = await VerityUI.Construct({
    ...testCciOptions, autoConnect: false, lightNode: true, startupAnimation: false,
    transports: new Map([[SupportedTransports.ws, 18268]]),
    requestTimeout: 250, interactiveRequestDelay: 5, networkTimeoutMillis: 100,
    requestInterval: 30,
    navItems: [myNetwork], initialNav: myNetwork,
  });
  const author: Identity = await Identity.Create(remote.veritumRetriever,
    'late-reader', 'test password', { ...testCciOptions, subscribeRemoteChanges: false });
  author.name = 'late-reader';
  try {
    // Keep the older ZW post on the publisher, and let the missing ZW post
    // reveal its key through the same MYPOST relationship used by the app.
    const older: Cube = await makePost('earlier', {
      requiredDifficulty: 0,
      store: remote.cubeStore,
    });
    const olderKey: CubeKey = await older.getKey();
    author.addPost(olderKey);
    const missing: Cube = await makePost('later', {
      id: author,
      requiredDifficulty: 0,
    });
    const key: CubeKey = await missing.getKey();
    // The Identity advertises only the missing post; its MYPOST field is the
    // only way for the reader to discover the earlier one.
    author.removePost(olderKey);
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

    // The ZW feed has requested the advertised post and seen its first timeout.
    await vi.waitFor((): void => {
      expect(ui.node.networkManager.scheduler.cubeRequestDetails(key)?.lastTry?.timedOut).toBe(true);
    }, { timeout: 3000 });
    expect(ui.currentController).toBeInstanceOf(PostController);
    // Neither ZW post should appear while the advertised Cube is still absent.
    expect(document.querySelector(`.verityPost[data-cubekey="${key.toString('hex')}"]`)).toBeNull();
    expect(document.querySelector(`.verityPost[data-cubekey="${olderKey.toString('hex')}"]`)).toBeNull();

    // Publish the missing middle post only after the reader has timed out at
    // least once; its embedded reference reveals the older post's key.
    await remote.cubeStore.addCube(missing);
    // Assert the app's post elements and payloads, not just Identity state.
    await vi.waitFor((): void => {
      const laterElement: HTMLElement | null = document.querySelector<HTMLElement>(
        `.verityPost[data-cubekey="${key.toString('hex')}"]`,
      );
      const olderElement: HTMLElement | null = document.querySelector<HTMLElement>(
        `.verityPost[data-cubekey="${olderKey.toString('hex')}"]`,
      );
      expect(laterElement?.querySelector('.verityPostContent')?.textContent).toBe('later');
      expect(olderElement?.querySelector('.verityPostContent')?.textContent).toBe('earlier');
    }, { timeout: 5000 });
  } finally {
    await ui.currentController?.shutdown(false, false);
    await ui.identity?.shutdown();
    await author.shutdown();
    await Promise.all([remote.shutdown(), ui.node.shutdown()]);
  }
}, 15000);
