import type { AuthState } from "../../src/connection/authModels";
import type { NftFetchSnapshot } from "../../src/services/nftService";
import type { ReactionExtraStickerCache } from "../../src/utils/storage";
export {
  getNftIdentityKey,
  NFT_CACHE_TTL_MS,
} from "../../src/services/nftService";

export const environment = {
  now: 1000000,
  storedIdentity: null as AuthState | null,
  cache: null as ReactionExtraStickerCache | null,
  writes: [] as ReactionExtraStickerCache[],
  requests: [] as (PromiseWithResolvers<NftFetchSnapshot> & {
    identity: AuthState;
    settled: boolean;
  })[],
  imageRequests: [] as number[],
  failingImages: new Set<number>(),
  rejectIdentityReads: false,
};
export const fetchNftsForIdentity = (identity: AuthState) => {
  const request = Promise.withResolvers<NftFetchSnapshot>();
  environment.requests.push({ ...request, identity, settled: false });
  return request.promise;
};
export const storage = {
  getAuthIdentity: () => {
    if (environment.rejectIdentityReads) throw new Error("storage unavailable");
    return environment.storedIdentity;
  },
  getReactionExtraStickerCache: (fallback: null) =>
    environment.cache ?? fallback,
  setReactionExtraStickerCache: (cache: ReactionExtraStickerCache) => {
    environment.cache = cache;
    environment.writes.push(cache);
  },
};
