import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import {
  getEventPrizeDefinition,
  type EventPrizeWithdrawalResponse,
} from "@mons/shared/event-prizes";
import type { NftFetchSnapshot } from "../../src/services/nftService";
import { InventoryModal } from "../../src/ui/InventoryModal";
import { requireValue } from "./browserAssertions";
import { identity } from "./inventoryEnvironment";
import {
  environment,
  eventClient,
  resolveNfts,
} from "./inventoryPreviewEnvironment";

Date.now = () => environment.now;
const root = createRoot(requireValue(document.getElementById("root")));
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") environment.bubbledEscapes++;
});
const harness = {
  required: requireValue,
  environment,
  render(profileId = "a") {
    const authState = identity(profileId);
    environment.owner = authState;
    flushSync(() =>
      root.render(
        <React.StrictMode>
          <InventoryModal
            eventClient={eventClient}
            key={JSON.stringify([
              true,
              profileId,
              authState.solAddress,
              authState.ethAddress,
            ])}
            id="inventory"
            authState={authState}
            onDismiss={() => environment.inventoryDismissals++}
            onPreviewOutsideDismiss={() => environment.outsideDismissals++}
          />
        </React.StrictMode>,
      ),
    );
  },
  resolve(
    index: number,
    status: EventPrizeWithdrawalResponse["status"] = "completed",
  ) {
    const { eventId, prizeId, address, resolve } = requireValue(
      environment.withdrawals[index],
    );
    const operationId = "fixture-" + index;
    if (status === "processing") {
      resolve({ ok: true, status, eventId, prizeId, operationId });
      return;
    }
    resolve({
      ok: true,
      status,
      eventId,
      prizeId,
      operationId,
      recipientAddress: address,
      assetAddress: requireValue(getEventPrizeDefinition(eventId, prizeId))
        .assetAddress,
      transactionSignature: "fixture-signature",
    });
  },
  reject(index: number, code: string, message = "") {
    requireValue(environment.withdrawals[index]).reject({ code, message });
  },
  async resolveNfts(
    profileId: string,
    snapshot: NftFetchSnapshot,
    requestId?: number,
  ) {
    resolveNfts(profileId, snapshot, requestId);
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    );
  },
  dispose() {
    flushSync(() => root.unmount());
  },
};
declare global {
  var inventoryHarness: typeof harness;
}
window.inventoryHarness = harness;
harness.render();
