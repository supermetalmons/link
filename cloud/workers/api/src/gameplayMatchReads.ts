import type {
  MatchStatePair,
  MatchStatePairRequest,
} from "./matchStateTypes.ts";
import type { MatchStatePort } from "./repositoryContracts.ts";

type MatchRecords = Pick<MatchStatePair, "playerMatch" | "opponentMatch">;

export type RoomSettlementDisposition =
  NonNullable<MatchStatePair["settlementDisposition"]> | "unconfirmed";

type SettlementMatchPair =
  | { kind: "quarantined" }
  | ({ kind: "imported" } & MatchRecords)
  | ({ kind: "room"; disposition: RoomSettlementDisposition } & MatchRecords);

export async function readSettlementMatchPair(
  repository: Pick<MatchStatePort, "readMatchPair">,
  request: Parameters<MatchStatePort["readMatchPair"]>[0],
  signal?: AbortSignal,
): Promise<SettlementMatchPair> {
  const pair = await repository.readMatchPair(request, signal);
  if (pair.outcomeUnderReview) return { kind: "quarantined" };
  const { playerMatch, opponentMatch, revision, settlementDisposition } = pair;
  if (revision === 0 && settlementDisposition === undefined)
    return { kind: "imported", playerMatch, opponentMatch };
  return {
    kind: "room",
    disposition: settlementDisposition ?? "unconfirmed",
    playerMatch,
    opponentMatch,
  };
}

function availablePair(pair: MatchStatePair): [unknown, unknown] {
  return pair.outcomeUnderReview
    ? [null, null]
    : [pair.playerMatch, pair.opponentMatch];
}

export async function readGameplayMatchPair(
  repository: Pick<MatchStatePort, "readMatchPair">,
  request: Omit<MatchStatePairRequest, "epoch">,
  signal?: AbortSignal,
): Promise<[unknown, unknown]> {
  return availablePair(await repository.readMatchPair(request, signal));
}

export async function readGameplayMatchPairs(
  repository: Pick<MatchStatePort, "readMatchPairs">,
  requests: readonly Omit<MatchStatePairRequest, "epoch">[],
  signal?: AbortSignal,
): Promise<Array<[unknown, unknown]>> {
  const pairs = await repository.readMatchPairs(requests, signal);
  return pairs.map(availablePair);
}
