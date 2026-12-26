import type { GameplayRepository } from "./gameplayRepository.ts";
import type {
  MatchStatePair,
  MatchStatePairRequest,
} from "./matchStateTypes.ts";

function availablePair(pair: MatchStatePair): [unknown, unknown] {
  return pair.outcomeUnderReview
    ? [null, null]
    : [pair.playerMatch, pair.opponentMatch];
}

export async function readGameplayMatchPair(
  repository: Pick<GameplayRepository, "readMatchPair">,
  request: Omit<MatchStatePairRequest, "epoch">,
  signal?: AbortSignal,
): Promise<[unknown, unknown]> {
  return availablePair(await repository.readMatchPair(request, signal));
}

export async function readGameplayMatchPairs(
  repository: Pick<GameplayRepository, "readMatchPairs">,
  requests: readonly Omit<MatchStatePairRequest, "epoch">[],
  signal?: AbortSignal,
): Promise<Array<[unknown, unknown]>> {
  const pairs = await repository.readMatchPairs(requests, signal);
  return pairs.map(availablePair);
}
