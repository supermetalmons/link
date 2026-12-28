import {
  isProfileCustomizationUpdateRequest,
  type ProfileCustomizationValue,
} from "@mons/shared/profiles";
import { editKey, type Customization } from "./ownProfileStore";

type SentSelection = {
  revision: number;
  target: ProfileCustomizationValue | undefined;
};

export type PendingCustomization = {
  edit: Customization;
  base: ProfileCustomizationValue;
  revision?: number;
  sent?: SentSelection;
};

function isPendingCustomization(value: unknown): value is PendingCustomization {
  if (
    !value ||
    typeof value !== "object" ||
    !("edit" in value) ||
    !("base" in value)
  )
    return false;
  const { edit, base } = value;
  if (!isProfileCustomizationUpdateRequest(edit) || "ifCurrent" in edit)
    return false;
  const validGuard = (ifCurrent: unknown, ifProfileRevision?: unknown) =>
    isProfileCustomizationUpdateRequest({
      ...edit,
      ifCurrent,
      ...(ifProfileRevision !== undefined && { ifProfileRevision }),
    });
  if (!validGuard(base, "revision" in value ? value.revision : undefined))
    return false;
  if (!("sent" in value)) return true;
  const { sent } = value;
  return (
    !!sent &&
    typeof sent === "object" &&
    "revision" in sent &&
    "target" in sent &&
    validGuard(sent.target, sent.revision)
  );
}

// Once dispatched, replay the exact guard.
export function createProfileEditJournal(scope: string) {
  const key = (edit: Customization) => scope + editKey(edit);
  function remove(edit: Customization) {
    try {
      sessionStorage.removeItem(key(edit));
    } catch {}
  }
  function write(entry: PendingCustomization) {
    try {
      sessionStorage.setItem(key(entry.edit), JSON.stringify(entry));
    } catch {
      remove(entry.edit);
    }
  }
  function unfinished() {
    const entries: PendingCustomization[] = [];
    try {
      for (const name of Object.keys(sessionStorage)) {
        if (!name.startsWith(scope)) continue;
        try {
          const entry: unknown = JSON.parse(
            sessionStorage.getItem(name) ?? "null",
          );
          if (isPendingCustomization(entry) && key(entry.edit) === name) {
            entries.push(entry);
            continue;
          }
        } catch {}
        sessionStorage.removeItem(name);
      }
    } catch {}
    return entries.sort((a, b) => Number(!a.revision) - Number(!b.revision));
  }
  return { remove, write, unfinished };
}
