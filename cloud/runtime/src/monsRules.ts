type MonsRules = typeof import("mons-rules");
let monsRulesPromise: Promise<MonsRules> | null = null;

export const loadMonsRules = (): Promise<MonsRules> => {
  if (!monsRulesPromise) {
    monsRulesPromise = import("mons-rules");
  }
  return monsRulesPromise;
};
