# google-tasks-mcp

A remote [Model Context Protocol](https://modelcontextprotocol.io) server for **Google Tasks**, with OAuth built in.

The server is its own OAuth 2.1 authorization server for MCP clients (metadata discovery, dynamic client
registration, PKCE, refresh tokens). When a client connects, the user is sent to Google to consent to the
Tasks scope; the Google account that consents becomes the identity behind the MCP access token. Every tool
call then runs against that user's Google Tasks via the [Tasks API](https://developers.google.com/workspace/tasks/reference/rest).

```
MCP client ──/authorize──▶ this server ──redirect──▶ Google consent (tasks scope)
           ◀──code──────── this server ◀──callback── Google
           ──/token───────▶ MCP access + refresh token (linked to the Google account)
           ──/mcp (Bearer)▶ tools ──▶ Google Tasks API (server refreshes Google tokens)
```

## Tools

| Tool | What it does |
| --- | --- |
| `whoami` | Shows the linked Google account |
| `list_task_lists` / `create_task_list` / `rename_task_list` / `delete_task_list` | Manage lists |
| `list_tasks` | List tasks (filters: completed, hidden, due range, updated since) |
| `get_task` / `create_task` / `update_task` / `delete_task` | Manage tasks (subtasks via `parent`) |
| `complete_task` / `uncomplete_task` | Toggle completion |
| `move_task` | Reorder, nest, un-nest, or move to another list |
| `clear_completed` | Hide completed tasks in a list |
| `disconnect_google_account` | Revoke Google access and invalidate this server's tokens |

`taskListId` defaults to `@default` everywhere.

Tasks carry two dates, matching the Tasks API: `due` is the *scheduled* day (when you plan to do it / where it shows
on the calendar) and `deadline` is the date it must be done by. Both are date-only (`YYYY-MM-DD`); pass `""` to
`update_task` to clear either.

## Setup

1. **Google Cloud**
   - Enable the **Google Tasks API** for a project.
   - Configure the OAuth consent screen and add the scope `https://www.googleapis.com/auth/tasks`
     (while the app is in *Testing*, add your account as a test user).
   - Create an **OAuth client ID** of type *Web application* with authorized redirect URI
     `https://<your-host>/oauth/google/callback`.
2. **Configure** — copy `.env.example` to `.env` and fill in `PUBLIC_URL`, `GOOGLE_CLIENT_ID`,
   `GOOGLE_CLIENT_SECRET`, and ideally `TOKEN_ENCRYPTION_KEY` (`openssl rand -base64 32`).
   Set `ALLOWED_GOOGLE_EMAILS` to restrict who can connect.
3. **Run**

   ```bash
   docker run -d --name google-tasks-mcp -p 3000:3000 --env-file .env \
     -v google-tasks-mcp:/data ghcr.io/tiredkangaroo/google-tasks-mcp:latest
   ```

   or locally with Node ≥ 22.13: `npm ci && npm run build && npm start`.

   Put it behind HTTPS (Caddy, nginx, Cloudflare Tunnel…). OAuth requires `https` except on `localhost`.
   Serve it at the root of a host (e.g. `https://tasks-mcp.example.com`), not under a sub-path.

4. **Connect** — add `https://<your-host>/mcp` as a remote MCP server in your client
   (e.g. Claude → Settings → Connectors → Add custom connector). The client discovers the OAuth
   endpoints automatically and opens the Google consent screen.

## Environment

| Variable | Default | Notes |
| --- | --- | --- |
| `PUBLIC_URL` | `http://localhost:$PORT` | External base URL (used as OAuth issuer) |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | — | Required |
| `TOKEN_ENCRYPTION_KEY` | generated in `DATA_DIR` | AES-256-GCM key for Google tokens at rest |
| `ALLOWED_GOOGLE_EMAILS` | (anyone) | Comma-separated allowlist |
| `DATA_DIR` | `./data` (`/data` in Docker) | SQLite database location |
| `ACCESS_TOKEN_TTL` / `REFRESH_TOKEN_TTL` | `3600` / `2592000` | Seconds |
| `TRUST_PROXY` | `1` | Express `trust proxy` value |

## Security notes

- MCP access/refresh tokens and authorization codes are stored only as SHA-256 hashes.
- Google refresh/access tokens are encrypted at rest; refresh tokens rotate on use.
- If Google reports the grant revoked (`invalid_grant`), the link and all MCP tokens for that user are dropped,
  so the client is prompted to re-authorize.

## Docker image

`.github/workflows/docker.yml` builds a **linux/arm64** image on every push and publishes it to
`ghcr.io/<owner>/google-tasks-mcp` (tags: `latest`, branch, `sha-…`, and semver for `v*` tags).
Pull requests build without pushing.
