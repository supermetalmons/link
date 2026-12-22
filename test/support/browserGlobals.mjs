/**
 * @param {import("node:test").TestContext} t
 * @param {string[]} keys
 */
export function preserveGlobals(t, keys) {
  for (const key of keys) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
}
