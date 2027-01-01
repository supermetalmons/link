import { isAutoInviteId } from "@mons/shared/ids";
import type { GameSessionPresentation } from "@mons/shared/game-sessions";
import type { RouteState } from "../navigation/routeState";
import type { AuthClient } from "./authClient";
import type { ConnectionServices } from "./browserConnectionServices";

type InviteServices = Pick<
  ConnectionServices,
  | "getCurrentRouteState"
  | "generateNewInviteId"
  | "getCurrentViewUrl"
  | "transition"
  | "window"
  | "document"
  | "navigator"
  | "console"
  | "createInviteViaApi"
>;
type InviteDependencies = {
  auth: Pick<AuthClient, "signIn" | "getUserBoundAuthTokenProvider">;
  getPlayerPresentation(): GameSessionPresentation;
  createSessionGuard(): () => boolean;
  notifyNavigationGamesChanged(): void;
};

export class InviteClient {
  private readonly services: InviteServices;
  private readonly deps: InviteDependencies;
  private createdInviteId: string | null = null;
  private pendingInviteCreation: {
    inviteId: string;
    promise: Promise<boolean>;
  } | null = null;

  constructor(services: InviteServices, deps: InviteDependencies) {
    this.services = services;
    this.deps = deps;
  }

  resetMatch() {
    this.createdInviteId = null;
  }

  clearPendingCreation() {
    this.pendingInviteCreation = null;
  }

  private buildInviteRouteTarget(
    inviteId: string,
    autojoin: boolean,
  ): RouteState {
    return {
      mode: "invite",
      path: inviteId,
      inviteId,
      snapshotId: null,
      eventId: null,
      autojoin,
    };
  }

  public connectToInvite(inviteId: string) {
    void this.transitionToInvite(inviteId);
  }

  public connectToAutomatch(inviteId: string) {
    void this.transitionToInvite(inviteId, true);
  }

  public didClickInviteButton(completion: (success: boolean) => void): void {
    const route = this.services.getCurrentRouteState();
    const create =
      !this.createdInviteId &&
      (route.mode === "home" || route.mode === "event");
    const inviteId =
      this.createdInviteId ??
      (create
        ? this.services.generateNewInviteId()
        : (route.inviteId ?? route.path));
    if (!inviteId) return completion(false);
    if (this.services.window) {
      this.writeLinkToClipboard(
        this.services.window.location.origin + "/" + inviteId,
        "failed-to-copy-invite-link",
      );
    }
    if (create) this.createNewMatchInvite(inviteId, completion);
    else completion(true);
  }

  public writeEventLinkToClipboard(eventId: string, link?: string): void {
    if (typeof this.services.window === "undefined" || !eventId) {
      return;
    }
    this.writeLinkToClipboard(
      link ?? this.services.getCurrentViewUrl(),
      "failed-to-copy-event-link",
    );
  }

  private writeLinkToClipboard(link: string, warningLabel: string): void {
    const clipboard = this.services.navigator.clipboard;
    if (clipboard && typeof clipboard.writeText === "function") {
      void clipboard.writeText(link).catch((error) => {
        const didCopy = this.writeInviteLinkWithLegacyClipboardApi(link);
        if (!didCopy && import.meta.env?.DEV) {
          this.services.console.warn(warningLabel, error);
        }
      });
      return;
    }
    this.writeInviteLinkWithLegacyClipboardApi(link);
  }

  private writeInviteLinkWithLegacyClipboardApi(link: string): boolean {
    if (
      typeof this.services.document === "undefined" ||
      !this.services.document.body
    ) {
      return false;
    }
    const textArea = this.services.document.createElement("textarea");
    textArea.value = link;
    textArea.setAttribute("readonly", "true");
    textArea.style.position = "fixed";
    textArea.style.top = "0";
    textArea.style.left = "-9999px";
    textArea.style.opacity = "0";
    this.services.document.body.appendChild(textArea);
    textArea.focus();
    textArea.select();
    let didCopy: boolean;
    try {
      didCopy = this.services.document.execCommand("copy");
    } catch {
      didCopy = false;
    }
    this.services.document.body.removeChild(textArea);
    return didCopy;
  }

  private async transitionToInvite(
    inviteId: string,
    autojoin = isAutoInviteId(inviteId),
  ): Promise<void> {
    const target = this.buildInviteRouteTarget(inviteId, autojoin);
    await Promise.resolve();
    await this.services.transition(target);
  }

  public hasPendingInviteCreationFor(inviteId: string): boolean {
    return this.pendingInviteCreation?.inviteId === inviteId;
  }

  async waitForPendingInviteCreation(
    inviteId: string,
    isCurrent: () => boolean,
  ): Promise<boolean> {
    const pendingInviteCreation = this.pendingInviteCreation;
    if (!pendingInviteCreation || pendingInviteCreation.inviteId !== inviteId) {
      return false;
    }
    const didCreateInvite = await pendingInviteCreation.promise;
    if (!isCurrent()) {
      return false;
    }
    if (this.pendingInviteCreation === pendingInviteCreation) {
      this.pendingInviteCreation = null;
    }
    return didCreateInvite;
  }

  private createNewMatchInvite(
    inviteId: string,
    completion: (success: boolean) => void,
  ): void {
    const sessionGuard = this.deps.createSessionGuard();
    void this.deps.auth.signIn().then((uid) => {
      if (!uid || !sessionGuard()) {
        this.services.console.log("failed to sign in");
        completion(false);
        return;
      }
      this.pendingInviteCreation = {
        inviteId,
        promise: this.createInvite(uid, inviteId),
      };
      this.createdInviteId = inviteId;
      completion(true);
      void this.transitionToInvite(inviteId);
    });
  }

  public async createInvite(uid: string, inviteId: string): Promise<boolean> {
    try {
      const tokenProvider = this.deps.auth.getUserBoundAuthTokenProvider(uid);
      const response = await this.services.createInviteViaApi(
        {
          operationId: crypto.randomUUID(),
          inviteId,
          ...this.deps.getPlayerPresentation(),
        },
        tokenProvider,
      );
      tokenProvider.assertCurrentUser();
      if (response.hostId !== uid || response.inviteId !== inviteId) {
        throw new Error("invite-create-response-mismatch");
      }
      this.deps.notifyNavigationGamesChanged();
    } catch (error) {
      this.services.console.error("Error creating match and invite:", error);
      return false;
    }
    this.services.console.log("Match and invite created successfully");
    return true;
  }
}
