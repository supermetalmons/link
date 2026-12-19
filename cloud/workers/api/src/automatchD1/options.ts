import type { AutomatchRuntimeControl } from "./types.ts";

export type AutomatchD1StoreOptions = {
  now?: () => number;
  writeGuards?: () => readonly D1PreparedStatement[];
  assertRecoveryBackend?: (mode: AutomatchRuntimeControl) => void;
};
