import { ZwConfig } from "../../model/zwConfig";
import { logger } from "../../../../core/logger";
import { VerityView } from "../../../../webui/verityView";

import type { PostController, PostData } from "./postController";

import { loadTemplate } from "../../../../webui/helpers/dom";
import * as template from './postTemplate.html';
import { formatDate } from "../../../../webui/helpers/datetime";
import { UNKNOWNAVATAR } from "../../../../cci/identity/avatar";
loadTemplate(template);

export class PostView extends VerityView {
  private postList: HTMLUListElement;

  constructor(
      controller: PostController,
      htmlTemplate: HTMLTemplateElement = document.getElementById(
        "verityPostViewTemplate") as HTMLTemplateElement,
      show: boolean = false,
  ){
    super(controller, htmlTemplate);
    this.postList = this.renderedView.querySelector(".verityPostList") as HTMLUListElement;
    this.clearAll();
    if (!this.controller.identity) this.processNotLoggedIn();
    if (show) this.show();
  }

  clearAll() {
    this.postList.replaceChildren();
  }

  displayPost(data: PostData): void {
    // Get the post template from HTML and clone it
    const container = this.getOrCreateContainer(data);
    const li: HTMLLIElement = this.newFromTemplate(".verityPost") as HTMLLIElement;
    // save the display element to the PostData record
    data.displayElement = li;
    const form: HTMLFormElement =
      li.getElementsByTagName("form")[0] as HTMLFormElement;

    // Fill in this post's data
    // metadata
    li.setAttribute("data-cubekey", data.main.getKeyStringIfAvailable());
    form.setAttribute("data-cubekey", data.main.getKeyStringIfAvailable());
    li.setAttribute("data-timestamp", data.main.getDate().toString());
    // profile pic
    this.displayCubeProfilepic(data,
      li.getElementsByClassName("verityPostProfilePic")[0] as HTMLImageElement);
    // author
    this.displayCubeAuthor(data);
    // date
    const dateelem = li.getElementsByClassName("verityPostDate")[0] as HTMLElement;
    dateelem.textContent = formatDate(
      data.main.getDate(), undefined, this.controller.environment.locale);
    // post text
    const text: HTMLParagraphElement =
      li.getElementsByClassName("verityPostContent")[0] as HTMLParagraphElement;
    text.innerHTML = data.text; // Was sanitized in controller
    text.title = `Cube Key ${data.main.getKeyStringIfAvailable()}`;  // show cube key as tooltip

    // Configure reply input field
    const replyform: HTMLFormElement =
      li.getElementsByClassName("verityReplyForm")[0] as HTMLFormElement;
    if (!ZwConfig.ALLOW_ANONYMOUS_POSTS && !this.controller.identity) {
      // remove reply input if reply not possible
      replyform.remove();
      // add a bit of extra space instead
      text.style.marginBottom = "2rem";
    } else {
      // set up reply input for this post
      const replyfield: HTMLTextAreaElement =
        li.getElementsByClassName("verityPostInput")[0] as HTMLTextAreaElement;
      replyfield.setAttribute("maxlength", ZwConfig.MAXIMUM_POST_LENGTH.toString());
      replyfield.setAttribute("id", `verityReplyInput-${data.main.getKeyStringIfAvailable()}`);
      replyfield.setAttribute("style", `height: ${replyfield.scrollHeight}px;`);  // for auto-resize
      const replybutton: HTMLButtonElement =
        li.getElementsByClassName("verityPostButton")[0] as HTMLButtonElement
      replybutton.setAttribute("id", `replybutton-${data.main.getKeyStringIfAvailable()}`);
    }

    // Insert sorted by date
    let appended: boolean = false;
    for (const child of container.children) {
      const timestamp: string | null = child.getAttribute("data-timestamp");
      if (timestamp) {
        const childdate: number = parseInt(timestamp);
        if (childdate < data.main.getDate()) {
          container.insertBefore(li, child);
          appended = true;
          break;
        }
      }
    }
    if (!appended) container.appendChild(li);

    // Hide expand button if post needs no expanding
    // TODO BUGBUG: This needs to be recalculated on every viewport resize.
    //   Otherwise, the expand button may stay hidden even though content gets
    //   truncated after the window is resized.
    const expandButton: HTMLButtonElement = li.querySelector(".verityPostExpandButton");
    const postContent: HTMLElement = li.querySelector(".verityPostContent");
    if (postContent.scrollHeight <= postContent.clientHeight) {
      expandButton.remove();
    }
  }

