import type { Identity } from "../../cci/identity/identity";
import type { IdentityController } from "./identityController";
import { VerityView } from "../verityView";

export class LoginFormView extends VerityView {
  declare controller: IdentityController;

  constructor(
      controller: IdentityController,
      htmlTemplate: HTMLTemplateElement = document.getElementById(
        "verityLoginFormTemplate") as HTMLTemplateElement,

  ){
    super(controller, htmlTemplate);
    this.setEventHandlers();
  }

  //***
  // Submission handlers
  //***

  /**
   * Handle a traditional username/password login
   */
  performPasswordLogin(form: HTMLFormElement): Promise<Identity> {
    const username: string =
      (form.querySelector(".verityLoginUsernameInput") as HTMLInputElement).value;
    const password: string =
      (form.querySelector(".verityLoginPasswordInput") as HTMLInputElement).value;
    return this.controller.performPasswordLogin(username, password);
  }

  /**
   * Handle a bip39 recovery phrase login
   */
  performBip39Login(form: HTMLFormElement): Promise<Identity> {
    const recoveryPhrase: string =
      (form.querySelector(".verityLoginBip39Input") as HTMLInputElement).value;
    return this.controller.performBip39Login(recoveryPhrase);
  }


  //***
  // PRIVATE setup helpers
  //***

  private setEventHandlers(): void {
    // Password login form
    const passwordForm: HTMLFormElement = this.renderedView.querySelector(
      ".verityLoginPasswordForm");
    passwordForm.addEventListener("submit", (event) => {
      event.preventDefault();
      this.performPasswordLogin(passwordForm);
    });

    // Bip39 login form
    const bip39Form: HTMLFormElement = this.renderedView.querySelector(
      ".verityLoginBip39Form");
    bip39Form.addEventListener("submit", (event) => {
      event.preventDefault();
      this.performBip39Login(bip39Form);
    });
  }
}
