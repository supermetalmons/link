"use strict";
const {
  TELEGRAM_MESSAGE_ROOT,
  validateTelegramMessageKey,
  buildTelegramSendDesired,
  buildTelegramEditDesired,
  buildTelegramDeleteDesired,
  resolveTelegramDestination,
} = require("@mons/runtime/telegram/desiredStateCore");
/**
 * @template {import("@mons/runtime/telegram/desiredStateCore").TelegramDesired} Desired
 * @param {unknown} messageKey
 * @param {Desired} desired
 * @returns {Record<string, Desired>}
 */
const buildDesiredUpdates = (messageKey, desired) => ({
  [`${TELEGRAM_MESSAGE_ROOT}/${validateTelegramMessageKey(messageKey)}/desired`]:
    desired,
});

/** @param {import("@mons/runtime/telegram/desiredStateCore").TelegramSendDesiredInput & {messageKey: string}} input */
const buildTelegramSendUpdates = ({ messageKey, ...desiredInput }) =>
  buildDesiredUpdates(messageKey, buildTelegramSendDesired(desiredInput));

/** @param {import("@mons/runtime/telegram/desiredStateCore").TelegramEditDesiredInput & {messageKey: string}} input */
const buildTelegramEditUpdates = ({ messageKey, ...desiredInput }) =>
  buildDesiredUpdates(messageKey, buildTelegramEditDesired(desiredInput));

/** @param {import("@mons/runtime/telegram/desiredStateCore").TelegramDeleteDesiredInput & {messageKey: string}} input */
const buildTelegramDeleteUpdates = ({ messageKey, ...desiredInput }) =>
  buildDesiredUpdates(messageKey, buildTelegramDeleteDesired(desiredInput));

module.exports = {
  validateTelegramMessageKey,
  buildTelegramSendDesired,
  buildTelegramEditDesired,
  buildTelegramDeleteDesired,
  resolveTelegramDestination,
  buildTelegramSendUpdates,
  buildTelegramEditUpdates,
  buildTelegramDeleteUpdates,
};
