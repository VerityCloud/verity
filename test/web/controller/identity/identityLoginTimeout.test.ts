// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { DummyControllerContext } from '../../../../src/webui/testingDummies';
import { Identity } from '../../../../src/cci/identity/identity';
import { IDENTITY_LOGIN_RETRIEVAL_WAIT } from '../../../../src/webui/webuiSettings';
import { testCciOptions } from '../../../cci/testcci.definitions';

/** Build the same input fields used by the password login form. */
function passwordForm(username: string, password: string): HTMLFormElement {
  const form: HTMLFormElement = document.createElement('form');
  form.innerHTML = '<input class="verityLoginUsernameInput"><input class="verityLoginPasswordInput">';
  form.querySelector<HTMLInputElement>('.verityLoginUsernameInput').value = username;
  form.querySelector<HTMLInputElement>('.verityLoginPasswordInput').value = password;
  return form;
}

describe('IdentityController login retrieval wait', () => {
  /**
   * A user logs in while no matching Identity exists on the network. The
   * application sets a short wait, after which login should create an Identity
   * with the requested name. Without the deadline the login remains pending.
   */
  it('creates an Identity after the configured wait for a missing root', async () => {
    const context: DummyControllerContext = new DummyControllerContext({
      ...testCciOptions, identityLoginRetrievalWait: 0.1,
    });
    await context.identityController.ready;
    await context.node.readyPromise;
    try {
      // A missing root cannot resolve the login before its configured deadline.
      let complete: boolean = false;
      const login: Promise<void> = context.identityController.performPasswordLogin(passwordForm('new user', 'password'))
        .then((): void => { complete = true; });
      await new Promise<void>(resolve => setTimeout(resolve, 30));
      expect(complete).toBe(false);

      // Once the wait expires, the controller creates and logs in the Identity.
      await login;
      expect(context.identityController.identity.name).toBe('new user');
    } finally {
      await context.identityController.identityStore.shutdown();
      await context.node.shutdown();
    }
  });

  /**
   * An application leaves the login wait unspecified. The controller must use
   * the one-second default, so applications can rely on a consistent setting
   * without repeating it in their own configuration.
   */
  it('uses the configured default when the application supplies no wait', async () => {
    const context: DummyControllerContext = new DummyControllerContext(testCciOptions);
    await context.identityController.ready;
    await context.node.readyPromise;
    try {
      // Assert the default at the controller boundary, where applications
      // consume it, as well as at its configuration source.
      expect(IDENTITY_LOGIN_RETRIEVAL_WAIT).toBe(1);
      expect(context.identityController.options.identityLoginRetrievalWait).toBe(1);
    } finally {
      await context.identityController.identityStore.shutdown();
      await context.node.shutdown();
    }
  });

  /**
   * A user logs in with credentials whose Identity root is already stored.
   * The controller should load that Identity and preserve its display name,
   * rather than creating an empty replacement after the configured wait.
   */
  it('loads an existing Identity before the configured wait expires', async () => {
    const context: DummyControllerContext = new DummyControllerContext({
      ...testCciOptions, identityLoginRetrievalWait: 0.5,
    });
    await context.identityController.ready;
    await context.node.readyPromise;
    const existing: Identity = await Identity.Create(context.node.veritumRetriever, 'existing user', 'password', {
      ...testCciOptions, subscribeRemoteChanges: false,
    });
    try {
      // Store a profile whose name would differ from a newly created Identity.
      existing.name = 'Existing profile';
      await existing.store();

      // Login should recover that profile using the same credentials.
      await context.identityController.performPasswordLogin(passwordForm('existing user', 'password'));
      expect(context.identityController.identity.keyString).toBe(existing.keyString);
      expect(context.identityController.identity.name).toBe('Existing profile');
    } finally {
      await existing.shutdown();
      await context.identityController.identityStore.shutdown();
      await context.node.shutdown();
    }
  });
});
