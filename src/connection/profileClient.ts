import type {
  CardBackgroundId,
  CardSubtitleId,
  ProfileCounter,
  SelectedMons,
  StickerMap,
} from "@mons/shared/appearance";
import type { Aura } from "@mons/shared/appearance";
import type {
  LeaderboardReadType,
  ProfileCustomizationUpdateRequest,
  ReadablePlayerProfile,
} from "@mons/shared/profiles";
import type { UsernameEditResponse } from "@mons/shared/usernames";
import type { MatchRatingStats } from "@mons/shared/ratings";
import type { AuthTokenProvider } from "../services/apiTransport";
import type { SessionUser } from "../session/sessionAuth";
import type { PlayerProfile } from "./connectionModels";
import { resolvePlayerProfileWithRetry } from "./playerProfileLookup";
import { nextMiningRevision, recordMiningRead } from "../island/miningRevision";
import {
  applyRating,
  captureRatingRead,
  rememberServerRating,
} from "../utils/playerRatings";

type BoundAuthTokenProvider = AuthTokenProvider & {
  readonly assertCurrentUser: () => void;
};

export type ProfileClientApi = Pick<
  typeof import("../services/profileApi"),
  | "editUsernameViaApi"
  | "getProfileByIdViaApi"
  | "getProfileByLoginIdViaApi"
  | "readLeaderboardViaApi"
  | "resolveProfileIdsViaApi"
  | "updateProfileCustomizationViaApi"
>;

export type ProfileClientDependencies = {
  ensureAuthenticated: () => Promise<void>;
  getCurrentUser: () => SessionUser | null;
  getVerifiedProfile?: () => PlayerProfile | undefined;
  getAuthApiToken: AuthTokenProvider;
  getUserBoundAuthTokenProvider: () => BoundAuthTokenProvider;
  getLocalProfileId: () => string | null;
  getPlayerRatingSnapshot?: (
    profileId?: string,
  ) => Required<MatchRatingStats> | null;
  getStoredEmojiAura: () => Aura;
  invalidateInitialIdentity: () => void;
  api: ProfileClientApi;
  wait: (milliseconds: number) => Promise<void>;
};

const PROFILE_LOOKUP_RETRY_DELAY_MS = 1_000;

export class ProfileClient {
  private readonly dependencies: ProfileClientDependencies;
  private readonly pendingLeaderboards = new Map<
    LeaderboardReadType,
    Promise<PlayerProfile[]>
  >();
  private profileGeneration = 0;

  constructor(dependencies: ProfileClientDependencies) {
    this.dependencies = dependencies;
  }

  private captureRatings() {
    return captureRatingRead(
      this.dependencies.getPlayerRatingSnapshot?.(),
      this.dependencies.getVerifiedProfile,
    );
  }

  private async readLoginProfile(loginId: string, token: AuthTokenProvider) {
    const revision = nextMiningRevision();
    const profile = await this.dependencies.api.getProfileByLoginIdViaApi(
      loginId,
      token,
    );
    recordMiningRead(profile.mining, revision);
    return profile;
  }

  private async readPublicProfile<T extends ReadablePlayerProfile | null>(
    read: (token: AuthTokenProvider) => Promise<T>,
  ): Promise<T> {
    const generation = this.profileGeneration;
    const { getCurrentUser } = this.dependencies;
    const initialUser = getCurrentUser();
    await this.dependencies.ensureAuthenticated();
    const user = initialUser ?? getCurrentUser();
    const ratings = this.captureRatings();
    const profile = await read(this.dependencies.getAuthApiToken);
    if (
      !profile ||
      !user ||
      user !== getCurrentUser() ||
      generation !== this.profileGeneration
    )
      return profile;
    return ratings.publish(
      profile,
      this.dependencies.getPlayerRatingSnapshot?.(profile.id),
    );
  }

  public async getProfileByLoginId(loginId: string): Promise<PlayerProfile> {
    return this.readPublicProfile((token) =>
      this.readLoginProfile(loginId, token),
    );
  }

  public async getProfileById(
    profileId: string,
  ): Promise<PlayerProfile | null> {
    const normalizedProfileId = profileId.trim();
    if (!normalizedProfileId) {
      return null;
    }
    return this.readPublicProfile((token) =>
      this.dependencies.api.getProfileByIdViaApi(normalizedProfileId, token),
    );
  }

  public async resolveProfileIds(
    profileIds: readonly string[],
  ): Promise<readonly (string | null)[]> {
    const normalized = profileIds.map((id) => id.trim());
    const ids = [...new Set(normalized.filter(Boolean))];
    if (!ids.length) return normalized.map(() => null);
    await this.dependencies.ensureAuthenticated();
    const tokenProvider = this.dependencies.getUserBoundAuthTokenProvider();
    const resolved = await this.dependencies.api.resolveProfileIdsViaApi(
      ids,
      tokenProvider,
    );
    tokenProvider.assertCurrentUser();
    const canonical = new Map(ids.map((id, index) => [id, resolved[index]]));
    return normalized.map((id) => canonical.get(id) ?? null);
  }

