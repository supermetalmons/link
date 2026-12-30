import { applicationStorageKey } from "../session/applicationDataStorage.ts";
import { GAME_SESSION_OPERATION_ID_PATTERN } from "@mons/shared/game-sessions";
import { isCanonicalLoginUid, isSafeRecordKey } from "@mons/shared/ids";
import type { InviteMetadataSnapshot } from "@mons/shared/invite-metadata";
import {
  inviteMatchesPlayers,
  parseInviteMatchIndex,
} from "@mons/shared/rematches";

export type RematchEndScope = { loginUid: string; inviteId: string };
export type PendingRematchEnd = RematchEndScope & {
  matchId: string;
  actorUid: string;
  opponentUid?: string;
  inviteRevision?: number;
  operationId: string;
  cancelPending?: boolean;
};

type StoredRematchEnd = { version: 1; record: PendingRematchEnd };
type RematchEndFields = { [Key in keyof PendingRematchEnd]?: unknown };

type Timer = ReturnType<typeof setTimeout> | number;
type Dependencies = {
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  isAuthorized: () => boolean;
  isOnline: () => boolean;
  submit: (record: PendingRematchEnd) => Promise<void | "unpaired">;
  onError: (error: Error) => void;
  onSettled: (record: PendingRematchEnd) => void;
  onIdle?: () => void;
  setTimer?: (callback: () => void, delayMs: number) => Timer;
  clearTimer?: (timer: Timer) => void;
};

export const REMATCH_END_STORAGE_PREFIX = applicationStorageKey(
  "pending-rematch-ends:",
);

export function isUnconditionalRematchEnd(
  record: PendingRematchEnd | null,
): boolean {
  return (
    record !== null &&
    (record.cancelPending === false || record.matchId === record.inviteId)
  );
}

export function rematchEndDeliveryStorageKey(scope: RematchEndScope): string {
  return `${REMATCH_END_STORAGE_PREFIX}${JSON.stringify([
    scope.loginUid,
    scope.inviteId,
  ])}`;
}

function hasRematchEndIdentifiers(
  record: RematchEndFields,
): record is RematchEndFields &
  Pick<PendingRematchEnd, "loginUid" | "inviteId" | "matchId" | "actorUid"> {
  return [
    record.loginUid,
    record.inviteId,
    record.matchId,
    record.actorUid,
  ].every(
    (id) => typeof id === "string" && id === id.trim() && isSafeRecordKey(id),
  );
}

function isPendingRematchEnd(value: unknown): value is PendingRematchEnd {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as RematchEndFields;
  const hasIntent = Object.hasOwn(record, "cancelPending");
  const hasOpponent = Object.hasOwn(record, "opponentUid");
  return (
    Object.keys(record).length ===
      5 + Number(hasIntent) + (hasOpponent ? 2 : 0) &&
    hasOpponent === Object.hasOwn(record, "inviteRevision") &&
    (!hasOpponent ||
      (isCanonicalLoginUid(record.opponentUid) &&
        record.opponentUid !== record.actorUid &&
        typeof record.inviteRevision === "number" &&
        Number.isSafeInteger(record.inviteRevision) &&
        record.inviteRevision >= 0)) &&
    (!hasIntent || typeof record.cancelPending === "boolean") &&
    hasRematchEndIdentifiers(record) &&
    parseInviteMatchIndex(record.inviteId, record.matchId) !== null &&
    (!record.cancelPending || record.matchId !== record.inviteId) &&
    typeof record.operationId === "string" &&
    GAME_SESSION_OPERATION_ID_PATTERN.test(record.operationId)
  );
}

function parseStoredRematchEnd(text: string): PendingRematchEnd | null {
  const parsed: unknown = JSON.parse(text);
  return parsed &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    Object.keys(parsed).length === 2 &&
    "version" in parsed &&
    parsed.version === 1 &&
    "record" in parsed &&
    isPendingRematchEnd(parsed.record)
    ? parsed.record
    : null;
}

function storedRematchEndOperationId(text: string | null): string | null {
  if (!text) return text;
  try {
    return parseStoredRematchEnd(text)?.operationId ?? null;
  } catch {
    return null;
  }
}

function readScopedRematchEnd(
  key: string,
  text: string | null | undefined,
): PendingRematchEnd | null {
  if (!text) return null;
  const record = parseStoredRematchEnd(text);
  if (!record || rematchEndDeliveryStorageKey(record) !== key) {
    throw new Error("invalid-stored-rematch-end");
  }
  return record;
}

