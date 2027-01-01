import {
  createAuthPresentation,
  type AuthMethodKey,
  type AuthVerificationResponse,
  type AuthIntentResponse,
  type LinkedAuthMethodsResponse,
} from "@mons/shared/auth";
import type {
  XConsentSource,
  XRedirectStartResponse,
} from "@mons/shared/x-redirect";
import { invalidateInitialIdentity } from "../services/initialIdentityBootstrap";
import type { ConnectionServices } from "./browserConnectionServices";
import {
  beginAuthIntentViaApi,
  beginXRedirectAuthViaApi,
  bindAuthSessionResult,
  completeXRedirectAuthViaApi,
  createUserBoundAuthTokenProvider,
  getLinkedAuthMethodsViaApi,
  syncProfileViaApi,
  unlinkAuthMethodViaApi,
  verifyAppleTokenViaApi,
  verifyEthereumAddressViaApi,
  verifySolanaAddressViaApi,
  type AuthSessionBoundResult,
  type AuthTokenProvider,
} from "../services/authApi";

type AuthServices = Pick<
  ConnectionServices,
  "sessionAuth" | "ownProfileStore" | "storage" | "console"
>;

export class AuthClient {
  private readonly services: AuthServices;
  private readonly auth: AuthServices["sessionAuth"];

  constructor(services: AuthServices) {
    this.services = services;
    this.auth = services.sessionAuth;
  }

  public async signIn(): Promise<string | undefined> {
    try {
      if (this.auth.currentUser?.uid) {
        return this.auth.currentUser.uid;
      }
      await this.auth.authStateReady();
      if (this.auth.currentUser?.uid) {
        return this.auth.currentUser.uid;
      }
      let unsubscribe = () => {};
      const userAvailable = new Promise<void>((resolve) => {
        unsubscribe = this.auth.onAuthStateChanged((user) => {
          if (user?.uid) resolve();
        });
      });
      try {
        await Promise.race([this.auth.signInAnonymously(), userAvailable]);
      } finally {
        unsubscribe();
      }
      return this.auth.currentUser?.uid;
    } catch (error) {
      this.services.console.error("Failed to sign in anonymously:", error);
      return undefined;
    }
  }

  async ensureAuthenticated(): Promise<void> {
    if (this.auth.currentUser) {
      return;
    }
    await this.auth.authStateReady();
    if (!this.auth.currentUser) {
      const uid = await this.signIn();
      if (!uid) {
        throw new Error("Failed to authenticate user");
      }
    }
  }

  readonly getAuthApiToken = async (forceRefresh: boolean): Promise<string> => {
    const user = this.auth.currentUser;
    if (!user) {
      throw new Error("Failed to authenticate user");
    }
    return user.getIdToken(forceRefresh);
  };

  getUserBoundAuthTokenProvider(expectedUid?: string): AuthTokenProvider & {
    readonly assertCurrentUser: () => void;
  } {
    const user = this.auth.currentUser;
    if (!user || (expectedUid !== undefined && user.uid !== expectedUid)) {
      throw new Error("Failed to authenticate user");
    }
    return createUserBoundAuthTokenProvider(user, () => this.auth.currentUser);
  }

  public isCurrentAuthUser(uid: string): boolean {
    return this.auth.currentUser?.uid === uid;
  }

  private async authenticated<T>(
    action: string,
    request: () => Promise<T>,
  ): Promise<T> {
    try {
      await this.ensureAuthenticated();
      return request();
    } catch (error) {
      this.services.console.error(`Error ${action}:`, error);
      throw error;
    }
  }

  public beginAuthIntent(method: AuthMethodKey): Promise<AuthIntentResponse> {
    return this.authenticated("beginning auth intent", () =>
      beginAuthIntentViaApi(method, this.getAuthApiToken),
    );
  }

  public getLinkedAuthMethods(): Promise<LinkedAuthMethodsResponse> {
    return this.authenticated("getting linked auth methods", () =>
      getLinkedAuthMethodsViaApi(this.getAuthApiToken),
    );
  }

  public syncProfile(): Promise<LinkedAuthMethodsResponse> {
    return this.authenticated("syncing profile", () =>
      syncProfileViaApi(this.getAuthApiToken),
    );
  }

  public async unlinkAuthMethod(
    method: AuthMethodKey,
  ): Promise<AuthSessionBoundResult<LinkedAuthMethodsResponse>> {
    try {
      const tokenProvider = this.getUserBoundAuthTokenProvider();
      const result = await unlinkAuthMethodViaApi(method, tokenProvider);
      tokenProvider.assertCurrentUser();
      const user = this.auth.currentUser;
      if (
        user &&
        result.profileId &&
        (method === "eth" || method === "sol") &&
        !result.linkedMethods[method]
      )
        this.services.ownProfileStore.unlinkWallet(
          user,
          result.profileId,
          method,
        );
      invalidateInitialIdentity();
      return bindAuthSessionResult(result, tokenProvider.assertCurrentUser);
    } catch (error) {
      this.services.console.error("Error unlinking auth method:", error);
      throw error;
    }
  }

  private getAuthPresentation() {
    const owner = this.services.ownProfileStore.confirmedFor(
      this.auth.currentUser,
    );
    return createAuthPresentation(
      owner?.emoji ?? this.services.storage.getPlayerEmojiId(1),
      owner?.aura ?? this.services.storage.getPlayerEmojiAura("none"),
    );
  }

  private verify(
    action: string,
    request: (
      presentation: ReturnType<typeof createAuthPresentation>,
      token: AuthTokenProvider,
    ) => Promise<AuthVerificationResponse>,
  ) {
    return this.authenticated(action, () =>
      request(this.getAuthPresentation(), this.getUserBoundAuthTokenProvider()),
    );
  }

  public verifyAppleToken(
    intentId: string,
    idToken: string,
    consentSource = "signin",
  ) {
    return this.verify("verifying Apple token", (presentation, token) =>
      verifyAppleTokenViaApi(
        {
          intentId,
          idToken,
          ...presentation,
          consentSource: consentSource === "settings" ? "settings" : "signin",
        },
        token,
      ),
    );
  }

  public beginXRedirectAuth(params: {
    intentId: string;
    consentSource?: XConsentSource;
    returnUrl?: string;
  }): Promise<XRedirectStartResponse> {
    return this.authenticated("beginning X redirect auth", () =>
      beginXRedirectAuthViaApi(
        {
          intentId: params.intentId,
          consentSource: params.consentSource || "signin",
          returnUrl: params.returnUrl || "",
        },
        this.getAuthApiToken,
      ),
    );
  }

  public completeXRedirectAuth({ flowId }: { flowId: string }) {
    return this.verify("completing X redirect auth", (presentation, token) =>
      completeXRedirectAuthViaApi({ flowId, ...presentation }, token),
    );
  }

  public verifySolanaAddress(
    address: string,
    signature: string,
    intentId: string,
  ) {
    return this.verify("verifying Solana address", (presentation, token) =>
      verifySolanaAddressViaApi(
        { address, signature, intentId, ...presentation },
        token,
      ),
    );
  }

  public verifyEthAddress(
    message: string,
    signature: string,
    intentId: string,
  ) {
    return this.verify("verifying Ethereum address", (presentation, token) =>
      verifyEthereumAddressViaApi(
        { message, signature, intentId, ...presentation },
        token,
      ),
    );
  }
}
