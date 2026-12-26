import { decodeWager, WagerReservationLineageError } from "./wagerModel.ts";
import type { WagerPublication } from "./wagerPublication.ts";
import type { WagerWriter } from "./wagerStateRepository.ts";
import {
  WAGER_STORAGE_VERSION,
  WAGER_STORAGE_VERSION_HEADER,
} from "@mons/shared/wagers";
import type {
  GameplayRepository,
  WagerWriteRepository,
} from "./gameplayRepository.ts";
import { assertProfileMutationAllowed } from "./profileCanonicalActivation.ts";
import {
  createWagerFrozenD1Store,
  readWagerReservationBalance,
} from "./wagerFrozenD1.ts";
import { createWagerStateRepository } from "./wagerStateRepository.ts";
import { notifyInviteRooms } from "./inviteRoomNotifications.ts";
import {
  acquireWagerReservationAdmission,
  assertWagerReservationAdmission,
  releaseWagerReservationAdmission,
  wagerReservationAdmissionGuards,
  type WagerReservationAdmission,
} from "./wagerReservationControl.ts";

export class WagerClientUpdateRequired extends Error {
  constructor() {
    super("Reload this page to continue wagering.");
  }
}

export function assertWagerClientVersion(request: Request): void {
  if (
    request.headers.get(WAGER_STORAGE_VERSION_HEADER) !== WAGER_STORAGE_VERSION
  ) {
    throw new WagerClientUpdateRequired();
  }
}

export type WagerReservationRuntime = {
  readBalance: (
    playerUid: string,
    inventoryLoginUid?: string,
  ) => ReturnType<typeof readWagerReservationBalance>;
  run: <T>(
    kind: string,
    work: (
      repository: WagerWriteRepository,
      assertMutationAllowed: () => Promise<void>,
    ) => Promise<T>,
  ) => Promise<T>;
};

export function createWagerReservationRuntime(
  env: Env,
  repository: GameplayRepository,
  {
    now = Date.now,
    publish = async (
      input: WagerPublication,
      _writer: WagerWriter,
      signal: AbortSignal,
    ) => {
      signal.throwIfAborted();
      const result = await env.INVITE_REACTIONS.getByName(
        input.key.inviteId,
      ).publishWagerStake(input);
      if (result === "manual-review-required")
        throw new WagerReservationLineageError();
      return result === "insufficient-materials" ? result : decodeWager(result);
    },
    logFailure = console.error,
    notify = (inviteId: string) =>
      notifyInviteRooms(
        env,
        [inviteId],
        "notifyWagersChanged",
        "invite_wagers_notify_failed",
      ),
  } = {},
): WagerReservationRuntime {
  const db = env.PROFILE_DB;
  const assertAdmission = async (admission: WagerReservationAdmission) => {
    await assertProfileMutationAllowed(env);
    await assertWagerReservationAdmission(db, admission, now());
  };

  return {
    readBalance: (playerUid, inventoryLoginUid) =>
      readWagerReservationBalance(db, playerUid, inventoryLoginUid),
    async run(kind, work) {
      const admission = await acquireWagerReservationAdmission(db, kind, now());
      try {
        const writeGuards = () =>
          wagerReservationAdmissionGuards(db, admission, now());
        const store = createWagerFrozenD1Store(db, {
          now,
          writeGuards,
        });
        const wagerState = createWagerStateRepository(db, {
          now,
          writeGuards,
          notify,
        });
        await assertAdmission(admission);
        const admittedRepository: WagerWriteRepository = {
          ...repository,
          wagerFrozen: store,
          wagers: wagerState,
          wagerWriter: wagerState,
          transferWager: (input, releases, verify) =>
            admittedRepository.applyWagerTransferOnce(input, verify, {
              admission,
              key: { inviteId: input.inviteId, matchId: input.matchId },
              blockDeficit: (error) =>
                wagerState.blockDeficit(input, input.operationId, error),
              releases,
            }),
          publishWagerStake: (stake, signal) =>
            publish({ ...stake, admission }, wagerState, signal),
        };
        return await work(admittedRepository, () => assertAdmission(admission));
      } finally {
        await releaseWagerReservationAdmission(db, admission).catch(() => {
          logFailure({
            event: "wager_reservation_admission_release_failed",
            admissionId: admission.admissionId,
          });
        });
      }
    },
  };
}
