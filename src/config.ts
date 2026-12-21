import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

function required(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing required environment variable ${name}`);
    process.exit(1);
  }
  return v;
}

const publicUrl = new URL(process.env.PUBLIC_URL ?? `http://localhost:${process.env.PORT ?? '3000'}`);
publicUrl.search = '';
publicUrl.hash = '';
// Base path without trailing slash ("" when served at the root).
const basePath = publicUrl.pathname.replace(/\/+$/, '');
const at = (path: string) => new URL(`${publicUrl.origin}${basePath}${path}`);

const dataDir = resolve(process.env.DATA_DIR ?? './data');
mkdirSync(dataDir, { recursive: true });

export const config = {
  port: Number(process.env.PORT ?? 3000),
  host: process.env.HOST ?? '0.0.0.0',
  publicUrl,
  mcpUrl: at('/mcp'),
  googleCallbackUrl: at('/oauth/google/callback'),
  googleClientId: required('GOOGLE_CLIENT_ID'),
  googleClientSecret: required('GOOGLE_CLIENT_SECRET'),
  dataDir,
  /** Base64 or hex 32-byte key used to encrypt Google tokens at rest. Generated into DATA_DIR if unset. */
  encryptionKey: process.env.TOKEN_ENCRYPTION_KEY,
  /** Optional comma-separated allowlist of Google account emails permitted to connect. */
  allowedEmails: (process.env.ALLOWED_GOOGLE_EMAILS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  accessTokenTtlSec: Number(process.env.ACCESS_TOKEN_TTL ?? 3600),
  refreshTokenTtlSec: Number(process.env.REFRESH_TOKEN_TTL ?? 60 * 60 * 24 * 30),
  trustProxy: process.env.TRUST_PROXY ?? '1',
};

export const GOOGLE_SCOPES = ['openid', 'email', 'https://www.googleapis.com/auth/tasks'];
/** Scope our own authorization server advertises/grants to MCP clients. */
export const MCP_SCOPE = 'tasks';