  redisplayCubeAuthor(data: PostData): void {
    this.displayCubeAuthor(data);
    const profilepicCollection =
      data.displayElement.getElementsByClassName("verityPostProfilePic");
    if (!profilepicCollection) return;
    const profilepicElem = profilepicCollection[0] as HTMLImageElement;
    if (!profilepicElem) return;
    this.displayCubeProfilepic(data, profilepicElem);
  }

  private displayCubeAuthor(data: PostData) {
    // Get the HTML element the author of this post is displayed in.
    // Fail silently if there isn't any.
    const authorelementCollection =
      data.displayElement.getElementsByClassName("verityCubeAuthor");
    if (!authorelementCollection) return;
    const authorelement = authorelementCollection[0] as HTMLElement;
    if (!authorelement) return;
    authorelement.setAttribute("id", data.main.getKeyStringIfAvailable() + "-author");
    authorelement.setAttribute("class", "verityCubeAuthor");
    if (data.author?.keyString) authorelement.setAttribute("title", "MUC key " + data.author.keyString);
    authorelement.textContent = data.displayname;

    const subscribeButton: HTMLButtonElement =
    data.displayElement.getElementsByClassName("veritySubscribeButton")[0] as HTMLButtonElement;
    if (data.author && data.authorsubscribed !== "none") {
      subscribeButton.setAttribute("data-authorkey", data.author.keyString);
      if (data.authorsubscribed === "self") {  // own post
        subscribeButton.textContent = "You"
        subscribeButton.classList.add("active");
        subscribeButton.removeAttribute("onclick");
      }
      else {
        if (data.authorsubscribed) subscribeButton.classList.add("active");
        else subscribeButton.classList.remove("active");
      }
    } else {
      subscribeButton.setAttribute("style", "display: none");
    }
  }

  displayCubeProfilepic(data: PostData, profilepicelem: HTMLImageElement) {
    profilepicelem.setAttribute("src", data.author?.avatar?.render?.() ?? UNKNOWNAVATAR);
  }

  private getOrCreateContainer(data: PostData): HTMLUListElement {
    // Is this a reply?
    if (!data.superior || !data.superior.displayElement) {
      // No, just display it top level.
      return this.postList;
    }
    // Does this post already have a reply list?
    let replylist: HTMLUListElement | null =
      data.superior.displayElement.getElementsByTagName("ul").item(0);
    if (!replylist) {  // no? time to create one
        replylist = document.createElement('ul');
        replylist.setAttribute("class", "replyposts");
        data.superior.displayElement.appendChild(replylist);
    }
    return replylist;
  }

  processNotLoggedIn(): void {
    if (!ZwConfig.ALLOW_ANONYMOUS_POSTS) {
      const newPostForm: HTMLFormElement = this.renderedView.querySelector("#verityNewPostForm");
      this.disableInput(newPostForm);
    }
  }

  private disableInput(form: HTMLFormElement): void {
    try {
      const newPostTa: HTMLTextAreaElement = form.querySelector("textarea");
      newPostTa.disabled = true;
      newPostTa.value = "Please log in to post";
      const newPostButton: HTMLButtonElement = form.querySelector("button");
      newPostButton.disabled = true;
    } catch(e) {
      logger.error(`PostView.processNotLoggedIn(): Error manipulating DOM element, invalid template? Error: ${e}`);
    }
}
}
