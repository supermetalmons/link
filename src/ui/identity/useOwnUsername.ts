import { useSyncExternalStore } from "react";
import {
  getOwnProfilePresentation,
  subscribeOwnProfilePresentation,
} from "../../connection/ownProfileStore";
import { storage } from "../../utils/storage";

function readUsername() {
  const owner = getOwnProfilePresentation(storage.getProfileId(""));
  return owner ? (owner.username ?? "") : storage.getUsername("");
}

export function useOwnUsername() {
  return useSyncExternalStore(subscribeOwnProfilePresentation, readUsername);
}
