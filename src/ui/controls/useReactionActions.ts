import { useMemo } from "react";
import { connection, matchClient } from "../../connection/connection";
import {
  newReactionOfKind,
  newStickerReaction,
  playReaction,
  playSounds,
} from "../../content/sounds";
import { getGameControlsSnapshot } from "../../game/gameControlsStore";
import { Sound } from "../../utils/gameModels";
import {
  getOpponentReactionUid,
  isMetadataSideDisplayedAtOpponentSlot,
  showVideoReaction,
  showVoiceReactionText,
} from "./boardReactionPort";
import {
  createReactionActions,
  type ReactionActionsOptions,
} from "./reactionActions";

export const useReactionActions = ({
  isVisible,
  canSendSticker,
  dismissPicker,
  setDisabled,
  setMatchScopedTimeout,
}: ReactionActionsOptions) =>
  useMemo(
    () =>
      createReactionActions(
        {
          isVisible,
          canSendSticker,
          dismissPicker,
          setDisabled,
          setMatchScopedTimeout,
        },
        {
          connection,
          matchClient,
          getContext: () => getGameControlsSnapshot().context,
          newReactionOfKind,
          newStickerReaction,
          playReaction,
          playSentSound: () => playSounds([Sound.EmoteSent]),
          playReceivedSound: () => playSounds([Sound.EmoteReceived]),
          isLocalPlayerOnOpponentSide() {
            const uid = matchClient.getSameProfilePlayerUid();
            return !!uid && uid === getOpponentReactionUid();
          },
          isMetadataSideDisplayedAtOpponentSlot,
          showVideoReaction,
          showVoiceReactionText,
          random: () => Math.random(),
        },
      ),
    [
      isVisible,
      canSendSticker,
      dismissPicker,
      setDisabled,
      setMatchScopedTimeout,
    ],
  );
