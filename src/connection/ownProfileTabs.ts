import { isProfileRevision } from "@mons/shared/data-contract";
import {
  profileCustomizationValue,
  type ProfileCustomizationValue,
  type ProfileCustomizationUpdateResponse,
  type ReadablePlayerProfile,
} from "@mons/shared/profiles";
import {
  applicationStorageKey,
  profileEditScope,
} from "../session/applicationDataStorage";
import type { SessionUser } from "../session/sessionAuth";
import { presentationRevision } from "../utils/playerRatings";
import type { storage } from "../utils/storage";
import {
  editKey,
  editTarget,
  ownProfileStore,
  sameSelection,
  type Customization,
  type ProfileEdit,
  type ProfileEditEvent,
} from "./ownProfileStore";
import {
  createProfileEditJournal,
  type PendingCustomization,
} from "./profileEditJournal";

type Result = {
  ok: boolean;
  applied?: ProfileEditEvent["applied"];
  profile?: ReadablePlayerProfile;
  profileRevision?: number;
};
type Write<T> = (
  base?: ProfileCustomizationValue,
  revision?: number,
) => Promise<T>;
type Options = {
  persist: (edit: Customization) => Promise<ProfileCustomizationUpdateResponse>;
  refresh: () => Promise<ReadablePlayerProfile>;
  marker: Pick<typeof storage, "setLastProfileSave">;
};
type Job = {
  run: () => Promise<void>;
  cancel: () => void;
  intent: PendingCustomization | undefined;
};

