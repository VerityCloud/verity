import type { NetworkManagerIf } from "../../../../src/core/networking/networkManagerIf";

import { Settings } from "../../../../src/core/settings";
import { NetConstants } from "../../../../src/core/networking/networkDefinitions";

import { unixtime } from "../../../../src/core/helpers/misc";

import { NetworkPeerIf } from '../../../../src/core/networking/networkPeerIf';
import { RequestScheduler } from "../../../../src/core/networking/cubeRetrieval/requestScheduler";
import { RoundrobinStrategy } from "../../../../src/core/networking/cubeRetrieval/requestStrategy";
import { CubeRequest } from "../../../../src/core/networking/cubeRetrieval/pendingRequest";

import { DummyNetworkManager } from "../../../../src/core/networking/testingDummies/dummyNetworkManager";
import { DummyNetworkPeer } from '../../../../src/core/networking/testingDummies/dummyNetworkPeer';

import { CoreCube } from "../../../../src/core/cube/coreCube";
import { CubeInfo } from "../../../../src/core/cube/cubeInfo";
import { CubeField } from "../../../../src/core/cube/cubeField";
import { CubeFieldType, CubeKey, CubeType, NotificationKey } from "../../../../src/core/cube/coreCube.definitions";
import { CubeStore } from "../../../../src/core/cube/cubeStore";
import { asNotificationKey } from "../../../../src/core/cube/keyUtil";

import { PeerDB } from "../../../../src/core/peering/peerDB";

import { requiredDifficulty, testCoreOptions } from "../../testcore.definition";

