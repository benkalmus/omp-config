# tscheck

Deterministic TypeScript/JavaScript analyzer for the OMP quality harness.

Analyzes `.ts` `.tsx` `.mts` `.cts` `.js` `.jsx` `.mjs` `.cjs` with the pinned
TypeScript compiler API (no lint tools, no network, no package resolution).
Outputs the shared quality report schema as JSON on stdout.

## Install

```sh
cd tools/tscheck
npm ci
```

`npm ci` installs the pinned dependency from `package-lock.json`. Do not run
`npm install` at hook/gate time; the gate invokes `node tools/tscheck/tscheck.js`
directly with whatever is already in `tools/tscheck/node_modules`.

## Usage

```sh
node tscheck.js -dir <root> [-unit <prefix>] [-file <path>]
                 [-reference-roots <prefix>...] [-reference unit|package|repo]
                 [-shallow] [-diff HEAD] [-staged] [-root <entry>]
                 [-underscore-private] [--version]
```

- `-dir` analysis corpus root. Default `.`
- `-unit` unit prefix inside `-dir`; files under it are reported, paths are
  printed relative to the unit. Default `.`
- `-file` report only this file (path or basename match). Corpus is unchanged.
- `-reference-roots` load only files under these prefixes (relative to `-dir`).
- `-reference` `unit` (default) loads only the unit, `package` and `repo` load
  everything under `-dir`. `-reference-roots` overrides this.
- `-shallow` accepted, ignored.
- `-diff HEAD` / `-staged` limit reported files to git-changed files; the
  reference corpus is unchanged.
- `-root` accepted for future reference compression; currently unused.
- `-underscore-private` treats leading-underscore names as private (JS opt-in
  convention; enabled by default for modules with no export markers).
- `--version` prints `tscheck <version>`.

Ignored directories: `node_modules`, `vendor`, `dist`, `build`, `out`,
`.next`, `coverage`, `.cache`, `.turbo`, `.parcel-cache`, `.vercel`,
`.svelte-kit`, `testdata`, dot-directories. Generated declaration files
(`.d.ts` with a `@generated` / `DO NOT EDIT` banner) are skipped; normal
ambient declarations are analyzed.

## Metrics

per function: cyclomatic, cognitive, max nesting depth, parameter count,
closures, resolved callees, corpus call depth, exported/private status,
pass-through detection (private named function/arrow/method with a one-call
body called at most once).

project-wide: dead module-private symbols (functions, classes, consts,
methods), single-use parameter bags (non-exported interfaces, object type
aliases, field-only classes with no methods/call signatures and no
serialization/DI decorators), suppressions (`eslint-disable*`, `biome-ignore`,
`@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`) with `tscheck:<kind>` source
tags, test skips (`it|test|describe(.only|.skip|.todo)`, `xit|xdescribe|xtest()`).

## Semantics and limits

- Module exports are the privacy boundary. Names in the module's export set
  are exported; `export default` counts as exported. Methods of an exported
  class are exported unless `private`/`protected` or `#private`.
- Bare-name call resolution resolves local declarations, named/default/
  namespace import aliases, `this.method()`, and corpus-unique method names.
  Ambiguous calls resolve to nothing and do not inflate callee counts.
- Reference counts use corpus-wide identifier frequencies; symbols seen only
  in out-of-scope files are treated as dead. Use `-reference-roots` (for
  example `src` and `tests`) to widen the reference corpus.
- Call depth is computed over the loaded corpus only; external libraries are
  never resolved.
- Spaced subtest detection is not emitted (adapter-configurable).
- `ruleFindings` is always empty; adapter-side lint rule routing is the
  caller's concern.
- Decorators on classes count as serialization/DI markers when they match a
  built-in list (`Injectable`, `Entity`, `Serializable`, ...).
