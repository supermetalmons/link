import * as bubblegum from "@metaplex-foundation/mpl-bubblegum";
import * as core from "@metaplex-foundation/mpl-core";
import * as umi from "@metaplex-foundation/umi";
import * as defaults from "@metaplex-foundation/umi-bundle-defaults";
import type { PrizeSdk } from "@mons/runtime/eventPrizes/solana";

export default {
  umi: () => umi,
  defaults: () => defaults,
  core: () => core,
  bubblegum: () => bubblegum,
} satisfies PrizeSdk;
