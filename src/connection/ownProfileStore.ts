import type { ProfileAppearance } from "@mons/shared/appearance";
import {
  resolveProfileSelection,
  type ProfileCustomizationUpdateResponse,
  type ProfileCustomizationUpdateRequest,
} from "@mons/shared/profiles";
import type { SessionUser } from "../session/sessionAuth";
import {
  hasNewerPresentation,
  mergeProfilePresentation,
  recordPresentationWrite,
  presentationOrder,
  presentationRevision,
  profilePresentation,
} from "../utils/playerRatings";
import type { PlayerProfile } from "./connectionModels";

export type OwnProfilePresentation = Readonly<
  Pick<PlayerProfile, "id" | "username" | "eth" | "sol"> & ProfileAppearance
>;

export type Customization = Exclude<
  ProfileCustomizationUpdateRequest,
  { field: "completedProblems" | "tutorialCompleted" }
>;

export type ProfileEdit =
  Customization | { field: "username"; value: string | null };

export type ProfileEditEvent = {
  edit: ProfileEdit;
  token: string;
  status: "pending" | "saved" | "failed";
  applied?: ProfileCustomizationUpdateResponse["applied"];
  profileRevision?: number;
};

type Source =
  "preview" | "saved" | "rollback" | "lookup" | "identity" | "reset";
type Listener = (
  next: OwnProfilePresentation | undefined,
  previous: OwnProfilePresentation | undefined,
  source: Source,
  failedEdit?: ProfileEdit,
) => void;

export function sameSelection(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object")
    return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) =>
        Object.hasOwn(right, key) &&
        Reflect.get(left, key) === Reflect.get(right, key),
    )
  );
}

function presentation(profile: PlayerProfile): OwnProfilePresentation {
  return {
    id: profile.id,
    eth: profile.eth,
    sol: profile.sol,
    ...profilePresentation(profile),
    username: profile.username || null,
  };
}

function sameFields<T extends object>(a: T, b: T) {
  return (Object.keys(a) as (keyof T)[]).every((key) =>
    sameSelection(a[key], b[key]),
  );
}

export function editKey(edit: ProfileEdit): string {
  return "slot" in edit && edit.slot
    ? edit.field + ":" + edit.slot
    : edit.field;
}

export function editTarget(edit: Customization) {
  if (edit.field === "profileMons")
    return edit.slot ? edit.value?.[edit.slot] : undefined;
  if (edit.field === "cardStickers")
    return edit.slot ? (edit.value[edit.slot] ?? null) : undefined;
  return edit.value;
}

function applyEdit(target: PlayerProfile, edit: ProfileEdit) {
  if (edit.field === "emojiAndAura") Object.assign(target, edit.value);
  else if (edit.field === "username") target.username = edit.value;
  else {
    const { field, value } = resolveProfileSelection(target, edit) ?? edit;
    Object.assign(target, { [field]: value });
  }
}

export class OwnProfileStore {
  private user: SessionUser | null = null;
  private confirmed: PlayerProfile | undefined;
  private current: PlayerProfile | undefined;
  private snapshot: OwnProfilePresentation | undefined;
  private readonly listeners = new Set<Listener>();
  private readonly pending = new Map<string, ProfileEditEvent>();

  subscribe = (listener: Listener) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  get = (profileId: string | null) =>
    this.snapshot?.id === profileId ? this.snapshot : undefined;

  profileFor(user: SessionUser | null) {
    return user && user === this.user ? this.current : undefined;
  }

  confirmedFor(user: SessionUser | null) {
    return user === this.user ? this.confirmed : undefined;
  }

  reset() {
    this.user = null;
    this.confirmed = undefined;
    this.pending.clear();
    this.publish("reset");
  }

  private project(base: PlayerProfile) {
    if (!this.pending.size) return base;
    const visible = mergeProfilePresentation(base);
    for (const { edit } of this.pending.values()) applyEdit(visible, edit);
    return visible;
  }

  private publish(source: Source, failedEdit?: ProfileEdit) {
    this.current = this.confirmed && this.project(this.confirmed);
    const previous = this.snapshot;
    const next = this.current && presentation(this.current);
    if (!previous || !next || !sameFields(previous, next)) this.snapshot = next;
    if (!previous && !next) return;
    for (const listener of this.listeners) {
      try {
        listener(this.snapshot, previous, source, failedEdit);
      } catch (error) {
        console.error("Failed to display profile update:", error);
      }
    }
  }

  private identity(profile: PlayerProfile) {
    const base = this.confirmed;
    return base &&
      hasNewerPresentation(base, profile) &&
      (presentationOrder(profile) ||
        (presentationRevision(profile) && presentationRevision(base)))
      ? mergeProfilePresentation(profile, base)
      : profile;
  }

  previewIdentity(user: SessionUser | null, profile: PlayerProfile) {
    if (!user || this.user !== user || this.confirmed?.id !== profile.id)
      return { visible: profile, cached: profile };
    const cached = this.identity(profile);
    return { visible: this.project(cached), cached };
  }

  verify(user: SessionUser, profile: PlayerProfile) {
    if (this.user !== user || this.confirmed?.id !== profile.id) {
      this.reset();
      this.user = user;
    }
    this.confirmed = this.identity(profile);
    this.publish("identity");
  }

  unlinkWallet(user: SessionUser, profileId: string, method: "eth" | "sol") {
    if (this.user !== user || this.confirmed?.id !== profileId) return;
    this.confirmed = mergeProfilePresentation(this.confirmed);
    this.confirmed[method] = null;
    this.publish("saved");
  }

  acceptLookup(user: SessionUser, lookup: PlayerProfile): PlayerProfile {
    const base = this.confirmedFor(user);
    if (!base || base.id !== lookup.id) return lookup;
    const revision = presentationRevision(lookup);
    // A full read can fill fields skipped by a partial save at the same revision.
    if (
      (revision && revision === presentationRevision(base)) ||
      hasNewerPresentation(lookup, base)
    ) {
      this.confirmed = mergeProfilePresentation(base, lookup);
      this.publish("lookup");
    }
    if (!this.current) return lookup;
    const visible = mergeProfilePresentation(lookup, this.current);
    visible.eth = this.current.eth;
    visible.sol = this.current.sol;
    return visible;
  }

  apply(event: ProfileEditEvent) {
    if (!this.confirmed) return;
    const { edit, token, status, applied } = event;
    const key = editKey(edit);
    if (status === "pending") {
      this.pending.set(key, event);
      this.publish("preview");
      return;
    }
    const latest = this.pending.get(key)?.token === token;
    if (latest) this.pending.delete(key);
    if (status === "failed") {
      if (latest) this.publish("rollback", edit);
      return;
    }
    const revision = event.profileRevision;
    if (
      revision === undefined ||
      revision > presentationRevision(this.confirmed)
    ) {
      const next = mergeProfilePresentation(this.confirmed);
      applyEdit(next, applied ?? edit);
      recordPresentationWrite(next, revision);
      this.confirmed = next;
    }
    this.publish("saved");
  }
}

export const ownProfileStore = new OwnProfileStore();
export const getOwnProfilePresentation = ownProfileStore.get;
export const subscribeOwnProfilePresentation = (listener: Listener) =>
  ownProfileStore.subscribe((next, previous, source) => {
    if (next !== previous) listener(next, previous, source);
  });
