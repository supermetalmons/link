import * as bubblegum from "@metaplex-foundation/mpl-bubblegum";
import * as core from "@metaplex-foundation/mpl-core";
import * as umi from "@metaplex-foundation/umi";
import * as defaults from "@metaplex-foundation/umi-bundle-defaults";

const sdks = {
  "@metaplex-foundation/mpl-bubblegum": bubblegum,
  "@metaplex-foundation/mpl-core": core,
  "@metaplex-foundation/umi": umi,
  "@metaplex-foundation/umi-bundle-defaults": defaults,
};

export default function requireSdk(name: keyof typeof sdks) {
  return sdks[name];
}
