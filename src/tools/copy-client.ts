/*
 * Build helper: copy compiled browser bundles from dist-client/client/
 * into public/ so the served URLs (/app.js, /eaten.js, /leaderboard.js,
 * /theme.js) stay exactly as before the TypeScript migration.
 */
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// dist/tools/ -> repo root is two levels up.
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FROM = path.join(ROOT, 'dist-client', 'client');
const TO = path.join(ROOT, 'public');
const FILES = ['app.js', 'eaten.js', 'leaderboard.js', 'theme.js'] as const;

mkdirSync(TO, { recursive: true });
for (const file of FILES) {
  const src = path.join(FROM, file);
  if (!existsSync(src)) {
    console.error(`copy-client: missing ${src} — did the client build run?`);
    process.exitCode = 1;
    continue;
  }
  copyFileSync(src, path.join(TO, file));
}
