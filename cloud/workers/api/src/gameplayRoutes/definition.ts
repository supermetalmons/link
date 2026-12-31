import { isApiRequest } from "../apiRoutes.ts";
import {
  apiEndpoints,
  type ApiPathRequest,
  type ApiPathResponse,
  type GameplayPath,
} from "@mons/shared/api-contracts";
import { AuthApiFailure } from "../authErrors.ts";
import { readBoundedJson } from "../http.ts";
import type { GameplayRequestContext } from "./runtime.ts";
export type PreparedGameplayRoute<
  Body = ApiPathRequest<"POST", GameplayPath>,
  Result = ApiPathResponse<"POST", GameplayPath>,
> = {
  body: Body;
  execute(): Promise<Result>;
};

export type BoundGameplayRoute<
  Body = ApiPathRequest<"POST", GameplayPath>,
  Result = ApiPathResponse<"POST", GameplayPath>,
> = {
  maxBodyBytes?: number;
  beforeBody?: () => Promise<void>;
  prepare(body: Record<string, unknown>): PreparedGameplayRoute<Body, Result>;
};

type GameplayPostObserver = (
  env: Env,
  next: (env: Env) => Promise<Response>,
) => Promise<Response>;

export type GameplayRoute<Path extends GameplayPath = GameplayPath> = {
  path: Path;
  admission: (typeof apiEndpoints)[`POST ${Path}`]["admission"];
  observePost?: GameplayPostObserver;
  bindRequest(
    context: GameplayRequestContext,
  ): BoundGameplayRoute<
    ApiPathRequest<"POST", Path>,
    ApiPathResponse<"POST", Path>
  >;
};

type GameplayRequestRuntime<Runtime> = {
  beforeBody?: () => Promise<void>;
  runtime(): Runtime | Promise<Runtime>;
};

type GameplayRuntimeDefinition<Runtime> =
  | {
      runtime(context: GameplayRequestContext): Runtime | Promise<Runtime>;
      prepareRequest?: never;
    }
  | {
      runtime?: never;
      prepareRequest(
        context: GameplayRequestContext,
      ): GameplayRequestRuntime<Runtime>;
    };

export function defineGameplayRoute<const Path extends GameplayPath, Runtime>(
  definition: {
    path: Path;
    maxBodyBytes?: number;
    observePost?: GameplayPostObserver;
    normalize?(
      body: ApiPathRequest<"POST", NoInfer<Path>>,
    ): ApiPathRequest<"POST", NoInfer<Path>>;
    handle(
      body: ApiPathRequest<"POST", NoInfer<Path>>,
      runtime: Runtime,
    ): Promise<ApiPathResponse<"POST", NoInfer<Path>>>;
  } & GameplayRuntimeDefinition<Runtime>,
): GameplayRoute<Path> {
  const key = `POST ${definition.path}` as const;
  return {
    path: definition.path,
    admission: apiEndpoints[key].admission,
    ...(definition.observePost === undefined
      ? {}
      : { observePost: definition.observePost }),
    bindRequest(context) {
      let preparedRequest: GameplayRequestRuntime<Runtime>;
      if (definition.prepareRequest) {
        preparedRequest = definition.prepareRequest(context);
      } else {
        const runtime = definition.runtime;
        preparedRequest = { runtime: () => runtime(context) };
      }
      return {
        ...(definition.maxBodyBytes === undefined
          ? {}
          : { maxBodyBytes: definition.maxBodyBytes }),
        ...(preparedRequest.beforeBody === undefined
          ? {}
          : { beforeBody: preparedRequest.beforeBody }),
        prepare(value) {
          if (!isApiRequest(key, value)) throw invalidRequest();
          const body = definition.normalize
            ? definition.normalize(value)
            : value;
          return {
            body,
            async execute() {
              return definition.handle(body, await preparedRequest.runtime());
            },
          };
        },
      };
    },
  };
}

export function invalidRequest(): AuthApiFailure {
  return new AuthApiFailure(400, "invalid-argument", "invalid-request");
}

function toRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export async function prepareGameplayRoute(
  request: Request,
  route: BoundGameplayRoute,
): Promise<PreparedGameplayRoute> {
  let body: Record<string, unknown> | null;
  try {
    body = toRecord(await readBoundedJson(request, route.maxBodyBytes));
  } catch {
    throw invalidRequest();
  }
  if (!body) throw invalidRequest();
  return route.prepare(body);
}
