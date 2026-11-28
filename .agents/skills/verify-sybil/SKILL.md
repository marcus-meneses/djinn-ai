---
name: verify-sybil
description: >-
  Run the full verification suite for the Sybil core library (typecheck, deterministic test suite,
  and npm tarball packaging check) and refresh sybil-0.1.0.tgz for the example application. Use this
  skill before completing any change to sybil/.
---

# Verify Sybil Core Package

Run the deterministic verification pipeline for the `sybil/` package and keep the packed tarball in sync for `example/`.

## Steps

1. **Typecheck `sybil/`**:
   ```bash
   npm --prefix sybil run check
   ```
2. **Build and run the deterministic test suite**:
   ```bash
   npm --prefix sybil test
   ```
   - All tests in `sybil/tests/*.test.mjs` run against the compiled `dist/` bundle using deterministic model stubs (zero paid or external LLM calls).
   - Rate-limit spacing tests intentionally take ~15 seconds; allow at least 60 seconds for the full suite to complete.
3. **Verify the publishable npm tarball**:
   ```bash
   npm --prefix sybil run pack:check
   ```
   - Confirms ESM/CommonJS imports, TypeScript declaration files, and package contents in an isolated temporary consumer project.
4. **Refresh the tarball for `example/` (if `sybil/` exports or runtime changed)**:
   ```bash
   npm --prefix example run sync:sybil
   npm --prefix example run check
   ```
   - Do not write `.log` files into `./`. Rely on Antigravity's task output or the conversation scratch directory if log capture is needed.
