import { defineConfig } from "cf/config";

export default defineConfig({
  accountId: "e25f90fc073ea309b54b8b5144bf28e0",
  worker: {
    name: "mons-link",
    compatibilityDate: "2026-08-05",
    workersDev: false,
    previewUrls: true,
    assets: {
      notFoundHandling: "single-page-application",
    },
    domains: ["mons.link"],
  },
});
