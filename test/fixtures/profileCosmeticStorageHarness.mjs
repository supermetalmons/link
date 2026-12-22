import { createProfileCosmeticWrites } from "../../src/utils/profileCosmeticStorage.ts";

/**
 * @param {NonNullable<Parameters<typeof createProfileCosmeticWrites>[1]>} storage
 * @param {Pick<Storage, "getItem">} localStorage
 * @param {(key: string) => string} [toStorageKey]
 * @returns {typeof createProfileCosmeticWrites}
 */
export const bindProfileCosmeticStorage =
  (storage, localStorage, toStorageKey = (key) => key) =>
  (profile) =>
    createProfileCosmeticWrites(profile, storage, (key) =>
      localStorage.getItem(toStorageKey(key)),
    );
