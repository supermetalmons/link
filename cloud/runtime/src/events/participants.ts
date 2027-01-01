import type { EventDocument } from "./documents.ts";
import { eventParticipants, eventParticipantEntries } from "./documents.ts";

const getEventParticipantIds = (
  event: Pick<EventDocument, "participants"> | null | undefined,
) =>
  eventParticipantEntries(eventParticipants(event)).map(
    ([profileId]) => profileId,
  );

export { getEventParticipantIds };
