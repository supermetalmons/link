import {
  apiEndpoints,
  type ApiPathRequest,
  type ApiPathResponse,
  type EventPath,
} from "@mons/shared/api-contracts";
import { indexPostRoutes, isApiRequest } from "./apiRoutes.ts";
import { normalizeRecordKey } from "@mons/shared/ids";
import { AuthApiFailure } from "./authErrors.ts";
import {
  createEvent,
  disqualifyEventMatchWinners,
  postponeEventStart,
  syncEventState,
  type EventControlDependencies,
} from "./eventOperations.ts";
import {
  joinEvent,
  leaveEvent,
  removeEventParticipant,
  toggleEventPrizeSelection,
  type EventParticipationDependencies,
} from "./eventParticipation.ts";
import type { EventGameplayRepository } from "./eventRepository.ts";
import type { RequestIdentity } from "./requestIdentity.ts";
type EventRequestBody = ApiPathRequest<"POST", EventPath>;

type EventRouteContext = {
  env: Env;
  identity: RequestIdentity;
  repository: EventGameplayRepository;
  control: EventControlDependencies;
  participation: EventParticipationDependencies;
};

export type PreparedEventRoute = {
  body: EventRequestBody;
  execute(
    context: EventRouteContext,
  ): Promise<ApiPathResponse<"POST", EventPath>>;
};

export type EventRoute = {
  path: EventPath;
  kind: "participation" | "control";
  prepare(body: unknown): PreparedEventRoute;
};

function defineEventRoute<const Path extends EventPath>(definition: {
  path: Path;
  normalize?(
    body: ApiPathRequest<"POST", NoInfer<Path>>,
  ): ApiPathRequest<"POST", NoInfer<Path>>;
  handle(
    body: ApiPathRequest<"POST", NoInfer<Path>>,
    context: EventRouteContext,
  ): Promise<ApiPathResponse<"POST", NoInfer<Path>>>;
}): EventRoute {
  const key = `POST ${definition.path}` as const;
  return {
    path: definition.path,
    kind:
      apiEndpoints[key].group === "eventControl" ? "control" : "participation",
    prepare(value) {
      if (!isApiRequest(key, value))
        throw new AuthApiFailure(400, "invalid-argument", "invalid-request");
      const body = definition.normalize ? definition.normalize(value) : value;
      return {
        body,
        execute: (context) => definition.handle(body, context),
      };
    },
  };
}

export const eventRoutes = indexPostRoutes<EventRoute>(
  ["eventControl", "eventParticipation"],
  [
    defineEventRoute({
      path: "/events/create",
      handle: (body, { env, identity, control }) =>
        createEvent(env, identity, body, control),
    }),
    defineEventRoute({
      path: "/events/matches/winners/disqualify",
      handle: (body, { env, identity, control }) =>
        disqualifyEventMatchWinners(env, identity, body, control),
    }),
    defineEventRoute({
      path: "/events/participants/join",
      normalize(value) {
        return { eventId: normalizeRecordKey(value.eventId) || "" };
      },
      handle: (body, { identity, repository, participation }) =>
        joinEvent(identity, body, repository, participation),
    }),
    defineEventRoute({
      path: "/events/participants/leave",
      normalize(value) {
        return { eventId: normalizeRecordKey(value.eventId) || "" };
      },
      handle: (body, { identity, repository, participation }) =>
        leaveEvent(identity, body, repository, participation),
    }),
    defineEventRoute({
      path: "/events/participants/remove",
      normalize(value) {
        return {
          eventId: normalizeRecordKey(value.eventId) || "",
          participantProfileId:
            normalizeRecordKey(value.participantProfileId) || "",
        };
      },
      handle: (body, { identity, repository, participation }) =>
        removeEventParticipant(identity, body, repository, participation),
    }),
    defineEventRoute({
      path: "/events/prize-selections/toggle",
      handle: (body, { identity, repository, participation }) =>
        toggleEventPrizeSelection(identity, body, repository, participation),
    }),
    defineEventRoute({
      path: "/events/start/postpone",
      handle: (body, { env, identity, control }) =>
        postponeEventStart(env, identity, body, control),
    }),
    defineEventRoute({
      path: "/events/state/sync",
      handle: (body, { env, identity, control }) =>
        syncEventState(env, identity, body, control),
    }),
  ],
);
