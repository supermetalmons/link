import type {
  EventPrizeId,
  EventPrizeEventId,
  EventPrizeWithdrawalResponse,
} from "@mons/shared/event-prizes";
import type { InventoryEventClient } from "../../src/ui/InventoryModal";
import { createInventoryEnvironment, identity } from "./inventoryEnvironment";
export { getNftIdentityKey } from "./inventoryEnvironment";

declare global {
  var inventoryFixtureOptions: { eventPrizes: boolean };
}
type Withdrawal = PromiseWithResolvers<EventPrizeWithdrawalResponse> & {
  eventId: EventPrizeEventId;
  prizeId: EventPrizeId;
  address: string;
};
const eventId = "NN3eRzoZo80";
export const {
  environment,
  fetchNftsForIdentity,
  resolveNfts,
  storage,
  getOwnProfilePresentation,
  subscribeOwnProfilePresentation,
  getActiveInventoryItemSelection,
  setOwnershipVerifiedIdCardEmoji,
  setOwnershipVerifiedSpecialItem,
} = createInventoryEnvironment(
  identity("a"),
  () => ({
    data: {
      ok: true,
      swagpack_avatars: [
        { id: 9, count: 3 },
        { id: 10, count: 1 },
      ],
      specials: [{ id: 1, count: 1 }],
      swagpack_reactions: [],
    },
    expiresAtMs: Date.now() + 10000,
  }),
  {
    now: 1000000,
    hasEventPrizes: window.inventoryFixtureOptions.eventPrizes,
    withdrawals: [] as Withdrawal[],
    outsideDismissals: 0,
    inventoryDismissals: 0,
    bubbledEscapes: 0,
  },
);

export const eventClient: InventoryEventClient = {
  subscribeToProfileEventPrizes(profileId, update) {
    update(
      environment.hasEventPrizes
        ? {
            prize: {
              eventId,
              prizeId: "1092",
              profileId,
              place: 1,
              assignedAtMs: 100,
            },
          }
        : {},
    );
    return () => {};
  },
  withdrawEventPrize(event, prizeId, address) {
    if (event !== eventId) throw new Error("Unexpected prize event");
    const request = Promise.withResolvers<EventPrizeWithdrawalResponse>();
    environment.withdrawals.push({ eventId, prizeId, address, ...request });
    // The incomplete-withdrawal case intentionally returns an intermediate wire response.
    return request.promise as ReturnType<
      InventoryEventClient["withdrawEventPrize"]
    >;
  },
};
