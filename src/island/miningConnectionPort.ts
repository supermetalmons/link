import type { PlayerMiningMaterials } from "../connection/connectionModels";
import type { MineRockResponse, MiningSnapshot } from "@mons/shared/mining";

export type MiningResult = MineRockResponse & { refreshed?: MiningSnapshot };

export type MiningConnectionPort = {
  mineRock: (
    date: string,
    materials: PlayerMiningMaterials,
    beforeRefresh: () => void,
  ) => Promise<MiningResult>;
};

let miningConnectionPort: MiningConnectionPort | null = null;

export const bindMiningConnection = (port: MiningConnectionPort): void => {
  miningConnectionPort = port;
};

export const getMiningConnection = (): MiningConnectionPort => {
  if (!miningConnectionPort) {
    throw new Error("Mining connection port is not bound.");
  }
  return miningConnectionPort;
};
