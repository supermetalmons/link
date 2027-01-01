import assert from "node:assert/strict";
import { win32 } from "node:path";
import test from "node:test";
import {
  createComponentResolver,
  modulePath,
} from "./support/componentModules.ts";

const replacements = {
  "controls.ts": ["connection/connection", "ui/NavigationPicker"],
};

test("Windows fixture paths match Vite's slash-separated importers", () => {
  const root = win32.resolve("C:/checkout/mons link");
  const resolve = createComponentResolver(root, replacements);
  const importer = "C:/checkout/mons link/src/ui/BottomControls.tsx";
  const fixture = "C:/checkout/mons link/test/fixtures/controls.ts";
  assert.equal(resolve("../connection/connection", importer), fixture);
  assert.equal(
    resolve("./NavigationPicker.tsx", win32.normalize(importer)),
    fixture,
  );
  assert.equal(
    modulePath(win32.join(root, "src/ui/BoardComponent.tsx")),
    "C:/checkout/mons link/src/ui/BoardComponent.tsx",
  );
});

test("only relative application imports use component replacements", () => {
  const resolve = createComponentResolver("/checkout", replacements);
  const importer = "/checkout/src/ui/controls/useAutomatchControls.ts";
  assert.equal(
    resolve("../../connection/connection.ts", importer),
    "/checkout/test/fixtures/controls.ts",
  );
  for (const from of [
    "/checkout/test/fixtures/controls.ts",
    "/checkout/src-copy/ui/controls.ts",
    "/checkout/src/../test/fixtures/controls.ts",
  ]) {
    assert.equal(resolve("../../src/connection/connection", from), undefined);
  }
  assert.equal(
    resolve("/checkout/src/connection/connection", importer),
    undefined,
  );
  assert.equal(
    resolve("../../connection/connection.ts?original", importer),
    undefined,
  );
  assert.equal(resolve("react", importer), undefined);
  assert.equal(resolve("../NavigationPicker.tsx"), undefined);
});