import { vi, describe, expect, it, test, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';

describe('RequestScheduler', () => {
  describe.each([
    true,
    false,
  ])('tests run as both full and light node', (lightNode) => {
    let scheduler: RequestScheduler;
    let cubeStore: CubeStore;
    let dummyNetworkManager: NetworkManagerIf;
    let dummyPeer: NetworkPeerIf;

    const testKey = Buffer.from("01".repeat(NetConstants.CUBE_KEY_SIZE), 'hex') as CubeKey;
    const testKey2 = Buffer.from("02".repeat(NetConstants.CUBE_KEY_SIZE), 'hex') as CubeKey;

    beforeEach(async () => {
      // Create a CubeStore
      // note: copying cubeStoreOptions here so we can manipulate them
      // within the tests without affecting subsequent tests
      cubeStore = new CubeStore(Object.assign({}, testCoreOptions));
      await cubeStore.readyPromise;

      // Create a dummy NetworkManager and a RequestScheduler
      dummyNetworkManager = new DummyNetworkManager(cubeStore, new PeerDB(), {
        lightNode: lightNode,  // test will be run for both cases
        requestInterval: 50,  // running requests 20 times per second totally is a sensible idea
        requestScaleFactor: 4,  // default value a the time of writing these tests
      });
      scheduler = dummyNetworkManager.scheduler;

      // having a mock peer
      dummyPeer = new DummyNetworkPeer(dummyNetworkManager);
      scheduler.networkManager.outgoingPeers = [dummyPeer];
    });

    afterEach(async () => {
      vi.clearAllMocks();
      await cubeStore.shutdown();
      scheduler.shutdown();
    });

    describe('requestCube()', () => {
      it(`should accept and fulfil a Cube request as a ${lightNode? 'light node':'full node'}`, async () => {
        // assert starting with no open requests
        expect((scheduler as any).requestedCubes.size).toEqual(0);  // spying on private attr
        // request a test Cube
        const cube = testCube();
        const promise = scheduler.requestCube(await cube.getKey());
        expect((scheduler as any).requestedCubes.size).toEqual(1);  // spying on private attr

        // simulate successful network retrieval
        scheduler.handleCubesDelivered([await cube.getBinaryData()], dummyPeer);

        const result = await promise;
        expect(result.key.equals(await cube.getKey())).toBeTruthy();
        // @ts-ignore spying on private attr
        expect(scheduler.requestedCubes.size).toEqual(0);
      });

      it('should return undefined when Cube requests time out', async () => {
        const promise = scheduler.requestCube(testKey, {scheduleIn: 0, timeout: 10});  // I fully expect you to fetch my Cube in 10ms
        await expect(promise).resolves.toBeUndefined();
      });

      it('can request from a user-defined node', async() => {
        // create some more mock peers
        const dummyPeer2 = new DummyNetworkPeer();
        const dummyPeer3 = new DummyNetworkPeer();
        const dummyPeer4 = new DummyNetworkPeer();
        const dummyPeer5 = new DummyNetworkPeer();
        scheduler.networkManager.outgoingPeers =
          [dummyPeer, dummyPeer2, dummyPeer3, dummyPeer4, dummyPeer5];

        // create a test Cube
        const cube = testCube();

        // request the Cube from a specific peer:
        // prepare spy
        const reqPeer1 = vi.spyOn(dummyPeer as any, 'sendCubeRequest');
        const reqPeer2 = vi.spyOn(dummyPeer2 as any, 'sendCubeRequest');
        const reqPeer3 = vi.spyOn(dummyPeer3 as any, 'sendCubeRequest');
        const reqPeer4 = vi.spyOn(dummyPeer4 as any, 'sendCubeRequest');
        const reqPeer5 = vi.spyOn(dummyPeer5 as any, 'sendCubeRequest');

        // perform request
        const promise = scheduler.requestCube(await cube.getKey(), {
          requestFrom: dummyPeer3, scheduleIn: 0, timeout: 100,
        });

        // simulate successful network retrieval by adding Cube
        await scheduler.networkManager.cubeStore.addCube(cube);
        const result = await promise;

        // ensure request was sent to the right peer
        expect(reqPeer1).not.toHaveBeenCalled();
        expect(reqPeer2).not.toHaveBeenCalled();
        expect(reqPeer3).toHaveBeenCalledTimes(1);
        expect(reqPeer4).not.toHaveBeenCalled();
        expect(reqPeer5).not.toHaveBeenCalled();
      });

      it('will retry requests if the first request fails', async () => {
        // test prep:
        // create some more mock peers
        const dummyPeer2 = new DummyNetworkPeer();
        const dummyPeer3 = new DummyNetworkPeer();
        scheduler.networkManager.outgoingPeers =
          [dummyPeer, dummyPeer2, dummyPeer3];

        // prepare spy
        const reqPeer1 = vi.spyOn(dummyPeer as any, 'sendCubeRequest');
        const reqPeer2 = vi.spyOn(dummyPeer2 as any, 'sendCubeRequest');
        const reqPeer3 = vi.spyOn(dummyPeer3 as any, 'sendCubeRequest');

        // use round robin peer selection for predictability
        scheduler.options.requestStrategy = new RoundrobinStrategy();

        // set network timeout to really really short for the first two peers
        // (for which we will simulate a negative response), but not for the
        // last one (for which we will simulate a positive response)
        dummyPeer.options.networkTimeoutMillis = 10;
        dummyPeer2.options.networkTimeoutMillis = 10;
        dummyPeer3.options.networkTimeoutMillis = 1000;

        // create a test Cube
        const cube = testCube();
        const key: CubeKey = await cube.getKey();

        // perform request
        const promise = scheduler.requestCube(key, {
          scheduleIn: 0, timeout: 2000,
        });

        // grab request object
        const req: CubeRequest = scheduler.cubeRequestDetails(key);
        expect(req.currentTry).toBe(undefined);
        expect(req.nextTry.settled).toBe(false);

        // Verify request round 1:
        // as we selected the roundrobin strategy, the scheduler will have sent
        // a request to the first dummy peer
        const firstTry: Promise<void> = req.nextTry.settledPromise;
        await firstTry;  // wait for first request to time out
        // expect request not to be settled yet
        expect(req.settled).toBe(false);
        expect(req.value).toBe(undefined);
        expect(req.currentTry.timedOut).toBe(true);
        expect(req.currentTry.peer).toBe(dummyPeer);
        // ensure request was sent to the right peer
        expect(reqPeer1).toHaveBeenCalledTimes(1);
        expect(reqPeer2).not.toHaveBeenCalled();
        expect(reqPeer3).not.toHaveBeenCalled();

        // Verify request round 2:
        // expect result not yet fulfilled
        const secondTry: Promise<void> = req.nextTry.settledPromise;
        await secondTry;  // wait for second request to time out
        expect(req.settled).toBe(false);
        expect(req.value).toBe(undefined);
        expect(req.currentTry.timedOut).toBe(true);
        // expect request to have been repeated to the next peer
        expect(req.currentTry.peer).toBe(dummyPeer2);
        // ensure request was sent to the right peer
        expect(reqPeer1).toHaveBeenCalledTimes(1);
        expect(reqPeer2).toHaveBeenCalledTimes(1);
        expect(reqPeer3).not.toHaveBeenCalled();
        // simulate empty response
        scheduler.handleCubesDelivered([], dummyPeer2);

        // Verify request round 3:
        const thirdTry: Promise<void> = req.nextTry.settledPromise;
        // Wait until the third attempt is actually sent before delivering its
        // response; a fixed sleep can race the scheduler's batching delay.
        await vi.waitFor((): void => { expect(reqPeer3).toHaveBeenCalledTimes(1); });

        // simulate successful network retrieval
        scheduler.handleCubesDelivered([await cube.getBinaryData()], dummyPeer3);
        await thirdTry;

        // expect request to have been repeated to the final peer
        expect(req.currentTry.peer).toBe(dummyPeer3);
        // ensure request was sent to the right peer
        expect(reqPeer1).toHaveBeenCalledTimes(1);
        expect(reqPeer2).toHaveBeenCalledTimes(1);
        expect(reqPeer3).toHaveBeenCalledTimes(1);

        // expect result to be fulfilled
        expect(req.settled).toBe(true);
        expect(req.value).toBeDefined();
        expect(req.value.key).toEqual(key);
      });

      it('will not retry requests after the request itself has timed out', async () => {
        // prepare cube
        const cube = testCube();
        const key: CubeKey = await cube.getKey();

        // prepare spy
        const reqPeer = vi.spyOn(dummyPeer as any, 'sendCubeRequest');

        // perform request with a very, *very* short timeout
        const promise = scheduler.requestCube(key, {
          scheduleIn: 0, timeout: 5,
        });
        // make network timeout much longer than request timeout to avoid retries
        dummyPeer.options.networkTimeoutMillis = 1000;

        // grab request object
        const req: CubeRequest = scheduler.cubeRequestDetails(key);

        // wait for request to time out
        await new Promise(resolve => setTimeout(resolve, 500));

        // expect request to be settled as failed
        expect(req.settled).toBe(true);
        expect(req.value).toBe(undefined);

        // assert only a single network request was sent as there was no
        // time for any retries
        expect(req.currentTry).toBeDefined();
        expect(req.lastTry).toBeUndefined();
        expect(reqPeer).toHaveBeenCalledTimes(1);
      });

      it('properly cleans up fulfilled requests', async () => {
        // prepare test
        const cube = testCube();
        const key: CubeKey = await cube.getKey();

        // perform request
        const promise = scheduler.requestCube(key, {
          scheduleIn: 0, timeout: 100,
        });
        expect(scheduler.existingCubeRequest(key)).toBeDefined();

        // simulate successful network retrieval
        scheduler.handleCubesDelivered([await cube.getBinaryData()], dummyPeer);
        await promise;

        expect(scheduler.existingCubeRequest(key)).toBeUndefined();
      });

      it('properly cleans up timed out requests', async () => {
        // prepare test
        const cube = testCube();
        const key: CubeKey = await cube.getKey();

        // perform request
        const promise = scheduler.requestCube(key, {
          scheduleIn: 0, timeout: 10,
        });
        expect(scheduler.existingCubeRequest(key)).toBeDefined();

        // wait for request to time out
        await new Promise(resolve => setTimeout(resolve, 100));

        expect(scheduler.existingCubeRequest(key)).toBeUndefined();
      });

      it('will return undefined if the scheduler is shut down before the Cube is received', async () => {
        // prepare test
        const cube = testCube();
        const key: CubeKey = await cube.getKey();

        // perform request
        const promise = scheduler.requestCube(key, {
          scheduleIn: 0, timeout: 1000000,
        });
        // allow some time for the request to actually be performed
        await new Promise(resolve => setTimeout(resolve, 100));

        // shut down the scheduler
        scheduler.shutdown();

        const result = await promise;
        expect(result).toBeUndefined();
      });

      it.todo('should not retry the same node more than once if others are available');
      // (must keep track of nodes already requested from I guess)

      it.todo('should never request a Cube from two nodes at once, not even as a full node');
    });

    describe(`requestNotification() as a ${lightNode? 'light node':'full node'}`, () => {
      it('should accept and fulfil a Notification request in direct Cube request mode', async () => {
        expect((scheduler as any).requestedNotifications.size).toEqual(0);  // spying on private attribute
        const promise: Promise<CubeInfo> = scheduler.requestNotifications(testKey, 0, undefined, true);
        expect((scheduler as any).requestedNotifications.size).toEqual(1);  // spying on private attribute

        // simulate successful network retrieval by delivering a matching notification Cube
        const contentField: CubeField =
          CubeField.RawContent(CubeType.FROZEN_NOTIFY, "Cubus notificationis");
        const notification = CoreCube.Frozen({
          fields: [
            contentField,
            CubeField.Notify(asNotificationKey(testKey)),
          ],
          requiredDifficulty,
        });
        const notificationBin: Buffer = await notification.getBinaryData();
        await scheduler.handleCubesDelivered([notificationBin], dummyPeer);

        const result = await promise;
        expect(result.key).toEqual(notification.getKeyIfAvailable());
        expect(result.getCube().getFirstField(
          CubeFieldType.NOTIFY).value).toEqual(testKey);
        expect(result.getCube().getFirstField(
          CubeFieldType.FROZEN_NOTIFY_RAWCONTENT)).toEqual(contentField);
        expect((scheduler as any).requestedCubes.size).toEqual(0);  // spying on private attribute
      });
    });

    describe(`scheduleNextRequest() and performCubeRequest() as a ${lightNode? 'light node':'full node'}`, () => {
      it('should schedule CubeRequests', async () => {
        // prepare spies
        // note! we cannot spy on performCubeRequest() directly, because it is
        // not called directly as a method; instead it is called as a callback
        // from within cubeRequestTimer.
        const performCubeRequest = vi.spyOn((scheduler as any).cubeRequestTimer, 'callback');
        const sendCubeRequest = vi.spyOn(dummyPeer as any, 'sendCubeRequest');

        scheduler.requestCube(testKey);
        await new Promise(resolve => setTimeout(resolve, 200));  // give it some time
        expect(performCubeRequest).toHaveBeenCalled();
        expect(sendCubeRequest).toHaveBeenCalled();
      });

      // this is no longer current --
      // TODO: write tests for scheduleKeyRequest() and performKeyRequest()
      // it('should schedule KeyRequests in full mode', async () => {
      //   scheduler.options.lightNode = false;
      //   scheduler.requestCube(testKey);
      //   await new Promise(resolve => setTimeout(resolve, 100));  // give it some time
      //   expect((scheduler.networkManager.onlinePeers[0] as unknown as mockNetworkPeer).
      //     called).toEqual("sendKeyRequests");
      // });

      it(`should group together multiple Cube requests as a ${lightNode? 'light node':'full node'}`, async() => {
        // prepare spies
        const performCubeRequest = vi.spyOn((scheduler as any).cubeRequestTimer, 'callback');
        const sendCubeRequest = vi.spyOn(dummyPeer as any, 'sendCubeRequest');

        // Make a request. It should not be executed immediately, but
        // instead be grouped together with the next one below.
        scheduler.requestCube(testKey);

        await new Promise(resolve => setTimeout(resolve, 80));
        // still within interactive delay, should not have been called yet
        expect(performCubeRequest).not.toHaveBeenCalled();
        expect(sendCubeRequest).not.toHaveBeenCalled();

        // Make another request, expect both requests to be performed together.
        scheduler.requestCube(testKey2);
        // call should still be performed within the original 100ms
        await new Promise(resolve => setTimeout(resolve, 40));
        expect(performCubeRequest).toHaveBeenCalledTimes(1);
        expect(sendCubeRequest).toHaveBeenCalledTimes(1);
      });

      it('should correctly calculate the request scale factor', () => {
        // mock one single online peer, thus no request scaling
        scheduler.networkManager.outgoingPeers = [new DummyNetworkPeer()];
        // @ts-ignore testing private method
        expect(scheduler.calcRequestScaleFactor()).toBe(1);

        // mock MAXIMUM_CONNECTIONS online peers, thus full request scaling
        scheduler.networkManager.outgoingPeers =
          Array(Settings.MAXIMUM_CONNECTIONS).fill(new DummyNetworkPeer());
        // @ts-ignore testing private method
        expect(scheduler.calcRequestScaleFactor()).toBe(0.25);
      });
    });

    describe(`handleKeysOffered() as ${lightNode ? 'light node' : 'full node'}`, () => {
      it('should ignore cubes that do not meet the retention policy', async () => {
        await cubeStore.readyPromise;

        // set options for this test
        cubeStore.options.enableCubeRetentionPolicy = true;

        // sculpt a test Cube
        const date = 148302000;
        const oldCube: CoreCube = CoreCube.Frozen({
          fields: [
            CubeField.RawContent(CubeType.FROZEN, "Viva Malta Repubblika!"),
            CubeField.Date(date),
          ],
          requiredDifficulty,
        });
        const oldCubeInfo: CubeInfo = await oldCube.getCubeInfo();
        expect(oldCubeInfo.date).toBe(date);

        // prepare to spy on method calls
        const performCubeRequest = vi.spyOn((scheduler as any).cubeRequestTimer, 'callback');
        const sendCubeRequest = vi.spyOn(dummyPeer as any, 'sendCubeRequest');

        // perform test
        await scheduler.handleKeysOffered([oldCubeInfo], dummyPeer);

        // assertions
        expect(performCubeRequest).not.toHaveBeenCalled();
        expect(scheduler.cubeAlreadyRequested(oldCubeInfo.key)).toBeFalsy();
        expect(dummyPeer.sendCubeRequest).not.toHaveBeenCalled();
      });

      it('should request cubes that are not in storage and meet the retention policy', async () => {
        // set options for this test
        cubeStore.options.enableCubeRetentionPolicy = true;

        // sculpt a test Cube
        const testCube: CoreCube = CoreCube.Frozen({
          fields: [
            CubeField.RawContent(CubeType.FROZEN, "Cubus sum"),
          ],
          requiredDifficulty: Settings.REQUIRED_DIFFICULTY,  // running on full difficulty due to issue Github#134
        });
        const testCubeInfo: CubeInfo = await testCube.getCubeInfo();

        // if we are a light node, the Cubes must have been requested locally
        if (scheduler.options.lightNode) {
            scheduler.requestCube(testCubeInfo.key);
        }

        // prepare to spy on method calls
        // note: spying on performCubeRequest directly as in this context
        // it is called directly by scheduler.handleKeysOffered() and not
        // scheduled / called back to.
        const performCubeRequest = vi.spyOn((scheduler as any), 'performCubeRequest');
        const sendCubeRequest = vi.spyOn(dummyPeer as any, 'sendCubeRequest');

        // perform test
        await scheduler.handleKeysOffered([testCubeInfo], dummyPeer);

        // assertions
        expect(scheduler.cubeAlreadyRequested(testCubeInfo.key)).toBeTruthy();
        expect(performCubeRequest).toHaveBeenCalled();
        expect(sendCubeRequest).toHaveBeenCalled();
      });

      it('should request cubes that win the cube contest', async () => {
        // sculpt test Cubes:
        // an old one already in store...
        const oldCube: CoreCube = CoreCube.PIC({
          fields: [
            CubeField.RawContent(CubeType.PIC, "Cubus perpetuus immutabilis sum"),
            CubeField.Date(unixtime() - 315360000),  // sculpted ten years ago
          ],
          requiredDifficulty,
        });
        await cubeStore.addCube(oldCube);
        // ... and a new one that will be offered to us
        const newCube: CoreCube = CoreCube.PIC({
          fields: [
            CubeField.RawContent(CubeType.PIC, "Cubus perpetuus immutabilis sum"),
            CubeField.Date(unixtime()),  // sculpted right now
          ],
          requiredDifficulty,
        });
        const testCubeInfo = await newCube.getCubeInfo();

        // if we are a light node, the Cubes must have been requested locally
        if (scheduler.options.lightNode) scheduler.requestCube(testCubeInfo.key);

        // prepare to spy on method calls
        // note: spying on performCubeRequest directly as in this context
        // it is called directly by scheduler.handleKeysOffered() and not
        // scheduled / called back to.
        const performCubeRequest = vi.spyOn((scheduler as any), 'performCubeRequest');
        const sendCubeRequest = vi.spyOn(dummyPeer as any, 'sendCubeRequest');

        // perform test
        await scheduler.handleKeysOffered([testCubeInfo], dummyPeer);

        // assertions
        expect(scheduler.cubeAlreadyRequested(testCubeInfo.key)).toBeTruthy();
        expect(performCubeRequest).toHaveBeenCalled();
        expect(sendCubeRequest).toHaveBeenCalled();
      });

      it('should not request cubes that lose the cube contest', async () => {
        // sculpt test Cubes:
        // a new one already in store...
        const newCube: CoreCube = CoreCube.PIC({
          fields: [
            CubeField.RawContent(CubeType.PIC, "Cubus perpetuus immutabilis sum"),
            CubeField.Date(unixtime()),  // sculpted right now
          ],
          requiredDifficulty,
        });
        await cubeStore.addCube(newCube);
        // ... and an older one that will be offered to us
        const oldCube: CoreCube = CoreCube.PIC({
          fields: [
            CubeField.RawContent(CubeType.PIC, "Cubus perpetuus immutabilis sum"),
            CubeField.Date(unixtime() - 315360000),  // sculpted ten years
          ],
          requiredDifficulty,
        });
        const testCubeInfo = await oldCube.getCubeInfo();

        // prepare to spy on method calls
        const performCubeRequest = vi.spyOn((scheduler as any).cubeRequestTimer, 'callback');
        const sendCubeRequest = vi.spyOn(dummyPeer as any, 'sendCubeRequest');

        // perform test
        await scheduler.handleKeysOffered([testCubeInfo], dummyPeer);

        // assertions
        expect(scheduler.cubeAlreadyRequested(testCubeInfo.key)).toBeFalsy();
        expect(performCubeRequest).not.toHaveBeenCalled();
        expect(sendCubeRequest).not.toHaveBeenCalled();
      });
    });  // handleKeysOffered()

    describe('handleCubesDelivered', () => {
      it('will accept multiple requested Cubes at once', async () => {
        // prepare two Cubes
        const cube1: CoreCube = CoreCube.Create({
          fields: CubeField.RawContent(CubeType.FROZEN, "Cubus sum"),
          requiredDifficulty,
        });
        const cube1Bin: Buffer = await cube1.getBinaryData();
        const cube1Key: CubeKey = await cube1.getKey();

        const cube2: CoreCube = CoreCube.Create({
          fields: CubeField.RawContent(CubeType.FROZEN, "Alius cubus sum"),
          requiredDifficulty,
        });
        const cube2Bin: Buffer = await cube2.getBinaryData();
        const cube2Key: CubeKey = await cube2.getKey();

        // register requests for both Cubes
        scheduler.requestCube(cube1Key);
        scheduler.requestCube(cube2Key);

        // run test
        scheduler.handleCubesDelivered([cube1Bin, cube2Bin], dummyPeer);

        // expect both Cubes to have been accepted
        expect(cubeStore.hasCube(cube1Key)).toBeTruthy();
        expect(cubeStore.hasCube(cube2Key)).toBeTruthy();
      });

      it.todo('write more tests');
    });  // handleCubesDelivered()
  });  //tests run as both full and light node // mock-based unit tests
});


function testCube(): CoreCube {
  const contentField: CubeField =
    CubeField.RawContent(CubeType.FROZEN, "Cubus sum");
  const cube = CoreCube.Frozen({
    fields: contentField,
    requiredDifficulty,
  });
  return cube;
}
