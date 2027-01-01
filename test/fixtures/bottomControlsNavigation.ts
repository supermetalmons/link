import * as session from "../../src/session/AppSessionManager";
import * as modal from "../../src/ui/event/modalState";
import * as navigation from "../../src/navigation/appNavigation";
import {
  getCurrentRouteState,
  getRoutePathForTarget,
} from "../../src/navigation/routeState";
import {
  inviteClient,
  fullRoute,
  environment,
  type FixtureRoute,
} from "./bottomControlsEnvironment";

inviteClient.connectToInvite = (inviteId) => {
  environment.calls.push(["connect", inviteId]);
  void session.transition({
    mode: "invite",
    path: inviteId,
    inviteId,
    eventId: null,
    snapshotId: null,
    autojoin: false,
  });
};
navigation.replaceRoutePath("/event-game-1");
session.initializeAppSessionManager();

export const navigate = (route: FixtureRoute) =>
  navigation.pushRoutePath(getRoutePathForTarget(fullRoute(route)));
export const openEvent = modal.openEventModal;
export const dismissEvent = modal.closeEventModal;
export function launchEventGame(inviteId: string) {
  const route = getCurrentRouteState();
  if (route.mode === "invite" && route.inviteId === inviteId) {
    return modal.closeEventModal({ reason: "launch_game" });
  }
  modal.prepareEventModalGameLaunch(inviteId);
  inviteClient.connectToInvite(inviteId);
}
export const navigationState = () => ({
  route: getCurrentRouteState(),
  modal: modal.getEventModalState(),
  transitioning: session.isTransitionInProgress(),
  bootstraps: environment.bootstraps,
});
