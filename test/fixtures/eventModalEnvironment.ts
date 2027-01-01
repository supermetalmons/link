import type {
  EventPrizeId,
  EventPrizeSelections,
  EventRecord,
} from "../../src/connection/connectionModels";
import { getCurrentViewUrl } from "../../src/navigation/routeState";

export type PendingRequest = {
  kind: string;
  args: unknown[];
  resolve: (value?: unknown) => void;
  reject: (error: Error) => void;
};
export const environment = {
  requests: [] as PendingRequest[],
  events: [] as {
    eventId: string;
    active: boolean;
    update: (event: EventRecord | null) => void;
    fail: () => void;
  }[],
  freshness: [] as {
    eventId: string;
    active: boolean;
    update: (fresh: boolean) => void;
  }[],
  selections: [] as {
    active: boolean;
    eventId: string;
    update: (value: EventPrizeSelections) => void;
  }[],
  fresh: true,
  canonicalIds: {} as Record<string, string>,
  deferredCanonicalIds: false,
  stashedProfiles: {} as Record<string, unknown>,
  popups: [] as string[],
  cards: [] as { profile: unknown; name: string }[],
  copies: [] as string[],
  connections: [] as string[],
  alerts: [] as string[],
  prompts: [] as string[],
  promptAnswers: [] as (string | null)[],
  confirmations: [] as string[],
  confirmAnswers: [] as boolean[],
};
const request = (kind: string, ...args: unknown[]): Promise<unknown> =>
  new Promise((resolve, reject) =>
    environment.requests.push({ kind, args, resolve, reject }),
  );

export const eventClient = {
  subscribeToEvent(
    eventId: string,
    update: (event: EventRecord | null) => void,
    fail: () => void,
  ) {
    const subscription = { eventId, active: true, update, fail };
    environment.events.push(subscription);
    return () => {
      subscription.active = false;
    };
  },
  subscribeToEventFreshness(eventId: string, update: (fresh: boolean) => void) {
    const subscription = { eventId, active: true, update };
    environment.freshness.push(subscription);
    update(environment.fresh);
    return () => {
      subscription.active = false;
    };
  },
  subscribeToEventPrizeSelections(
    eventId: string,
    update: (value: EventPrizeSelections) => void,
  ) {
    const subscription = { eventId, active: true, update };
    environment.selections.push(subscription);
    update({});
    return () => {
      subscription.active = false;
    };
  },
  joinEvent: (id: string) => request("join", id),
  leaveEvent: (id: string) => request("leave", id),
  syncEventState: (id: string) => request("sync", id),
  toggleEventPrizeSelection: (id: string, prizeId: EventPrizeId) =>
    request("prize", id, prizeId),
  postponeEventStart: (id: string, minutes: number) =>
    request("postpone", id, minutes),
  removeEventParticipant: (id: string, profileId: string) =>
    request("remove", id, profileId),
  disqualifyEventMatchWinners: (id: string, matchKey: string) =>
    request("disqualify", id, matchKey),
};
export const profileClient = {
  resolveProfileIds: (ids: readonly string[]) =>
    environment.deferredCanonicalIds
      ? request("canonical", ids)
      : Promise.resolve(ids.map((id) => environment.canonicalIds[id] ?? id)),
  getProfileById: (id: string) => request("profile", id),
  getProfileByLoginId: (id: string) => request("login", id),
};
export const inviteClient = {
  writeEventLinkToClipboard: (id: string, link?: string) => {
    if (id) environment.copies.push(link ?? getCurrentViewUrl());
  },
  connectToInvite: (id: string) => {
    environment.connections.push(id);
  },
};
export const openProfileSignInPopupForEvent = () => {
  environment.popups.push("signin");
};
export const showShinyCard = async (profile: unknown, name: string) => {
  environment.cards.push({ profile, name });
};
export const getStashedPlayerProfile = (id: string) =>
  environment.stashedProfiles[id];

export const isShinyCardVisible = () => false;
