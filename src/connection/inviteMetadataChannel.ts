import {
  INVITE_METADATA_MAX_MESSAGE_BYTES,
  INVITE_METADATA_REFRESH_MS,
  INVITE_METADATA_SOCKET_PROTOCOL,
  isInviteMetadataMessage,
  type InviteMetadataSnapshot,
  type ReadInviteMetadataResponse,
} from "@mons/shared/invite-metadata";
import {
  InviteMetadataApiError,
  getInviteMetadataSocketUrl,
} from "../services/inviteMetadataApi";
import { SessionApiError } from "../services/sessionApi";
import {
  SnapshotChannel,
  type SnapshotChannelContext,
} from "./snapshotChannel";

type InviteMetadataChannelDependencies =
  SnapshotChannelContext<InviteMetadataSnapshot> & {
    inviteId: string;
    initialSnapshot?: InviteMetadataSnapshot;
    needsHttpRefresh?: () => boolean;
    readMetadata: (signal: AbortSignal) => Promise<ReadInviteMetadataResponse>;
    onSnapshot: (
      snapshot: InviteMetadataSnapshot,
      viewer?: ReadInviteMetadataResponse["viewer"],
    ) => void;
  };

const isReadError = (error: unknown) =>
  error instanceof InviteMetadataApiError || error instanceof SessionApiError;

export class InviteMetadataChannel extends SnapshotChannel<
  InviteMetadataSnapshot,
  ReadInviteMetadataResponse
> {
  constructor(dependencies: InviteMetadataChannelDependencies) {
    let revision = dependencies.initialSnapshot?.revision ?? -1;
    super({
      ...dependencies,
      initialSnapshotAccepted: dependencies.initialSnapshot !== undefined,
      socketUrl: getInviteMetadataSocketUrl(dependencies.inviteId),
      socketProtocol: INVITE_METADATA_SOCKET_PROTOCOL,
      maxMessageBytes: INVITE_METADATA_MAX_MESSAGE_BYTES,
      refreshMs: INVITE_METADATA_REFRESH_MS,
      readSnapshot: dependencies.readMetadata,
      parseMessage: (message) =>
        isInviteMetadataMessage(message) &&
        message.snapshot.inviteId === dependencies.inviteId
          ? message.snapshot
          : null,
      retryAfterMs: (error) =>
        isReadError(error) ? (error.retryAfterMs ?? 0) : 0,
      readError: (error) =>
        isReadError(error)
          ? error
          : new InviteMetadataApiError("metadata-unavailable"),
      channelError: () =>
        new InviteMetadataApiError("metadata-channel-unavailable"),
      onSnapshot: (snapshot, response) => {
        if (
          snapshot.inviteId !== dependencies.inviteId ||
          snapshot.revision < revision ||
          (snapshot.revision === revision && !response?.viewer)
        )
          return;
        revision = snapshot.revision;
        dependencies.onSnapshot(snapshot, response?.viewer);
      },
    });
  }
}
