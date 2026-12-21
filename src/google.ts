import { createHash } from 'node:crypto';
import { config, GOOGLE_SCOPES } from './config.js';
import { now, users } from './store.js';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const TASKS_API = 'https://tasks.googleapis.com/tasks/v1';

export class GoogleAuthLostError extends Error {
  constructor() {
    super('The Google account link has expired or was revoked. Reconnect this MCP server to authorize again.');
  }
}

export function googleAuthorizeUrl(state: string, verifier: string): string {
  const url = new URL(GOOGLE_AUTH_URL);
  url.search = new URLSearchParams({
    client_id: config.googleClientId,
    redirect_uri: config.googleCallbackUrl.href,
    response_type: 'code',
    scope: GOOGLE_SCOPES.join(' '),
    access_type: 'offline',
    include_granted_scopes: 'true',
    prompt: 'consent',
    state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  }).toString();
  return url.href;
}

interface GoogleTokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  id_token?: string;
  scope?: string;
}

async function tokenRequest(body: Record<string, string>): Promise<GoogleTokenResponse> {
  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: config.googleClientId, client_secret: config.googleClientSecret, ...body }),
  });
  const json = (await res.json()) as any;
  if (!res.ok) {
    const err = new Error(`Google token endpoint: ${json.error ?? res.status} ${json.error_description ?? ''}`.trim());
    (err as any).code = json.error;
    throw err;
  }
  return json;
}

export interface GoogleIdentity {
  sub: string;
  email?: string;
  emailVerified?: boolean;
  refreshToken?: string;
  accessToken: string;
  expiresAt: number;
  grantedScopes: string[];
}

/** Exchange the code Google sent to our callback for tokens + identity. */
export async function exchangeGoogleCode(code: string, verifier: string): Promise<GoogleIdentity> {
  const t = await tokenRequest({
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: config.googleCallbackUrl.href,
  });
  if (!t.id_token) throw new Error('Google did not return an id_token');
  // The id_token came straight from Google's token endpoint over TLS, so per OIDC Core 3.1.3.7
  // its signature need not be re-verified; we still check audience and issuer.
  const claims = JSON.parse(Buffer.from(t.id_token.split('.')[1], 'base64url').toString('utf8'));
  if (claims.aud !== config.googleClientId) throw new Error('id_token audience mismatch');
  if (claims.iss !== 'https://accounts.google.com' && claims.iss !== 'accounts.google.com') {
    throw new Error('id_token issuer mismatch');
  }
  return {
    sub: claims.sub,
    email: claims.email,
    emailVerified: claims.email_verified,
    refreshToken: t.refresh_token,
    accessToken: t.access_token,
    expiresAt: now() + t.expires_in,
    grantedScopes: (t.scope ?? '').split(' ').filter(Boolean),
  };
}

const refreshing = new Map<string, Promise<string>>();

/** Returns a valid Google access token for the user, refreshing it when needed. */
export async function googleAccessToken(userId: string, forceRefresh = false): Promise<string> {
  const creds = users.getCreds(userId);
  if (!creds) throw new GoogleAuthLostError();
  if (!forceRefresh && creds.accessToken && creds.expiresAt && creds.expiresAt - 60 > now()) {
    return creds.accessToken;
  }
  if (!creds.refreshToken) throw new GoogleAuthLostError();

  let p = refreshing.get(userId);
  if (!p) {
    p = (async () => {
      try {
        const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: creds.refreshToken! });
        users.setAccessToken(userId, t.access_token, now() + t.expires_in, t.refresh_token);
        return t.access_token;
      } catch (e: any) {
        if (e.code === 'invalid_grant') {
          users.unlink(userId);
          throw new GoogleAuthLostError();
        }
        throw e;
      } finally {
        refreshing.delete(userId);
      }
    })();
    refreshing.set(userId, p);
  }
  return p;
}

export async function revokeGoogle(userId: string) {
  const creds = users.getCreds(userId);
  const token = creds?.refreshToken ?? creds?.accessToken;
  if (token) {
    await fetch(GOOGLE_REVOKE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }),
    }).catch(() => undefined);
  }
  users.unlink(userId);
}

export class GoogleApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Thin Google Tasks REST client bound to one linked user. */
export class TasksClient {
  constructor(private userId: string) {}

  async request<T = any>(
    method: string,
    path: string,
    opts: { query?: Record<string, string | number | boolean | undefined>; body?: unknown } = {},
  ): Promise<T> {
    const url = new URL(TASKS_API + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    }
    const send = async (token: string) =>
      fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });

    let res = await send(await googleAccessToken(this.userId));
    if (res.status === 401) res = await send(await googleAccessToken(this.userId, true));
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    const json = text ? JSON.parse(text) : undefined;
    if (!res.ok) {
      throw new GoogleApiError(res.status, `Google Tasks API ${res.status}: ${json?.error?.message ?? text}`);
    }
    return json as T;
  }
}
