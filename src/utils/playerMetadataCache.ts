import { resetRatings } from "./playerRatings.ts";
import type { PlayerProfile } from "../connection/connectionModels";
import type { EnsProfile } from "./ensResolver";

export const usernamesForUids: Record<string, string> = {};
export const ethAddressesForUids: Record<string, string> = {};
export const solAddressesForUids: Record<string, string> = {};
export const ensForUids: Record<string, EnsProfile> = {};
export const profilesForUids: Record<string, PlayerProfile> = {};

export function resetPlayerMetadataCaches() {
  resetRatings();
  Object.keys(usernamesForUids).forEach((key) => delete usernamesForUids[key]);
  Object.keys(ethAddressesForUids).forEach(
    (key) => delete ethAddressesForUids[key],
  );
  Object.keys(solAddressesForUids).forEach(
    (key) => delete solAddressesForUids[key],
  );
  Object.keys(ensForUids).forEach((key) => delete ensForUids[key]);
  Object.keys(profilesForUids).forEach((key) => delete profilesForUids[key]);
}
