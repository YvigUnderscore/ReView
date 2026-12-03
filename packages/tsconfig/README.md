# @review/tsconfig

_Shared TypeScript settings of the ReView packages._

`base.json` is the 3.0 baseline: strict mode plus `exactOptionalPropertyTypes`,
`noUncheckedIndexedAccess`, `noImplicitOverride`, `noImplicitReturns`,
`noPropertyAccessFromIndexSignature`, `verbatimModuleSyntax` and `isolatedModules`, ESM only
(`NodeNext`), `composite` so `tsc -b` builds packages in dependency order.

A package extends it with a relative path (`../tsconfig/base.json`) and sets its own
`rootDir`, `outDir` and `include`. The two apps (`apps/server`, `apps/web`) still carry
their V2 settings: they move to this baseline when their code is converted (phase 2a).
