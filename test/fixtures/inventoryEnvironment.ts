import type { Aura } from "@mons/shared/appearance";
import type { AuthState } from "../../src/connection/authModels";
import type { NftFetchSnapshot } from "../../src/services/nftService";
import type { ActiveInventoryItemSelection } from "../../src/ui/shinyCardUiPort";
export { getNftIdentityKey } from "../../src/services/nftService";

export const identity = (profileId: string): AuthState => ({
  authStatus: "authenticated",
  profileId,
  solAddress: "11111111111111111111111111111111",
  ethAddress: "",
});

type NftRequest = PromiseWithResolvers<NftFetchSnapshot> & {
  identity: AuthState;
  requestId: number;
};

export function createInventoryEnvironment<T extends object>(
  owner: AuthState,
  snapshot: () => NftFetchSnapshot,
  initial: T,
) {
  const environment = {
    ...initial,
    owner,
    selection: {
      avatarId: null,
      specialIds: new Set<number>(),
    } as ActiveInventoryItemSelection,
    aura: "none" as Aura,
    writes: [] as [string, ...unknown[]][],
    nftRequests: [] as AuthState[],
    nftResponses: [] as (NftFetchSnapshot | { error: string })[],
    pendingNftRequests: [] as NftRequest[],
    deferNfts: false,
  };
  return {
    environment,
    async fetchNftsForIdentity(identity: AuthState): Promise<NftFetchSnapshot> {
      const requestId = environment.nftRequests.push({ ...identity }) - 1;
      if (environment.deferNfts) {
        const request = Promise.withResolvers<NftFetchSnapshot>();
        environment.pendingNftRequests.push({
          identity: { ...identity },
          requestId,
          ...request,
        });
        return request.promise;
      }
      const response = environment.nftResponses.shift();
      if (response && "error" in response) throw new Error(response.error);
      return response ?? snapshot();
    },
    resolveNfts(
      profileId: string,
      result: NftFetchSnapshot,
      requestId?: number,
    ) {
      environment.pendingNftRequests = environment.pendingNftRequests.filter(
        (request) => {
          if (
            request.identity.profileId !== profileId ||
            (requestId !== undefined && request.requestId !== requestId)
          )
            return true;
          request.resolve(result);
          return false;
        },
      );
    },
    storage: {
      getAuthIdentity: () => environment.owner,
      getProfileId: () => environment.owner.profileId,
      getPlayerEmojiAura: () => environment.aura,
      getPreferredAssetsSet: <V>(fallback: V) => fallback,
      getBoardStyleSet: <V>(fallback: V) => fallback,
      setBoardStyleSet: () => {},
      getBoardColorSetsByTheme: <V>(fallback: V) => fallback,
    },
    getOwnProfilePresentation: () => environment.selection,
    subscribeOwnProfilePresentation(listener: () => void) {
      window.addEventListener("profile-change", listener);
      return () => window.removeEventListener("profile-change", listener);
    },
    getActiveInventoryItemSelection: () => environment.selection,
    setOwnershipVerifiedIdCardEmoji(id: number, aura: Aura) {
      environment.writes.push(["avatar", id, aura]);
      environment.selection = { ...environment.selection, avatarId: id - 1000 };
      environment.aura = aura;
      window.dispatchEvent(new Event("profile-change"));
    },
    setOwnershipVerifiedSpecialItem(id: number) {
      environment.writes.push(["special", id]);
      environment.selection = {
        ...environment.selection,
        specialIds: new Set([id]),
      };
      window.dispatchEvent(new Event("profile-change"));
    },
  };
}
