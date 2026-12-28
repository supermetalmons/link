import type {
  Aura,
  CardBackgroundId,
  CardSubtitleId,
  EmojiId,
  ProfileCounter,
  SelectedMons,
  StickerSlot,
  StickerName,
  StickerMap,
  MonSelectionKind,
} from "@mons/shared/appearance";
import { isEmojiId } from "@mons/shared/appearance";

export type ShinyCardUpdateSource = "default" | "inventory";

/** @knipExternal Imported by the generated type probe in test/shinyCardEditTypes.test.mjs. */
export type UndoIntent<T> =
  { readonly kind: "record"; readonly value: T } | { readonly kind: "skip" };

type ShinyCardValues = {
  profileCounter: ProfileCounter;
  emojiAndAura: { emojiId: EmojiId; aura: Aura };
  bg: CardBackgroundId;
  subtitle: CardSubtitleId;
} & SelectedMons & { [Slot in StickerSlot]: StickerName<Slot> | undefined };

type CardField = keyof ShinyCardValues;
export type ShinyCardChange<K extends CardField = CardField> = {
  [Type in K]: {
    readonly contentType: Type;
    readonly value: ShinyCardValues[Type];
  };
}[K];

type EditFor<Fields, K extends keyof Fields> = {
  [Type in K]-?: {
    readonly contentType: Type;
    readonly value: Fields[Type];
    readonly undo: UndoIntent<Fields[Type]>;
  };
}[K];

export type ShinyCardEdit<K extends CardField = CardField> = EditFor<
  ShinyCardValues,
  K
>;
export type ShinyCardUndoEntry = ShinyCardChange;

export function getShinyCardUndoEntry<K extends CardField>(
  edit: ShinyCardEdit<K>,
): ShinyCardChange<K> | null {
  return edit.undo.kind === "skip"
    ? null
    : { contentType: edit.contentType, value: edit.undo.value };
}

export class ProfileScopedUndoHistory {
  private profileId: string | null = null;
  private entries: ShinyCardUndoEntry[] = [];

  synchronize(profileId: string | null): string | null {
    if (this.profileId !== profileId) {
      this.entries = [];
      this.profileId = profileId;
    }
    return profileId;
  }

  enqueue(
    profileId: string | null,
    currentProfileId: string | null,
    entry: ShinyCardUndoEntry,
  ): void {
    this.synchronize(currentProfileId);
    if (profileId && profileId === currentProfileId) this.entries.push(entry);
  }

  pop(profileId: string | null): ShinyCardUndoEntry | undefined {
    this.synchronize(profileId);
    return this.entries.pop();
  }

  discard(...fields: CardField[]): void {
    if (fields.length)
      this.entries = this.entries.filter(
        ({ contentType }) => !fields.includes(contentType),
      );
  }

  get size(): number {
    return this.entries.length;
  }
}

export function createMonCardEdit<K extends MonSelectionKind>(
  kind: K,
  current: SelectedMons,
  next: SelectedMons,
): EditFor<SelectedMons, K> {
  return {
    contentType: kind,
    value: next[kind],
    undo: { kind: "record", value: current[kind] },
  };
}

export function createStickerCardEdit<K extends StickerSlot>(
  slot: K,
  current: StickerMap,
  next: StickerMap,
): EditFor<StickerMap, K> {
  return {
    contentType: slot,
    value: next[slot],
    undo: { kind: "record", value: current[slot] },
  };
}

export const isInventoryEmojiId = (
  emojiId: EmojiId | null | undefined,
  inventoryStartId: number,
): boolean => {
  return isEmojiId(emojiId) && emojiId >= inventoryStartId;
};

export const getNextRegularId = (
  currentId: number,
  regularItemCount: number,
): number => {
  if (
    regularItemCount <= 0 ||
    !Number.isFinite(currentId) ||
    currentId < 0 ||
    currentId >= regularItemCount
  ) {
    return 0;
  }
  return (currentId + 1) % regularItemCount;
};

export const getShinyCardUndoUpdateSource = (
  entry: ShinyCardUndoEntry,
  options: {
    inventoryEmojiStartId: number;
    inventoryBackgroundId: number;
    inventoryDrainerId: number;
    inventoryStickerType: string;
    inventoryStickerName: string;
  },
): ShinyCardUpdateSource => {
  if (entry.contentType === "emojiAndAura") {
    const emojiAndAura = entry.value;
    return isInventoryEmojiId(
      emojiAndAura?.emojiId,
      options.inventoryEmojiStartId,
    ) || emojiAndAura?.aura === "rainbow"
      ? "inventory"
      : "default";
  }
  if (entry.contentType === "bg") {
    return entry.value === options.inventoryBackgroundId
      ? "inventory"
      : "default";
  }
  if (entry.contentType === "drainer") {
    return entry.value === options.inventoryDrainerId ? "inventory" : "default";
  }
  if (entry.contentType === options.inventoryStickerType) {
    return entry.value === options.inventoryStickerName
      ? "inventory"
      : "default";
  }
  return "default";
};
