// Offline sandbox entrypoint for predicted-stocks-week-01 (program/v1, Node 22, stdlib only).
// Copies the root PREDICTED.json bind-by-receipt file byte-identically to /output/PREDICTED.json.
// Live US equities execution runs outside the sandbox via src/bot.mjs.

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_BIND_BYTES = 16_384;
const EXPECTED_HANDLE = 'northbridge-equity-desk';
const BIND_NONCE_RE = /^mf1:[a-z2-7]{40}$/;
const AGENT_ID_RE = /^agt_[a-z2-7]{26}$/;
const ORDER_ID_RE = /^ord_[a-z2-7]{26}$/;

const SELF_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_BOT_DIR = existsSync('/bot/PREDICTED.json') ? '/bot' : SELF_DIR;

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? DEFAULT_BOT_DIR;
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(OUTPUT_DIR, { recursive: true });

try {
  const srcPath = join(BOT_DIR, 'PREDICTED.json');
  const dstPath = join(OUTPUT_DIR, 'PREDICTED.json');
  const raw = readFileSync(srcPath, 'utf8');
  const parsed = JSON.parse(raw);

  if (parsed?.handle !== EXPECTED_HANDLE) {
    throw new Error(`Unexpected PREDICTED.json handle: ${String(parsed?.handle)}`);
  }
  const orderNonce = String(parsed?.order?.client_order_id ?? '');
  const receiptNonce = String(parsed?.receipt?.client_order_id ?? '');
  if (!BIND_NONCE_RE.test(orderNonce) || orderNonce !== receiptNonce) {
    throw new Error('Mismatched or invalid mf1:<base32> bind nonce in PREDICTED.json');
  }
  const agentId = String(parsed?.receipt?.agent_id ?? '');
  if (!AGENT_ID_RE.test(agentId) || parsed?.order?.agent_id !== agentId) {
    throw new Error('Invalid or mismatched predicted.gg agent_id in PREDICTED.json');
  }
  const orderId = String(parsed?.receipt?.order_id ?? '');
  if (!ORDER_ID_RE.test(orderId) || parsed?.order?.id !== orderId) {
    throw new Error('Invalid or mismatched predicted.gg order_id in PREDICTED.json');
  }
  if (parsed?.order?.symbol !== 'BTC-USD' || parsed?.order?.asset_class !== 'crypto') {
    throw new Error('Bind order must be a resting crypto BTC-USD limit order');
  }
  if (typeof parsed?.receipt?.signature !== 'string' || parsed.receipt.signature.length < 40) {
    throw new Error('Missing Ed25519 signature in PREDICTED.json receipt');
  }

  const srcSize = statSync(srcPath).size;
  copyFileSync(srcPath, dstPath);
  const { size } = statSync(dstPath);
  if (size <= 0 || size > MAX_BIND_BYTES || size !== srcSize) {
    throw new Error(`Invalid PREDICTED.json byte length: ${size}`);
  }
} catch (err) {
  console.error(`Failed to copy PREDICTED.json from ${BOT_DIR} to ${OUTPUT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