export function readPendingRematchEnd(
  scope: RematchEndScope,
  persistence: Pick<Storage, "getItem"> | null,
): PendingRematchEnd | null {
  const key = rematchEndDeliveryStorageKey(scope);
  return readScopedRematchEnd(key, persistence?.getItem(key));
}

function codeOf(error: unknown): string {
  const code =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "unavailable";
  switch (code) {
    case "http-401":
      return "unauthenticated";
    case "http-403":
      return "permission-denied";
    case "http-404":
    case "invite-not-found":
      return "not-found";
    case "http-429":
      return "resource-exhausted";
    default:
      return code;
  }
}

const MAX_UNPAIRED_RETRIES = 3;

function backoff(attempt: number): number {
  return Math.min(60_000, 1_000 * 2 ** Math.min(attempt, 6));
}

function retryDelay(error: unknown, fallbackMs: number): number {
  const requested =
    error && typeof error === "object" && "retryAfterMs" in error
      ? error.retryAfterMs
      : undefined;
  return typeof requested === "number" &&
    Number.isFinite(requested) &&
    requested >= 0
    ? Math.min(2_147_483_647, Math.max(fallbackMs, requested))
    : fallbackMs;
}

function shouldPause(error: unknown): boolean {
  return [
    "unauthenticated",
    "permission-denied",
    "invalid-argument",
    "not-found",
    "failed-precondition",
    "move-authentication-changed",
    "move-snapshot-unavailable",
    "move-delivery-conflict",
    "move-delivery-baseline-conflict",
  ].includes(codeOf(error));
}

export class RematchEndDelivery {
  readonly scope: RematchEndScope;
  private readonly dependencies: Dependencies;
  private readonly key: string;
  private record: PendingRematchEnd | null = null;
  private inFlight: PendingRematchEnd | null = null;
  private pendingRemoval: string | null = null;
  private pendingSave: "initial" | "revision" | null = null;
  private timer: { id: Timer; reason: "error" | "unpaired" } | null = null;
  private failures = 0;
  private paused = false;
  private unpairedReads = 0;

  constructor(scope: RematchEndScope, dependencies: Dependencies) {
    this.scope = { ...scope };
    this.dependencies = dependencies;
    this.key = rematchEndDeliveryStorageKey(scope);
    try {
      const text = dependencies.storage?.getItem(this.key);
      this.record = readScopedRematchEnd(this.key, text);
      if (text === "") this.pendingRemoval = "";
    } catch (error) {
      this.report(error);
    }
  }

  get pending(): PendingRematchEnd | null {
    return this.record ? { ...this.record } : null;
  }

  get retained(): Readonly<PendingRematchEnd> | null {
    return this.record ?? this.inFlight;
  }

  reconcilePlayers(
    invite: Pick<InviteMetadataSnapshot, "hostId" | "guestId" | "revision">,
  ) {
    const record = this.record;
    if (!record?.opponentUid) return true;
    const lastRevision = record.inviteRevision ?? 0;
    if (!invite.guestId || invite.revision < lastRevision) return false;
    if (!inviteMatchesPlayers(invite, record.actorUid, record.opponentUid)) {
      if (invite.revision > lastRevision) this.confirm();
      return false;
    }
    if (invite.revision > lastRevision) {
      record.inviteRevision = invite.revision;
      this.persist(record, "revision");
    }
    if (this.unpairedReads) {
      this.resetPairWait();
      this.pump();
    }
    return true;
  }

  accept(record: PendingRematchEnd): boolean {
    if (
      !isPendingRematchEnd(record) ||
      rematchEndDeliveryStorageKey(record) !== this.key ||
      !this.dependencies.isAuthorized()
    ) {
      return false;
    }
    if (this.record) {
      this.refresh();
      return true;
    }
    this.persist(record);
    this.record = { ...record };
    this.failures = 0;
    this.paused = false;
    this.pump();
    return true;
  }

  rememberCancellation(operationId: string): void {
    const record = this.record;
    if (
      !record ||
      record.operationId !== operationId ||
      record.cancelPending !== undefined
    )
      return;
    record.cancelPending = true;
    this.persist(record, "cancellation");
  }

