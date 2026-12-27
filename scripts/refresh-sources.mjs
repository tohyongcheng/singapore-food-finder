#!/usr/bin/env node
/*
 * Thin shim: the refresh pipeline lives in src/scripts/refresh-sources.ts.
 * The daily GitHub Actions workflow runs this file with no install/build
 * step; Node >= 23.6 strips erasable TypeScript types natively, so the
 * source module can be imported directly. Keep the .ts file erasable-only
 * (no enums/namespaces/parameter properties) — tsconfig enforces this via
 * erasableSyntaxOnly.
 */
import '../src/scripts/refresh-sources.ts';
