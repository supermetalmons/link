import { loadGameAssets } from "../assets/gameAssetsLoader";
import { getCurrentRouteState } from "../navigation/routeState";
import { startInitialEventBootstrap } from "./initialEventBootstrap";
import { startInitialGameBootstrap } from "./initialGameBootstrap";
import { startInitialIdentityBootstrap } from "./initialIdentityBootstrap";

export function startInitialRequests(): void {
  const route = getCurrentRouteState();
  startInitialEventBootstrap(route);
  startInitialGameBootstrap(route);
  startInitialIdentityBootstrap();
  const appearance = document.monsEarlyBoardAppearance;
  if (appearance) void loadGameAssets(appearance.assetsSet).catch(() => {});
}