  private persist(
    record: PendingRematchEnd,
    update?: "initial" | "revision" | "cancellation",
  ): void {
    const initial = !update || this.pendingSave === "initial";
    this.pendingSave = null;
    try {
      const { storage } = this.dependencies;
      if (!storage) throw new Error("rematch-end-storage-unavailable");
      if (update) {
        const stored = readScopedRematchEnd(
          this.key,
          storage.getItem(this.key),
        );
        if (stored ? stored.operationId !== record.operationId : !initial)
          return;
        if (
          update === "revision" &&
          stored &&
          (stored.inviteRevision ?? 0) >= (record.inviteRevision ?? 0)
        )
          return;
      }
      storage.setItem(
        this.key,
        JSON.stringify({ version: 1, record } satisfies StoredRematchEnd),
      );
      this.pendingRemoval = null;
    } catch (error) {
      if (update === "cancellation") this.removeStored(record.operationId);
      else if (this.dependencies.storage) {
        this.pendingSave = initial ? "initial" : "revision";
        if (initial) this.clearSettledStorage();
      }
      this.report(error);
    }
  }

  refresh(): void {
    this.paused = false;
    if (this.record && this.pendingSave)
      this.persist(this.record, this.pendingSave);
    this.resetPairWait();
    this.pump();
  }

  private resetPairWait() {
    this.unpairedReads = 0;
    if (this.timer?.reason === "unpaired") this.clearRetryTimer();
  }

  pause(): void {
    this.paused = true;
    this.clearRetryTimer();
  }

  confirm(): void {
    const record = this.record;
    if (!record) return;
    this.record = null;
    this.pendingSave = null;
    this.unpairedReads = 0;
    this.clearRetryTimer();
    this.failures = 0;
    this.removeStored(record.operationId);
    this.dependencies.onSettled({ ...record });
    if (!this.retained) this.dependencies.onIdle?.();
  }

  clearSettledStorage(): boolean {
    if (this.pendingRemoval !== null) this.removeStored(this.pendingRemoval);
    return this.pendingRemoval === null;
  }

  private removeStored(operationId: string): void {
    const { storage } = this.dependencies;
    if (!storage) return;
    try {
      const text = storage.getItem(this.key);
      const storedId = storedRematchEndOperationId(text);
      if (
        storedId !== null &&
        (storedId === operationId || storedId === this.pendingRemoval)
      ) {
        this.pendingRemoval = storedId;
        try {
          storage.removeItem(this.key);
        } catch (error) {
          // Older tabs also treat an empty entry as a settled operation.
          if (text) {
            storage.setItem(this.key, "");
            this.pendingRemoval = "";
          }
          throw error;
        }
      }
      this.pendingRemoval = null;
    } catch (error) {
      this.pendingRemoval ??= operationId;
      this.report(error);
    }
  }

  private pump(): void {
    const record = this.record;
    if (
      !record ||
      this.inFlight ||
      this.timer !== null ||
      this.unpairedReads > MAX_UNPAIRED_RETRIES ||
      this.paused ||
      !this.dependencies.isAuthorized() ||
      !this.dependencies.isOnline()
    ) {
      return;
    }
    this.inFlight = record;
    void this.send(record);
  }

  private async send(record: PendingRematchEnd): Promise<void> {
    try {
      const outcome = await this.dependencies.submit({ ...record });
      if (
        this.record !== record ||
        this.paused ||
        !this.dependencies.isAuthorized()
      )
        return;
      if (outcome !== "unpaired") return this.confirm();
      const attempt = this.unpairedReads++;
      if (attempt < MAX_UNPAIRED_RETRIES)
        this.scheduleRetry(backoff(attempt), "unpaired");
    } catch (error) {
      if (this.record !== record || this.paused) return;
      this.report(error);
      if (!this.dependencies.isAuthorized() || shouldPause(error)) {
        this.paused = true;
        return;
      }
      const delayMs = retryDelay(
        error,
        codeOf(error) === "resource-exhausted"
          ? 60_000
          : backoff(this.failures),
      );
      this.failures += 1;
      this.scheduleRetry(delayMs, "error");
    } finally {
      this.inFlight = null;
      if (this.record) this.pump();
      else this.dependencies.onIdle?.();
    }
  }

  private scheduleRetry(delayMs: number, reason: "error" | "unpaired") {
    const id = (this.dependencies.setTimer || setTimeout)(() => {
      this.timer = null;
      this.pump();
    }, delayMs);
    this.timer = { id, reason };
  }

  private clearRetryTimer(): void {
    if (this.timer === null) return;
    (this.dependencies.clearTimer || clearTimeout)(this.timer.id);
    this.timer = null;
  }

  private report(error: unknown): void {
    this.dependencies.onError(
      error instanceof Error ? error : new Error(String(error)),
    );
  }
}
