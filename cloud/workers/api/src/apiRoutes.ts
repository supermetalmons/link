import {
  apiEndpoints,
  type ApiEndpoint,
  type ApiRouteGroup,
  type ApiRequest,
  type ApiParameters,
  type ApiGroupEndpoint,
  type ApiRequestValidator,
} from "@mons/shared/api-contracts";

type Registry = typeof apiEndpoints;
type Admission = Registry[ApiEndpoint]["admission"];
type Route = {
  readonly group: ApiRouteGroup;
  readonly methods: ReadonlyMap<string, Admission>;
  readonly socket: boolean;
  readonly params: Readonly<Record<string, string | undefined>> | undefined;
};

const paths = new Map<string, Route>();
const patterns: { pattern: RegExp; route: Route }[] = [];

for (const key of Object.keys(apiEndpoints) as ApiEndpoint[]) {
  const { group, admission, validate } = apiEndpoints[key];
  const separator = key.indexOf(" ");
  const method = key.slice(0, separator);
  const path = key.slice(separator + 1);
  const previous = paths.get(path);
  const socket = validate === "socket";
  if (previous && (previous.group !== group || previous.socket !== socket))
    throw new Error(`inconsistent-route:${path}`);
  paths.set(path, {
    group,
    socket,
    methods: new Map(previous?.methods).set(method, admission),
    params: undefined,
  });
}

for (const [path, route] of paths) {
  if (!path.includes(":")) continue;
  const pattern = path
    .split("/")
    .map((segment) =>
      segment.startsWith(":")
        ? `(?<${segment.slice(1)}>[^/]+)`
        : segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    )
    .join("/");
  patterns.push({ pattern: new RegExp(`^${pattern}$`), route });
  paths.delete(path);
}

export function matchApiPath<Group extends ApiRouteGroup>(
  pathname: string,
  group: Group,
):
  | (Omit<Route, "params"> & {
      params: ApiParameters<ApiGroupEndpoint<Group>>;
    })
  | undefined;
export function matchApiPath(pathname: string): Route | undefined;
export function matchApiPath(
  pathname: string,
  group?: ApiRouteGroup,
): Route | undefined {
  const direct = paths.get(pathname);
  if (direct) return !group || direct.group === group ? direct : undefined;
  for (const { pattern, route } of patterns) {
    if (group && route.group !== group) continue;
    const match = pattern.exec(pathname);
    if (match?.groups) return { ...route, params: match.groups };
  }
  return undefined;
}

export function indexPostRoutes<Handler extends { path: string }>(
  groups: readonly ApiRouteGroup[],
  routes: readonly Handler[],
): ReadonlyMap<string, Handler> {
  const result = new Map<string, Handler>();
  for (const route of routes) {
    const entry = paths.get(route.path);
    if (!entry?.methods.has("POST") || !groups.includes(entry.group))
      throw new Error(`unexpected-route:${route.path}`);
    if (result.has(route.path))
      throw new Error(`duplicate-route:${route.path}`);
    result.set(route.path, route);
  }
  for (const [path, route] of paths) {
    if (
      groups.includes(route.group) &&
      route.methods.has("POST") &&
      !result.has(path)
    )
      throw new Error(`missing-route:${path}`);
  }
  return result;
}

type ValidatedEndpoint = {
  [
    Key in ApiEndpoint
  ]: Registry[Key]["validate"] extends ApiRequestValidator<Key> ? Key : never;
}[ApiEndpoint];

export function isApiRequest<Key extends ValidatedEndpoint>(
  key: Key,
  value: unknown,
): value is ApiRequest<Key> {
  return apiEndpoints[key].validate(value);
}
