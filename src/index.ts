import express from 'express';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { config, MCP_SCOPE } from './config.js';
import { GoogleTasksOAuthProvider, googleCallback } from './oauth.js';
import { sweep } from './store.js';
import { buildServer } from './tools.js';

const provider = new GoogleTasksOAuthProvider();
const app = express();

const tp = config.trustProxy;
app.set('trust proxy', tp === 'true' ? true : tp === 'false' ? false : /^\d+$/.test(tp) ? Number(tp) : tp);

app.get('/healthz', (_req, res) => {
  res.json({ ok: true });
});

// OAuth 2.1 authorization server: metadata, dynamic client registration, /authorize, /token, /revoke,
// plus protected-resource metadata for the /mcp endpoint.
app.use(
  mcpAuthRouter({
    provider,
    issuerUrl: config.publicUrl,
    resourceServerUrl: config.mcpUrl,
    scopesSupported: [MCP_SCOPE],
    resourceName: 'Google Tasks MCP',
  }),
);

// Google redirects back here after the user consents.
app.get('/oauth/google/callback', googleCallback);

const auth = requireBearerAuth({
  verifier: provider,
  requiredScopes: [MCP_SCOPE],
  resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(config.mcpUrl),
  expectedResource: config.mcpUrl,
});

// Stateless Streamable HTTP: a fresh server + transport per request, bound to the token's Google user.
app.post('/mcp', auth, express.json({ limit: '1mb' }), async (req, res) => {
  const userId = req.auth?.extra?.userId as string | undefined;
  if (!userId) {
    res.status(401).json({ error: 'invalid_token' });
    return;
  }
  const server = buildServer(userId);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    transport.close();
    server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error('MCP request failed:', e);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  }
});

const methodNotAllowed: express.RequestHandler = (_req, res) => {
  res.status(405).set('Allow', 'POST').json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Method not allowed (stateless server)' },
    id: null,
  });
};
app.get('/mcp', auth, methodNotAllowed);
app.delete('/mcp', auth, methodNotAllowed);

setInterval(sweep, 10 * 60 * 1000).unref();

app.listen(config.port, config.host, () => {
  console.log(`google-tasks-mcp listening on ${config.host}:${config.port}`);
  console.log(`  MCP endpoint:     ${config.mcpUrl.href}`);
  console.log(`  Google redirect:  ${config.googleCallbackUrl.href}`);
});