  public async getPlayerProfileWithRetry(
    loginId: string,
    isCurrent: () => boolean,
  ): Promise<PlayerProfile | null> {
    await this.dependencies.ensureAuthenticated();
    if (!isCurrent()) {
      return null;
    }
    const tokenProvider = this.dependencies.getUserBoundAuthTokenProvider();
    return resolvePlayerProfileWithRetry(
      loginId,
      {
        getProfileByLoginId: async (playerLoginId) => {
          const ratings = this.captureRatings();
          const profile = await this.readLoginProfile(
            playerLoginId,
            tokenProvider,
          );
          tokenProvider.assertCurrentUser();
          if (!isCurrent()) return profile;
          const saved = this.dependencies.getPlayerRatingSnapshot?.(profile.id);
          const { value, fromVerified } = ratings.reconcile(profile, saved);
          const identity = this.dependencies.getVerifiedProfile?.();
          rememberServerRating(profile, value, identity);
          if (identity?.id !== profile.id || !ratings.predates(identity))
            return value;
          return fromVerified ? identity : applyRating(identity, value);
        },
      },
      isCurrent,
      () => this.dependencies.wait(PROFILE_LOOKUP_RETRY_DELAY_MS),
    );
  }

  private assertLeaderboardRequestCurrent(generation: number): void {
    if (generation !== this.profileGeneration) {
      throw new Error("authentication-changed");
    }
  }

  public async getLeaderboard(
    type: LeaderboardReadType = "rating",
  ): Promise<PlayerProfile[]> {
    const generation = this.profileGeneration;
    await this.dependencies.ensureAuthenticated();
    this.assertLeaderboardRequestCurrent(generation);

    let pending = this.pendingLeaderboards.get(type);
    if (!pending) {
      const ratings = this.captureRatings();
      pending = this.dependencies.api
        .readLeaderboardViaApi(type, this.dependencies.getAuthApiToken)
        .then((profiles) => {
          this.assertLeaderboardRequestCurrent(generation);
          const saved = this.dependencies.getPlayerRatingSnapshot?.();
          return profiles.map((profile) => ratings.publish(profile, saved));
        });
      this.pendingLeaderboards.set(type, pending);
    }
    try {
      const profiles = await pending;
      this.assertLeaderboardRequestCurrent(generation);
      return profiles;
    } finally {
      if (this.pendingLeaderboards.get(type) === pending)
        this.pendingLeaderboards.delete(type);
    }
  }

  public async editUsername(username: string): Promise<UsernameEditResponse> {
    try {
      await this.dependencies.ensureAuthenticated();
      const tokenProvider = this.dependencies.getUserBoundAuthTokenProvider();
      const result = await this.dependencies.api.editUsernameViaApi(
        username,
        tokenProvider,
      );
      tokenProvider.assertCurrentUser();
      if (result.ok) this.dependencies.invalidateInitialIdentity();
      return result;
    } catch (error) {
      console.error("Error editing username:", error);
      throw error;
    }
  }

  public updateStoredEmoji(newId: number, aura: Aura | undefined): void {
    const storedAura = aura ?? this.dependencies.getStoredEmojiAura();
    this.updateCustomField({
      field: "emojiAndAura",
      value: {
        emoji: newId,
        aura: storedAura,
      },
    });
  }

  public updateCardBackgroundId(newId: CardBackgroundId): void {
    this.updateCustomField({ field: "cardBackgroundId", value: newId });
  }

  public updateCardSubtitleId(newId: CardSubtitleId): void {
    this.updateCustomField({ field: "cardSubtitleId", value: newId });
  }

  public updateProfileCounter(counter: ProfileCounter): void {
    if (counter === "gp" || counter === "mp") {
      this.updateCustomField({ field: "profileCounter", value: counter });
    }
  }

  public updateProfileMons(mons: SelectedMons | null): void {
    this.updateCustomField({ field: "profileMons", value: mons });
  }

  public updateCardStickers(stickers: StickerMap): void {
    this.updateCustomField({ field: "cardStickers", value: stickers });
  }

  public updateCompletedProblems(ids: string[]): void {
    this.updateCustomField({ field: "completedProblems", value: ids });
  }

  public updateTutorialCompleted(completed: boolean): void {
    this.updateCustomField({ field: "tutorialCompleted", value: completed });
  }

  private updateCustomField(request: ProfileCustomizationUpdateRequest): void {
    const profileId = this.dependencies.getLocalProfileId();
    if (profileId === null) {
      return;
    }
    let tokenProvider: AuthTokenProvider;
    try {
      tokenProvider = this.dependencies.getUserBoundAuthTokenProvider();
    } catch {
      return;
    }
    void this.dependencies.api
      .updateProfileCustomizationViaApi(request, tokenProvider)
      .then(() => {
        tokenProvider.assertCurrentUser?.();
        this.dependencies.invalidateInitialIdentity();
      })
      .catch(() => undefined);
  }

  public resetProfile(): void {
    this.profileGeneration += 1;
    this.pendingLeaderboards.clear();
  }
}
