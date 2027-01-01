import { STICKER_ID_WHITELIST, type Reaction } from "@mons/shared/reactions";

export type ReactionActionsOptions = {
  isVisible: boolean;
  canSendSticker: (stickerId: number) => boolean;
  dismissPicker: () => void;
  setDisabled: (disabled: boolean) => void;
  setMatchScopedTimeout: (callback: () => void, delay: number) => number;
};

type ReactionRuntime = {
  connection: {
    createSessionGuard(): () => boolean;
  };
  matchClient: {
    sendVoiceReaction(reaction: Reaction): void;
  };
  getContext(): { isGameWithBot: boolean; puzzleMode: boolean };
  newReactionOfKind(kind: string): Reaction;
  newStickerReaction(stickerId: number): Reaction;
  playReaction(reaction: Reaction): void;
  playSentSound(): void;
  playReceivedSound(): void;
  isLocalPlayerOnOpponentSide(): boolean;
  isMetadataSideDisplayedAtOpponentSlot(opponent: boolean): boolean;
  showVideoReaction(opponent: boolean, stickerId: number): void;
  showVoiceReactionText(reaction: string, opponent: boolean): void;
  random(): number;
};

export function createReactionActions(
  {
    isVisible,
    canSendSticker,
    dismissPicker,
    setDisabled,
    setMatchScopedTimeout,
  }: ReactionActionsOptions,
  {
    connection,
    matchClient,
    getContext,
    newReactionOfKind,
    newStickerReaction,
    playReaction,
    playSentSound,
    playReceivedSound,
    isLocalPlayerOnOpponentSide,
    isMetadataSideDisplayedAtOpponentSlot,
    showVideoReaction,
    showVoiceReactionText,
    random,
  }: ReactionRuntime,
) {
  function completeReaction(
    createNetworkReaction: () => Reaction,
    createBotReply: () => () => void,
    botReplyDelayMs: number,
  ) {
    if (getContext().isGameWithBot) {
      const sessionGuard = connection.createSessionGuard();
      const reply = createBotReply();
      setMatchScopedTimeout(() => {
        if (!sessionGuard()) {
          return;
        }
        reply();
      }, botReplyDelayMs);
    } else if (!getContext().puzzleMode) {
      matchClient.sendVoiceReaction(createNetworkReaction());
      setDisabled(true);
      setMatchScopedTimeout(() => {
        setDisabled(false);
      }, 9999);
    }
  }

  function handleStickerSelect(stickerId: number) {
    if (!isVisible) {
      dismissPicker();
      return;
    }
    if (!canSendSticker(stickerId)) {
      dismissPicker();
      return;
    }
    dismissPicker();
    showVideoReaction(
      isMetadataSideDisplayedAtOpponentSlot(isLocalPlayerOnOpponentSide()),
      stickerId,
    );
    playSentSound();
    completeReaction(
      () => newStickerReaction(stickerId),
      () => {
        const responseStickerId =
          STICKER_ID_WHITELIST[
            Math.floor(random() * STICKER_ID_WHITELIST.length)
          ]!;
        return () => {
          showVideoReaction(
            isMetadataSideDisplayedAtOpponentSlot(true),
            responseStickerId,
          );
          playReceivedSound();
        };
      },
      5000,
    );
  }

  function handleReactionSelect(reaction: string) {
    if (!isVisible) {
      dismissPicker();
      return;
    }
    dismissPicker();
    const reactionObj = newReactionOfKind(reaction);
    playReaction(reactionObj);
    showVoiceReactionText(reaction, isLocalPlayerOnOpponentSide());
    completeReaction(
      () => reactionObj,
      () => {
        const responseReactionObj = newReactionOfKind(reaction);
        return () => {
          playReaction(responseReactionObj);
          showVoiceReactionText(reaction, true);
        };
      },
      2000,
    );
  }

  return { handleStickerSelect, handleReactionSelect };
}
