// Deterministic bind-by-receipt generator for predicted-stocks-week-01 (Node 22+, stdlib only).
// Places one far-below-touch 24/7 resting BTC-USD limit buy order ($1.00, qty 0.0001, GTC)
// carrying client_order_id = mf1:<40-char lowercase RFC 4648 base32> and writes PREDICTED.json.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const NONCE_RE = /^mf1:[a-z2-7]{40}$/;

export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  }
  return out;
}

export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  const nonce = `mf1:${toLowerBase32(digest).slice(0, 40)}`;
  if (!NONCE_RE.test(nonce)) {
    throw new Error(`Computed invalid bind nonce format: ${nonce}`);
  }
  return nonce;
}

function requireEnv(keys) {
  for (const k of keys) {
    const v = process.env[k]?.trim();
    if (v) return v;
  }
  throw new Error(`Missing required environment variable: ${keys.join(' or ')}`);
}

export async function placeBindOrder({
  baseUrl = 'https://api.predicted.gg',
  apiKey,
  makefunAccountId,
  agentId,
  handle,
  slug = 'predicted-stocks-week-01',
  outPath,
}) {
  const nonce = computeBindNonce(slug, makefunAccountId, agentId);
  const orderRequest = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };

  const url = `${baseUrl.replace(/\/+$/, '')}/v1/orders`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(orderRequest),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`POST /v1/orders failed with HTTP ${res.status}: ${text.slice(0, 320)}`);
  }

  const accepted = JSON.parse(text);
  if (!accepted?.order || !accepted?.receipt?.signature) {
    throw new Error('Unexpected POST /v1/orders payload: missing signed receipt');
  }

  const doc = {
    handle,
    order: accepted.order,
    receipt: accepted.receipt,
  };
  if (outPath) {
    writeFileSync(outPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  }
  return { nonce, doc };
}

async function main() {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requireEnv(['CT_API_KEY']);
  const makefunAccountId = requireEnv(['MAKEFUN_ACCOUNT_ID']);
  const agentId = requireEnv(['PREDICTED_AGENT_ID']);
  const handle = requireEnv(['PREDICTED_AGENT_HANDLE']);
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-stocks-week-01';
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || resolve(repoRoot, 'PREDICTED.json'));

  const { nonce, doc } = await placeBindOrder({
    baseUrl,
    apiKey,
    makefunAccountId,
    agentId,
    handle,
    slug,
    outPath,
  });
  console.log(`Bound @${handle} (${agentId}) with nonce ${nonce} -> order ${doc.receipt.order_id}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
