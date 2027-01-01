import type { Problem } from "../../src/content/problems";
export const problems: Pick<Problem, "id" | "icon" | "label">[] = [];
export const completedProblemIds = new Set<string>();
export const getCompletedProblemIds = () => completedProblemIds;
export const useGameAssets = () => ({ assets: null, isLoading: false });
