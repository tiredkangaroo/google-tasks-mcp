import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { config } from './config.js';

const db = new DatabaseSync(join(config.dataDir, 'google-tasks-mcp.sqlite'));
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS clients (
  client_id TEXT PRIMARY KEY,
  info TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pending_auth (
  state TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  client_state TEXT,
  scopes TEXT NOT NULL,
  google_verifier TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scopes TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT,
  google_refresh_token TEXT,
  google_access_token TEXT,
  google_expires_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  scopes TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tokens_user ON tokens(user_id);
`);

// ---------- encryption of upstream Google tokens at rest ----------

function loadKey(): Buffer {
  if (config.encryptionKey) {
    const raw = config.encryptionKey.trim();
    const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
    if (key.length !== 32) throw new Error('TOKEN_ENCRYPTION_KEY must decode to 32 bytes');
    return key;
  }
  const keyFile = join(config.dataDir, 'encryption.key');
  if (!existsSync(keyFile)) {
    writeFileSync(keyFile, randomBytes(32).toString('base64'), { mode: 0o600 });
    console.warn(`TOKEN_ENCRYPTION_KEY not set; generated one at ${keyFile}`);
  }
  return Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'base64');
}
const key = loadKey();

function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
}
function decrypt(blob: string): string {
  const buf = Buffer.from(blob, 'base64');
  const d = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
}

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
export const now = () => Math.floor(Date.now() / 1000);

// ---------- clients ----------

export const clients = {
  get(clientId: string): OAuthClientInformationFull | undefined {
    const row = db.prepare('SELECT info FROM clients WHERE client_id = ?').get(clientId) as { info: string } | undefined;
    return row ? JSON.parse(row.info) : undefined;
  },
  save(info: OAuthClientInformationFull) {
    db.prepare('INSERT OR REPLACE INTO clients (client_id, info) VALUES (?, ?)').run(info.client_id, JSON.stringify(info));
  },
};

// ---------- pending authorizations (between our /authorize and Google's callback) ----------

export interface PendingAuth {
  state: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  clientState?: string;
  scopes: string[];
  googleVerifier: string;
}

export const pending = {
  put(p: PendingAuth, ttlSec = 600) {
    db.prepare(
      `INSERT INTO pending_auth (state, client_id, redirect_uri, code_challenge, client_state, scopes, google_verifier, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(p.state, p.clientId, p.redirectUri, p.codeChallenge, p.clientState ?? null, JSON.stringify(p.scopes), p.googleVerifier, now() + ttlSec);
  },
  take(state: string): PendingAuth | undefined {
    const row = db.prepare('SELECT * FROM pending_auth WHERE state = ?').get(state) as any;
    if (!row) return undefined;
    db.prepare('DELETE FROM pending_auth WHERE state = ?').run(state);
    if (row.expires_at < now()) return undefined;
    return {
      state: row.state,
      clientId: row.client_id,
      redirectUri: row.redirect_uri,
      codeChallenge: row.code_challenge,
      clientState: row.client_state ?? undefined,
      scopes: JSON.parse(row.scopes),
      googleVerifier: row.google_verifier,
    };
  },
};

// ---------- authorization codes we issue to MCP clients ----------

export interface AuthCode {
  clientId: string;
  userId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  expiresAt: number;
}

export const authCodes = {
  create(c: Omit<AuthCode, 'expiresAt'>, ttlSec = 300): string {
    const code = randomToken();
    db.prepare(
      `INSERT INTO auth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scopes, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(sha256(code), c.clientId, c.userId, c.redirectUri, c.codeChallenge, JSON.stringify(c.scopes), now() + ttlSec);
    return code;
  },
  get(code: string): AuthCode | undefined {
    const row = db.prepare('SELECT * FROM auth_codes WHERE code_hash = ?').get(sha256(code)) as any;
    if (!row) return undefined;
    return {
      clientId: row.client_id,
      userId: row.user_id,
      redirectUri: row.redirect_uri,
      codeChallenge: row.code_challenge,
      scopes: JSON.parse(row.scopes),
      expiresAt: row.expires_at,
    };
  },
  delete(code: string) {
    db.prepare('DELETE FROM auth_codes WHERE code_hash = ?').run(sha256(code));
  },
};

// ---------- users (linked Google accounts) ----------

export interface GoogleCreds {
  refreshToken?: string;
  accessToken?: string;
  expiresAt?: number;
}

export const users = {
  upsert(id: string, email: string | undefined, creds: GoogleCreds) {
    const existing = db.prepare('SELECT google_refresh_token FROM users WHERE id = ?').get(id) as any;
    // Google only returns a refresh token on first consent (or with prompt=consent); keep the old one otherwise.
    const refresh = creds.refreshToken ? encrypt(creds.refreshToken) : existing?.google_refresh_token ?? null;
    db.prepare(
      `INSERT INTO users (id, email, google_refresh_token, google_access_token, google_expires_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET email = excluded.email, google_refresh_token = excluded.google_refresh_token,
         google_access_token = excluded.google_access_token, google_expires_at = excluded.google_expires_at,
         updated_at = excluded.updated_at`,
    ).run(id, email ?? null, refresh, creds.accessToken ? encrypt(creds.accessToken) : null, creds.expiresAt ?? null, now());
  },
  getCreds(id: string): (GoogleCreds & { email?: string }) | undefined {
    const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as any;
    if (!row) return undefined;
    return {
      email: row.email ?? undefined,
      refreshToken: row.google_refresh_token ? decrypt(row.google_refresh_token) : undefined,
      accessToken: row.google_access_token ? decrypt(row.google_access_token) : undefined,
      expiresAt: row.google_expires_at ?? undefined,
    };
  },
  setAccessToken(id: string, accessToken: string, expiresAt: number, refreshToken?: string) {
    if (refreshToken) {
      db.prepare('UPDATE users SET google_refresh_token = ? WHERE id = ?').run(encrypt(refreshToken), id);
    }
    db.prepare('UPDATE users SET google_access_token = ?, google_expires_at = ?, updated_at = ? WHERE id = ?').run(
      encrypt(accessToken),
      expiresAt,
      now(),
      id,
    );
  },
  /** Drop the Google link and every MCP token for the user so clients are forced to re-authorize. */
  unlink(id: string) {
    db.prepare('DELETE FROM tokens WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM users WHERE id = ?').run(id);
  },
};

// ---------- MCP access / refresh tokens we issue ----------

export interface TokenRecord {
  kind: 'access' | 'refresh';
  clientId: string;
  userId: string;
  scopes: string[];
  expiresAt: number;
}

export const tokens = {
  create(t: TokenRecord): string {
    const token = randomToken();
    db.prepare('INSERT INTO tokens (token_hash, kind, client_id, user_id, scopes, expires_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      sha256(token),
      t.kind,
      t.clientId,
      t.userId,
      JSON.stringify(t.scopes),
      t.expiresAt,
    );
    return token;
  },
  get(token: string): TokenRecord | undefined {
    const row = db.prepare('SELECT * FROM tokens WHERE token_hash = ?').get(sha256(token)) as any;
    if (!row) return undefined;
    return { kind: row.kind, clientId: row.client_id, userId: row.user_id, scopes: JSON.parse(row.scopes), expiresAt: row.expires_at };
  },
  delete(token: string) {
    db.prepare('DELETE FROM tokens WHERE token_hash = ?').run(sha256(token));
  },
};

/** Periodically remove expired rows. */
export function sweep() {
  const t = now();
  db.prepare('DELETE FROM pending_auth WHERE expires_at < ?').run(t);
  db.prepare('DELETE FROM auth_codes WHERE expires_at < ?').run(t);
  db.prepare('DELETE FROM tokens WHERE expires_at < ?').run(t);
}
