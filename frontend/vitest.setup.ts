// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { Storage } from 'happy-dom';

/**
 * Node 25+ ships its own Web Storage: without `--localstorage-file`, its global `localStorage` getter returns
 * `undefined`, and it shadows the happy-dom storage the tests expect (every module reading a preference at import
 * time then throws). When the global is missing, each storage is replaced by a fresh happy-dom `Storage`.
 * On Node 22 (CI today) the global is happy-dom's and nothing changes.
 */
for (const key of ['localStorage', 'sessionStorage'] as const) {
  if (globalThis[key] === undefined) {
    Object.defineProperty(globalThis, key, { value: new Storage(), configurable: true, writable: true });
  }
}

/**
 * Setup for the frontend unit tests.
 *
 * Spark (`@sparkjsdev/spark`) initialises a WebAssembly module via
 * `WebAssembly.instantiateStreaming(fetch(...))`. Under Node/happy-dom, happy-dom's `Response` object
 * is not accepted by Node's streaming implementation → an uncaught rejection that would fail the suite
 * (even though our pure SPZ tests pass). We switch to the non-streaming path (`instantiate` on an
 * `ArrayBuffer`), which is universally compatible. No test is weakened: this is a workaround for an
 * environment incompatibility, not an assertion change.
 */
const streaming = WebAssembly.instantiateStreaming;
if (typeof streaming === 'function') {
  WebAssembly.instantiateStreaming = async (
    source: Response | PromiseLike<Response>,
    imports?: WebAssembly.Imports,
  ) => {
    const response = await source;
    const bytes = await response.arrayBuffer();
    return WebAssembly.instantiate(bytes, imports);
  };
}
