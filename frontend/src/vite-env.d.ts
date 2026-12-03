// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

// Types provided by Vite to the client code: `import.meta.env` and `import.meta.glob`,
// the latter serving the lazy loading of translation catalogues (v2/i18n).
/// <reference types="vite/client" />

// Font package imported for its side effect only: its entry point is a stylesheet (`index.css`),
// which TypeScript cannot resolve as a module. Named here so `noUncheckedSideEffectImports`
// (on by default since TypeScript 6) still checks every other side-effect import.
declare module '@fontsource-variable/inter';
