import type { Request, Response } from 'express';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import {
  InvalidGrantError,
  InvalidTargetError,
  InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { config, MCP_SCOPE } from './config.js';
import { exchangeGoogleCode, googleAuthorizeUrl } from './google.js';
import { authCodes, clients, now, pending, randomToken, tokens, users } from './store.js';

const clientsStore: OAuthRegisteredClientsStore = {
  getClient: (id) => clients.get(id),
  registerClient: (client) => {
    const full = client as OAuthClientInformationFull; // the SDK fills client_id / issued_at before calling us
    clients.save(full);
    return full;
  },
};

function sameResource(a: URL, b: URL) {
  const norm = (u: URL) => u.href.replace(/#.*$/, '').replace(/\/$/, '');
  return norm(a) === norm(b);
}

/**
 * OAuth 2.1 authorization server for MCP clients. Authorization is delegated to Google:
 * the MCP client's /authorize request is bounced to Google consent for the Tasks scope,
 * and the Google account that consents becomes the identity behind the MCP tokens we issue.
 */
export class GoogleTasksOAuthProvider implements OAuthServerProvider {
  get clientsStore() {
    return clientsStore;
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    if (params.resource && !sameResource(params.resource, config.mcpUrl) && !sameResource(params.resource, config.publicUrl)) {
      throw new InvalidTargetError(`Unknown resource ${params.resource.href}`);
    }
    const state = randomToken();
    const googleVerifier = randomToken(48);
    pending.put({
      state,
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      clientState: params.state,
      scopes: [MCP_SCOPE],
      googleVerifier,
    });
    res.redirect(302, googleAuthorizeUrl(state, googleVerifier));
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const c = authCodes.get(code);
    if (!c || c.clientId !== client.client_id) throw new InvalidGrantError('Invalid authorization code');
    return c.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _codeVerifier?: string,
    redirectUri?: string,
  ): Promise<OAuthTokens> {
    const c = authCodes.get(code);
    authCodes.delete(code); // single use
    if (!c || c.clientId !== client.client_id) throw new InvalidGrantError('Invalid authorization code');
    if (c.expiresAt < now()) throw new InvalidGrantError('Authorization code expired');
    if (redirectUri && redirectUri !== c.redirectUri) throw new InvalidGrantError('redirect_uri mismatch');
    return this.issue(client.client_id, c.userId, c.scopes);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string): Promise<OAuthTokens> {
    const t = tokens.get(refreshToken);
    if (!t || t.kind !== 'refresh' || t.clientId !== client.client_id || t.expiresAt < now()) {
      throw new InvalidGrantError('Invalid refresh token');
    }
    if (!users.getCreds(t.userId)) {
      tokens.delete(refreshToken);
      throw new InvalidGrantError('Google account is no longer linked');
    }
    tokens.delete(refreshToken); // rotate
    return this.issue(client.client_id, t.userId, t.scopes);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const t = tokens.get(token);
    if (!t || t.kind !== 'access' || t.expiresAt < now()) throw new InvalidTokenError('Invalid or expired access token');
    return {
      token,
      clientId: t.clientId,
      scopes: t.scopes,
      expiresAt: t.expiresAt,
      resource: config.mcpUrl,
      extra: { userId: t.userId },
    };
  }

  async revokeToken(_client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    tokens.delete(request.token);
  }

  private issue(clientId: string, userId: string, scopes: string[]): OAuthTokens {
    const access = tokens.create({ kind: 'access', clientId, userId, scopes, expiresAt: now() + config.accessTokenTtlSec });
    const refresh = tokens.create({ kind: 'refresh', clientId, userId, scopes, expiresAt: now() + config.refreshTokenTtlSec });
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: config.accessTokenTtlSec,
      refresh_token: refresh,
      scope: scopes.join(' '),
    };
  }
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function redirectWithError(res: Response, redirectUri: string, error: string, description: string, state?: string) {
  const url = new URL(redirectUri);
  url.searchParams.set('error', error);
  url.searchParams.set('error_description', description);
  if (state) url.searchParams.set('state', state);
  res.redirect(302, url.href);
}

/** Handles Google's redirect back to us, links the Google account and completes the MCP client's authorization. */
export async function googleCallback(req: Request, res: Response) {
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  const p = state ? pending.take(state) : undefined;
  if (!p) {
    res.status(400).type('html').send('<h1>Authorization expired</h1><p>Start the connection again from your MCP client.</p>');
    return;
  }

  if (typeof req.query.error === 'string') {
    return redirectWithError(res, p.redirectUri, 'access_denied', `Google: ${req.query.error}`, p.clientState);
  }
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  if (!code) return redirectWithError(res, p.redirectUri, 'invalid_request', 'Missing code from Google', p.clientState);

  try {
    const id = await exchangeGoogleCode(code, p.googleVerifier);
    if (!id.grantedScopes.includes('https://www.googleapis.com/auth/tasks')) {
      return redirectWithError(res, p.redirectUri, 'access_denied', 'Google Tasks access was not granted', p.clientState);
    }
    if (config.allowedEmails.length) {
      const email = id.email?.toLowerCase();
      if (!email || !id.emailVerified || !config.allowedEmails.includes(email)) {
        return redirectWithError(res, p.redirectUri, 'access_denied', 'This Google account is not allowed on this server', p.clientState);
      }
    }
    users.upsert(id.sub, id.email, { refreshToken: id.refreshToken, accessToken: id.accessToken, expiresAt: id.expiresAt });
    if (!users.getCreds(id.sub)?.refreshToken) {
      return redirectWithError(res, p.redirectUri, 'server_error', 'Google did not issue a refresh token; remove the app at myaccount.google.com/permissions and retry', p.clientState);
    }

    const mcpCode = authCodes.create({
      clientId: p.clientId,
      userId: id.sub,
      redirectUri: p.redirectUri,
      codeChallenge: p.codeChallenge,
      scopes: p.scopes,
    });
    const url = new URL(p.redirectUri);
    url.searchParams.set('code', mcpCode);
    if (p.clientState) url.searchParams.set('state', p.clientState);
    res.redirect(302, url.href);
  } catch (e: any) {
    console.error('Google callback failed:', e);
    res.status(502).type('html').send(`<h1>Google sign-in failed</h1><p>${escapeHtml(String(e?.message ?? e))}</p>`);
  }
}