export function openProfileTabs(
  user: SessionUser,
  profileId: string,
  { persist, refresh, marker }: Options,
) {
  const scope = profileEditScope(user, profileId);
  const journal = createProfileEditJournal(scope);
  const waiting = new Map<string, Job>();
  let inFlight: PendingCustomization | undefined;
  let closed = false;
  let tail = Promise.resolve();

  function current() {
    const profile = ownProfileStore.confirmedFor(user);
    if (closed || profile?.id !== profileId)
      throw new Error("authentication-changed");
    return profile;
  }

  function onStorage(event: StorageEvent) {
    if (
      closed ||
      event.key !== applicationStorageKey("lastProfileSave") ||
      !event.newValue
    )
      return;
    let value: unknown;
    try {
      value = JSON.parse(event.newValue);
    } catch {
      return;
    }
    if (typeof value === "string" && value.startsWith(scope))
      void refresh().catch(() => undefined);
  }
  function close() {
    closed = true;
    globalThis.removeEventListener?.("storage", onStorage);
    globalThis.removeEventListener?.("pagehide", onPageHide);
  }
  function onPageHide(event: PageTransitionEvent) {
    if (!event.persisted) close();
  }
  globalThis.addEventListener?.("pagehide", onPageHide);
  globalThis.addEventListener?.("storage", onStorage);

  function notifyIfConfirmed({ edit, revision, sent }: PendingCustomization) {
    const profile = current();
    const matches = (guard?: number, target?: ProfileCustomizationValue) =>
      isProfileRevision(guard) &&
      presentationRevision(profile) > guard &&
      sameSelection(profileCustomizationValue(profile, edit), target);
    if (
      matches(revision, editTarget(edit)) ||
      matches(sent?.revision, sent?.target)
    )
      marker.setLastProfileSave(scope + crypto.randomUUID());
  }

  async function write<T extends Result>(
    send: Write<T>,
    intent?: PendingCustomization,
  ): Promise<T | ProfileCustomizationUpdateResponse> {
    if (!intent) return send();
    if (!intent.revision && !presentationRevision(current())) await refresh();
    const { edit, base } = intent;
    const profile = current();
    const revision = intent.revision ?? presentationRevision(profile);
    if (!revision) throw new Error("profile-revision-unavailable");
    if (
      waiting.has(editKey(edit)) ||
      !sameSelection(profileCustomizationValue(profile, edit), base)
    )
      throw new Error("profile-edit-superseded");

    inFlight = { ...intent, revision };
    if (!intent.revision) journal.write(inFlight);
    try {
      return await send(base, revision);
    } catch (error) {
      current();
      if (!(error instanceof Error)) throw error;
      const uncertain =
        "code" in error &&
        error.code === "unavailable" &&
        error.message !== "profile-customization-service-unavailable";
      if (
        !uncertain &&
        error.message !== "profile-customization-conflict" &&
        error.message !== "profile-customization-stale"
      )
        throw error;
      await refresh();
      const latest = current();
      const fresh = presentationRevision(latest);
      if (
        uncertain &&
        fresh > revision &&
        sameSelection(profileCustomizationValue(latest, edit), editTarget(edit))
      )
        return { ok: true, profileRevision: fresh };
      throw error;
    } finally {
      inFlight = undefined;
    }
  }

  function prepareEdit(
    edit: Customization,
    key: string,
  ): PendingCustomization | undefined {
    const queued = waiting.get(key);
    if (queued?.intent) return { ...queued.intent, edit };
    if (inFlight?.revision && editKey(inFlight.edit) === key) {
      const { revision, base } = inFlight;
      return {
        edit,
        base,
        revision,
        sent: { revision, target: editTarget(inFlight.edit) },
      };
    }
    const profile = current();
    const base = profileCustomizationValue(profile, edit);
    const revision = presentationRevision(profile);
    if (base !== undefined)
      return { edit, base, ...(revision && { revision }) };
  }

  function save<T extends Result>(
    edit: ProfileEdit,
    send: Write<T>,
    recovery?: PendingCustomization,
  ) {
    const key = editKey(edit);
    const token = crypto.randomUUID();
    const originalName =
      edit.field === "username" ? current().username || null : undefined;
    const intent =
      recovery ??
      (edit.field === "username" ? undefined : prepareEdit(edit, key));
    if (intent && !recovery) journal.write(intent);
    if (!recovery && edit.field !== "username")
      ownProfileStore.apply({ edit, token, status: "pending" });

    async function run() {
      try {
        const before = current();
        if (
          originalName !== undefined &&
          (before.username || null) !== originalName
        )
          throw new Error("profile-edit-superseded");
        const result = await write(send, intent);
        if (!result.ok) {
          if (!closed) ownProfileStore.apply({ edit, token, status: "failed" });
          return result;
        }
        const { profileRevision, profile } = result;
        const confirmed = current();
        const uncertainName =
          edit.field === "username" &&
          !profileRevision &&
          confirmed.username !== before.username &&
          confirmed.username !== edit.value;
        if (profile) {
          if (profile.id !== profileId)
            throw new Error("authentication-changed");
          ownProfileStore.acceptLookup(user, profile);
        } else if (
          uncertainName ||
          (edit.field === "username" &&
            profileRevision &&
            profileRevision > presentationRevision(confirmed))
        )
          await refresh().catch(() => undefined);
        current();
        if (!uncertainName) {
          ownProfileStore.apply({
            edit,
            token,
            status: "saved",
            applied: result.applied,
            ...(profileRevision && { profileRevision }),
          });
        }
        const next = waiting.get(key)?.intent;
        if (next && intent && result.applied && profileRevision) {
          const target = editTarget(intent.edit);
          if (target !== undefined) {
            next.base = target;
            next.revision = profileRevision;
            delete next.sent;
            journal.write(next);
          }
        }
        marker.setLastProfileSave(scope + token);
        return result;
      } catch (error) {
        if (!closed) {
          if (recovery) notifyIfConfirmed(recovery);
          ownProfileStore.apply({ edit, token, status: "failed" });
        }
        throw error;
      } finally {
        if (!closed && intent && !waiting.has(key)) journal.remove(intent.edit);
      }
    }

    return new Promise<T | ProfileCustomizationUpdateResponse>(
      (resolve, reject) => {
        const previous = waiting.get(key);
        waiting.set(key, {
          intent: recovery ? undefined : intent,
          run: () => run().then(resolve, reject),
          cancel: () => reject(new Error("profile-edit-superseded")),
        });
        if (previous) return previous.cancel();
        tail = tail.then(() => {
          const job = waiting.get(key)!;
          waiting.delete(key);
          return job.run();
        });
      },
    );
  }

  for (const entry of journal.unfinished()) {
    const profile = current();
    const value = profileCustomizationValue(profile, entry.edit);
    if (!sameSelection(value, entry.base)) {
      notifyIfConfirmed(entry);
      journal.remove(entry.edit);
      continue;
    }
    void save(
      entry.edit,
      (ifCurrent, ifProfileRevision) => {
        if (ifCurrent === undefined || !ifProfileRevision)
          throw new Error("missing-profile-guard");
        return persist({
          ...entry.edit,
          ifCurrent,
          ifProfileRevision,
          ifProfileId: profileId,
        });
      },
      entry,
    ).catch(() => undefined);
  }

  return { close, save };
}
