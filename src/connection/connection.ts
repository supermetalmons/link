import { browserServices } from "./browserConnectionServices";
import { Connection } from "./connectionRuntime";
export type {
  EventScheduleTimezone,
  EventCreateDateTimePayload,
  NavigationGamesPageCursor,
} from "./connectionRuntime";
export const connection = new Connection(browserServices);
connection.listenForReconnects();
