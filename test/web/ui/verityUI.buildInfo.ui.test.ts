// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DummyNetworkManager } from '../../../src/core/networking/testingDummies/dummyNetworkManager';
import { PeerDB } from '../../../src/core/peering/peerDB';
import { CubeStore } from '../../../src/core/cube/cubeStore';
import { VerityOptions, VerityUI } from '../../../src/webui/verityUI';

import { testCciOptions } from '../../cci/testcci.definitions';
import { loadVerityBaseTemplate } from './uiTestSetup';

const testOptions: VerityOptions = {
  ...testCciOptions,
  requestTimeout: 100,
  startupAnimation: false,
};

const buildInfo: {
  appName: string;
  appVersion: string;
  appCommit: string;
  verityVersion: string;
  verityCommit: string;
} = {
  appName: 'sample-app',
  appVersion: '1.2.3',
  appCommit: '1234567890abcdef',
  verityVersion: '0.1.32',
  verityCommit: 'abcdef0123456789',
};

let ui: VerityUI | undefined;

/**
 * Creates a Web UI with an in-memory node and dummy network so the footer can
 * be observed without opening connections to peers.
 */
async function constructBuildInfoUi(showBuildInfo?: boolean): Promise<VerityUI> {
  const cubeStore: CubeStore = new CubeStore(testOptions);
  const peerDB: PeerDB = new PeerDB();
  const networkManager: DummyNetworkManager = new DummyNetworkManager(cubeStore, peerDB, testOptions);
  const options: VerityOptions = {
    ...testOptions,
    cubeStore,
    peerDB,
    networkManager,
  };
  if (showBuildInfo !== undefined) options.showBuildInfo = showBuildInfo;

  return VerityUI.Construct(options);
}

describe('Verity build information footer UI', () => {
  beforeEach(async () => {
    await loadVerityBaseTemplate();
    Object.defineProperty(globalThis, '__VERITY_BUILD_INFO__', {
      configurable: true,
      value: buildInfo,
    });
  });

  afterEach(() => {
    ui?.shutdown();
    ui = undefined;
    Reflect.deleteProperty(globalThis, '__VERITY_BUILD_INFO__');
  });

  /**
   * A web application has its package name, version and commit alongside
   * Verity's version and commit. With the option omitted, the footer is visible
   * and separates each project's version from its shortened commit with a
   * comma, while a middle dot separates the application from its library.
   * Hiding or misformatting this data by default can leave developers unsure
   * which built application and library they are running.
   */
  it('shows both projects with consistent version and commit formatting by default', async () => {
    ui = await constructBuildInfoUi();

    const footer: HTMLElement = document.querySelector<HTMLElement>('#verityBuildInfo')!;
    expect(footer.hidden).toBe(false);
    expect(footer.textContent).toBe(
      'sample-app 1.2.3, commit 1234567 · using Verity version 0.1.32, commit abcdef0',
    );
  });

  /**
   * An application developer explicitly sets showBuildInfo to false before
   * release. The footer stays hidden and its build metadata is not inserted;
   * otherwise release builds would continue exposing development details.
   */
  it('hides the footer and omits its contents when explicitly disabled', async () => {
    ui = await constructBuildInfoUi(false);

    const footer: HTMLElement = document.querySelector<HTMLElement>('#verityBuildInfo')!;
    expect(footer.hidden).toBe(true);
    expect(footer.textContent).toBe('');
  });
});
