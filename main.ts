// Offline sandbox entrypoint for predicted-stocks-week-01 (program/v1, Node 22, stdlib only).
// Copies the root PREDICTED.json bind-by-receipt file byte-identically to /output/PREDICTED.json.
// Live US equities execution runs outside the sandbox via src/bot.mjs.

import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_BIND_BYTES = 16_384;
const SELF_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_BOT_DIR = existsSync('/bot/PREDICTED.json') ? '/bot' : SELF_DIR;

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? DEFAULT_BOT_DIR;
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(OUTPUT_DIR, { recursive: true });

try {
  const srcPath = join(BOT_DIR, 'PREDICTED.json');
  const dstPath = join(OUTPUT_DIR, 'PREDICTED.json');
  copyFileSync(srcPath, dstPath);
  const { size } = statSync(dstPath);
  if (size <= 0 || size > MAX_BIND_BYTES) {
    throw new Error(`Invalid PREDICTED.json byte length: ${size}`);
  }
} catch (err) {
  console.error(`Failed to copy PREDICTED.json from ${BOT_DIR} to ${OUTPUT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
