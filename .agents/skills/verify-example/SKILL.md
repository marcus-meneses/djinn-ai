---
name: verify-example
description: >-
  Verify the Sybil Express + Vite example application in example/, including tarball synchronization,
  TypeScript checks, production builds, and live LLM integration/browser tests. Use this skill when
  modifying example/ or verifying end-to-end integration with sybil/.
---

# Verify Sybil Example Application

Validate the consuming application in `example/` (`@sybil-example/backend` and `@sybil-example/frontend`).

## Steps

1. **Build, pack, and install the `sybil` tarball into `example/`**:
   ```bash
   npm --prefix example run sync:sybil
   ```
2. **Typecheck and build both workspaces (no LLM calls required)**:
   ```bash
   npm --prefix example run check
   npm --prefix example run build
   ```
3. **Run deterministic logger tests**:
   ```bash
   npx --prefix example/backend tsx --test example/backend/tests/application-logger.test.ts
   ```
4. **Run live LLM integration and browser tests (requires configured `example/backend/.env`)**:
   - **Important:** Never add mock providers or injectable `fetch` stubs to `example/`. Its integration and Playwright tests must use a real configured LLM endpoint (`LLM_BASE_URL`, `LLM_MODEL`, and optional `LLM_API_KEY` in `example/backend/.env`).
   - Backend live integration tests:
     ```bash
     npm --prefix example run test -w @sybil-example/backend
     ```
   - Frontend Playwright e2e tests:
     ```bash
     npm --prefix example run test -w @sybil-example/frontend
     ```
