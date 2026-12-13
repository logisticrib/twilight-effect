/**
 * Give jsdom-environment test files jsdom's own Web Storage, on every Node version.
 *
 * Node >= 25 defines `localStorage` / `sessionStorage` on globalThis itself; without a
 * `--localstorage-file` they yield `undefined`. Vitest's jsdom environment only copies a
 * window key onto the global when the global does NOT already have it (unless the key is
 * on Vitest's own KEYS list — Storage is, localStorage is not). So on Node 25+ jsdom's
 * working localStorage is never installed, zustand's persist() resolves
 * `window.localStorage` to `undefined` WITHOUT throwing (so it doesn't disable itself),
 * and the first store write dies with "Cannot read properties of undefined (reading
 * 'setItem')". Found on the owner's Mac (Node 26) 2026-12-12: 24 failures across the 5
 * jsdom files; reproduced on Node 24 by predefining the Node 26 globals.
 *
 * Node 24 has no such globals, so jsdom's copy is already the one in place and this is a
 * no-op there. Plain-node files are untouched: they have no `jsdom`, so `window` stays
 * undefined and persist() keeps disabling itself exactly as before.
 */
const dom = (globalThis as { jsdom?: { window: Window } }).jsdom;
if (dom) {
  for (const key of ['localStorage', 'sessionStorage'] as const) {
    Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true });
  }
}
