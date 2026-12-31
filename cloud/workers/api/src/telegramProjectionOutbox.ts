import {
  isAutomatchTelegramOutboxRecord,
  type AutomatchTelegramOutboxRecord,
} from "@mons/runtime/automatchRecords";
import {
  isEventProjectionPending,
  type EventTelegramProjectionRequest,
} from "@mons/runtime/eventProjectionOutboxRecords";

export const EVENT_TELEGRAM_PROJECTION_SCHEMA_VERSION = 1;
export type { EventTelegramProjectionRequest } from "@mons/runtime/eventProjectionOutboxRecords";

export function parseAutomatchTelegramProjectionOutbox(
  value: unknown,
): Extract<AutomatchTelegramOutboxRecord, { status: "pending" }> | null {
  return isAutomatchTelegramOutboxRecord(value) && value.status === "pending"
    ? value
    : null;
}

export function parseEventProjectionOutbox(
  value: unknown,
): EventTelegramProjectionRequest | null {
  return isEventProjectionPending("telegram", value) ? value : null;
}
