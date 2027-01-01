import type { RouteState } from "../navigation/routeState";
import type { SessionTransitionRuntime } from "../session/sessionTransitionPort";
import type { GameClients } from "./gameConnectionPort";
import type { GameSessionState, PendingAutomatch } from "./gameSessionState";

interface AutomatchEffects {
  automatchClient: GameClients["automatchClient"];
  inviteClient: Pick<GameClients["inviteClient"], "connectToAutomatch">;
  getSessionGuard(): () => boolean;
  currentRoute(): RouteState;
  transition: SessionTransitionRuntime["transition"];
  transitionToHome: SessionTransitionRuntime["transitionToHome"];
  batch(work: () => void): void;
  showWaiting(): void;
  clearWaiting(): void;
}

export function createAutomatchFlow(
  session: GameSessionState,
  effects: AutomatchEffects,
) {
  const { automatchClient, inviteClient, batch } = effects;

  function dismiss() {
    if (!session.pendingAutomatch) return;
    session.pendingAutomatch = null;
    session.isWaitingForInviteToGetAccepted = false;
    batch(effects.clearWaiting);
  }

  function recover() {
    dismiss();
    const route = effects.currentRoute();
    return route.mode === "invite"
      ? effects.transitionToHome({ forceMatchScopeReset: true })
      : effects.transition(route, { force: true, skipNavigation: true });
  }

  async function start(onPending?: (inviteId: string) => void) {
    const request: PendingAutomatch = { inviteId: null };
    const active = effects.getSessionGuard();
    const current = () => active() && session.pendingAutomatch === request;
    session.pendingAutomatch = request;
    session.isWaitingForInviteToGetAccepted = true;
    batch(effects.showWaiting);

    const response = await automatchClient.automatch().catch(() => null);
    if (!current()) return;
    if (!response?.ok) return recover();
    if (response.mode === "pending" && request.cancellation) {
      await request.cancellation;
      if (!current()) return;
    }
    batch(() => {
      if (response.mode === "pending") onPending?.(response.inviteId);
      if (!current()) return;
      request.inviteId = response.inviteId;
      session.isWaitingForInviteToGetAccepted = response.mode === "pending";
      inviteClient.connectToAutomatch(response.inviteId);
    });
  }

  function cancel(profileCurrent: () => boolean, onRetry: () => void) {
    const request = session.pendingAutomatch;
    if (request?.cancellation) return request.cancellation;
    const active = effects.getSessionGuard();
    const cancellation = automatchClient
      .cancelAutomatch()
      .catch(() => null)
      .then((result) => {
        if (!active() || session.pendingAutomatch !== request) return;
        if (!request && !profileCurrent()) return;
        if (result?.ok) return recover();
        if (request) delete request.cancellation;
        onRetry();
      });
    if (request) request.cancellation = cancellation;
    return cancellation;
  }

  return { start, cancel, dismiss };
}
