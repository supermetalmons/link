import { updateEmojiAndAuraIfNeeded } from "../game/board";
import { connection } from "./connection";
import { getOwnProfilePresentation } from "./ownProfileStore";
import { applyVerifiedProfile } from "./verifiedProfile";
import {
  hydrateLoginProfile,
  isCurrentLoginResponse,
} from "../services/authApi";
import { invalidateInitialIdentity } from "../services/initialIdentityBootstrap";
import { handleFreshlySignedInProfileInGameIfNeeded } from "../game/gameController";
import { getWatchOnlySnapshot } from "../game/gameControlsStore";
import { PlayerProfile } from "../connection/connectionModels";
import type { AuthProfileResponse } from "@mons/shared/auth";
import { isMiningSnapshot } from "@mons/shared/mining";
import {
  clearPendingLogoutWipeAfterSignIn,
  enforcePendingLogoutWipeIfNeeded,
  notifyOtherTabsAboutSignIn,
} from "../session/logoutOrchestrator";

export function handleLoginSuccess(res: AuthProfileResponse): boolean {
  if (!connection.isCurrentAuthUser(res.uid) || !isCurrentLoginResponse(res)) {
    return false;
  }
  invalidateInitialIdentity();
  enforcePendingLogoutWipeIfNeeded();
  const { emoji, profileId } = res;
  const username = res.username ?? "";
  const resolvedEth = res.eth ?? null;
  const resolvedSol = res.sol ?? null;

  const profile: PlayerProfile = {
    id: profileId,
    ...(res.profileRevision !== undefined && {
      profileRevision: res.profileRevision,
    }),
    username,
    cardBackgroundId: res.cardBackgroundId,
    cardSubtitleId: res.cardSubtitleId,
    profileCounter: res.profileCounter,
    profileMons: res.profileMons,
    cardStickers: res.cardStickers,
    emoji,
    aura: res.aura,
    eth: resolvedEth ?? null,
    sol: resolvedSol ?? null,
    ...(isMiningSnapshot(res.mining) ? { mining: res.mining } : {}),
  };

  if (typeof res.rating === "number") profile.rating = res.rating;
  if (typeof res.win === "boolean") profile.win = res.win;
  if (typeof res.nonce === "number") profile.nonce = res.nonce;
  if (typeof res.totalManaPoints === "number")
    profile.totalManaPoints = res.totalManaPoints;

  profile.completedProblemIds = Array.isArray(res.completedProblems)
    ? res.completedProblems.filter(
        (value): value is string => typeof value === "string",
      )
    : [];
  profile.isTutorialCompleted = res.tutorialCompleted === true;
  const login = hydrateLoginProfile(res, profile);
  applyVerifiedProfile(login.profile, res.uid, {
    miningReadRevision: login.miningReadRevision,
  });

  notifyOtherTabsAboutSignIn(profileId, res.uid);
  clearPendingLogoutWipeAfterSignIn();

  if (!getWatchOnlySnapshot()) {
    const current = getOwnProfilePresentation(profileId);
    updateEmojiAndAuraIfNeeded(
      current?.emoji ?? emoji,
      current?.aura ?? res.aura,
      false,
    );
  }

  handleFreshlySignedInProfileInGameIfNeeded();
  return true;
}
