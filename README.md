# Muse Gateway

**Use Muse from your OpenAI-compatible apps, scripts, and MCP clients.** Run the gateway on your computer, connect a Muse account in the dashboard, and point your client at `http://127.0.0.1:18610/v1` with the `muse-chat` model.

[Quick start](#quick-start) · [Why use Muse Gateway?](#why-use-muse-gateway) · [LAN setup](#connect-from-another-device-lan) · [MCP setup](docs/guide.md#mcp-stdio-server) · [API reference](#api-reference)

![Muse Gateway overview with request activity, connection status and usage by account and model](docs/dashboard.png)

*Dashboard preview with sample data.*

> [!IMPORTANT]
> This is an unofficial integration for trusted clients. You need authorized access to Muse. Prompts and synced files go to Muse. Keep the dashboard on loopback and keep credentials, logs and generated files private.

## Why use Muse Gateway?

| If you want to… | Muse Gateway gives you… |
| --- | --- |
| Connect an app you already use | Chat Completions and Responses endpoints with streaming, function calling, and [JSON Schema validation](docs/guide.md#structured-output-and-tool-batches). |
| Keep track of work across requests | Named conversations, recent history from Muse, and [background jobs](docs/guide.md#background-chat-and-named-threads) you can poll or cancel. The same workflow is available through [MCP](docs/guide.md#mcp-stdio-server). |
| See which account handled a request | A dashboard with per-account quota, connection checks, latency, and request logs. Configure account failover and store session cookies encrypted on disk. |
| Use Muse images or web search in your app | An [image API](#api-reference) that returns URLs or Base64, plus [web search through a configured Muse Space](docs/guide.md#spaces-and-web-search). |
| Work with local project files | A [sandbox](docs/guide.md#sandbox-mode) that syncs a selected folder to Muse and can apply edits after checking for local conflicts. |
| Connect from a second device | [One setting for LAN access](#connect-from-another-device-lan). Use your existing API key for the remote API while the dashboard and admin stay on localhost. |

## Quick start

You need **Node.js 22 or newer**, npm and a signed-in Muse account. Run the commands from the repository root. The dashboard has no separate build step.

### 1. Install dependencies

```sh
npm ci
```

### 2. Create your local configuration

On a fresh checkout, copy [`.env.example`](.env.example) to `.env`. Keep your existing file if you are upgrading.

| Shell | Command |
| --- | --- |
| macOS or Linux | `cp .env.example .env` |
| PowerShell | `Copy-Item .env.example .env` |

Generate **two distinct values** by running this command twice. Paste one result into each API key placeholder in `.env`.

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

| Variable | Use |
| --- | --- |
| `MUSE_API_KEY` | Give this to trusted API clients. |
| `MUSE_ADMIN_KEY` | Use this for the dashboard and admin API. If omitted, the first API key also grants admin access. |

The gateway encrypts account cookies with a key it creates when you first save an account. By default the key is stored in `data/accounts.json.muse-cookie.key`. Keep it private and back it up separately from the encrypted account store. If you already use `MUSE_COOKIE_ENCRYPTION_KEY`, keep the original value.

### 3. Start the gateway

```sh
npm start
```

Open [the dashboard](http://127.0.0.1:18610/dashboard), sign in with the admin key and select **Add account**. Enter your own Muse session cookie in the local form, verify the connection and save. Check **Accounts** for the connection status.

| Check | Expected result |
| --- | --- |
| [Health](http://127.0.0.1:18610/healthz) | HTTP 200 when the server is running |
| [Readiness](http://127.0.0.1:18610/readyz) | HTTP 200 with a connected account, otherwise 503 |

### 4. Connect a client

| Setting | Value |
| --- | --- |
| Base URL | `http://127.0.0.1:18610/v1` |
| API key | Value of `MUSE_API_KEY` |
| Model | `muse-chat` |

The model IDs are gateway aliases. An alias such as `gpt-4o` does not select a separate OpenAI backend.

## Connect from another device (LAN)

After [local setup](#quick-start), add or uncomment this line in the gateway's `.env` and restart it with `npm start`.

```dotenv
MUSE_REMOTE_ENABLED=1
```

On the computer running MuseGateway, run `ipconfig` and find the IPv4 address for its active Wi-Fi or Ethernet adapter. If the address is `192.168.1.10`, use these settings on your other device.

| Setting | Example |
| --- | --- |
| Base URL | `http://192.168.1.10:18611/v1` |
| API key | Your existing `MUSE_API_KEY` |
| Model | `muse-chat` |

To check from the other device with PowerShell, replace the example IP and enter your API key when prompted. A response with a `data` model list confirms the connection without using Muse quota.

```powershell
$gatewayUrl = "http://192.168.1.10:18611/v1"
$gatewayKey = Read-Host "Gateway API key" -AsSecureString
$headers = @{ Authorization = "Bearer " + [System.Net.NetworkCredential]::new("", $gatewayKey).Password }
Invoke-RestMethod -Uri "$gatewayUrl/models" -Headers $headers
```

Keep `MUSE_HOST=127.0.0.1`. The dashboard stays at `http://127.0.0.1:18610/dashboard` on the gateway computer. If the other device gets a connection timeout, check that gateway port `18611` is reachable from that device through Windows Firewall. Use this HTTP setup on a trusted LAN. For optional IP restrictions or a reverse proxy, see the [remote access guide](docs/guide.md#remote-access).

## First request

In a second terminal, use the API key from `.env`. Starting the gateway does not export variables into other shells.

### Bash

```bash
read -rs -p "Gateway API key: " MUSE_API_KEY
echo
curl -sS http://127.0.0.1:18610/v1/chat/completions \
  -H "Authorization: Bearer $MUSE_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"muse-chat","messages":[{"role":"user","content":"Explain DNS in one sentence."}]}'
```

### PowerShell

```powershell
$key = Read-Host "Gateway API key" -AsSecureString
$headers = @{ Authorization = "Bearer " + [System.Net.NetworkCredential]::new("", $key).Password }
$body = @{
    model = "muse-chat"
    messages = @(@{ role = "user"; content = "Explain DNS in one sentence." })
} | ConvertTo-Json -Depth 4
$url = "http://127.0.0.1:18610/v1/chat/completions"
$result = Invoke-RestMethod -Method Post -Uri $url -Headers $headers -ContentType "application/json" -Body $body
$result.choices[0].message.content
```

Read the reply in `choices[0].message.content`. To stream, add `"stream": true` to the JSON and use `curl -N`. Open **Request logs** to check latency, status and estimated usage.

## API reference

When Muse generates images during `POST /v1/chat/completions`, read their URLs from `choices[0].message.images[].image_url.url`. With streaming enabled, read `choices[0].delta.images[].image_url.url` before the final chunk.

Send `Authorization: Bearer <API_KEY>` with these requests. Use `Content-Type: application/json` for POST bodies.

| Method | Path | Example or purpose |
| --- | --- | --- |
| GET | `/v1/models` | List configured model IDs |
| GET, DELETE | `/v1/chat/tasks/{id}` | Read or cancel a background chat |
| GET | `/v1/threads` | List named conversations for this API key |
| GET | `/v1/threads/{alias}/history?limit=20` | Read recent messages directly from Muse |
| POST | `/v1/chat/completions` | [Send the full message history](#first-request) |
| POST | `/v1/responses` | `{"model":"muse-chat","input":"Explain DNS."}` |
| POST | `/v1/images/generations` | `{"model":"muse-image","prompt":"A paper lighthouse","response_format":"b64_json"}` |
| GET | `/v1/images/generations/{id}` | Poll a task created with `"async": true` |
| POST | `/v1/tools/web-search` | `{"query":"lunar phases","limit":5}` with a [configured Space](docs/guide.md#spaces-and-web-search) |

Image edits, audio and video are unsupported. Continuation via `previous_response_id` uses an in-memory cache. Use a named thread if you want an alias saved in the local thread cache. See the [integration guide](docs/guide.md) for tool calls, validation and streaming behavior.

### Background chat and MCP

Add `"async": true` to Chat Completions for a task ID. Use `"session_alias": "coding"` with Chat Completions or Responses to continue a named thread. See [examples and limits](docs/guide.md#background-chat-and-named-threads).

For MCP, start the gateway and configure your client to launch `node` with the absolute path to [src/mcp.mjs](src/mcp.mjs). See [MCP setup](docs/guide.md#mcp-stdio-server).

### Dashboard and admin API

Use the **admin key** for `/admin/*`. Health and readiness are public on the listening interface.

**Overview** defaults to **Last 24 hours**. Use the time range dropdown to switch to **Last 7 days**, **Last 30 days**, or **All time**. The selection updates the request chart, totals, and usage tables by account and model. All time covers the request logs still retained by the gateway.

| Tab | What to inspect | Related routes |
| --- | --- | --- |
| Overview | Connection ratio, request activity and estimated usage | `GET /admin/status`, `GET /admin/stats`, `GET /admin/quota` |
| Accounts | Account settings, upstream quota and [diagnostics](docs/guide.md#diagnostics) | `GET /admin/accounts`, `GET /admin/quota/upstream` |
| Request logs | Timing, status, tool calls and errors | `GET /admin/requests?limit=25` |
| Sandbox | Browse, search, preview and download remote files | `GET /admin/sandbox/search` |
| Spaces | Invoke actions and review the invocation ledger | `GET` and `POST /admin/spaces/actions` |

## Configuration

[Remote access](docs/guide.md#remote-access) is opt-in and uses a separate HTTP listener. The dashboard and admin API stay on the loopback listener.

Restart after editing `.env`. Existing process variables take precedence. See [defaults](src/config/settings.mjs) and the [environment template](.env.example).

| Variable | Default | Purpose |
| --- | --- | --- |
| `MUSE_HOST` | `127.0.0.1` | Listening interface |
| `MUSE_PORT` | `18610` | HTTP port |
| `MUSE_MODELS` | `muse-chat,muse,muse-ai,gpt-4o` | Comma-separated model aliases |
| `MUSE_API_KEYS` | unset | Comma-separated keys, takes precedence over `MUSE_API_KEY` |
| `MUSE_POOL_STRATEGY` | `lru` | Account selection, also supports `round_robin` |
| `MUSE_MAX_FAILOVER` | `2` | Failover limit |
| `MUSE_CHAT_TIMEOUT_MS` | `180000` | Chat timeout in milliseconds. A deadline returns HTTP 504 with `chat_timeout` or an SSE error on an open stream. The gateway avoids resending an uncertain turn to another account. |
| `MUSE_MAX_LOG` | `500` | Recent entries retained in memory. The JSONL file compacts to this limit on startup and whenever it reaches twice the limit. |
| `MUSE_DATA_DIR` | `data` | Session state and default media directory |
| `MUSE_ACCOUNTS_FILE` | `data/accounts.json` | Managed account store |
| `MUSE_REQUESTS_LOG_FILE` | `data/requests.jsonl` | Persisted request log. `key` is a 12-character SHA-256 fingerprint for authenticated requests. Invalid keys and legacy prefixes are recorded as `null`. |

Changing `MUSE_DATA_DIR` alone leaves the account and request log paths unchanged. Configure those separately if moving runtime data.

### Private data

- Keep `.env`, `cookie.txt`, `data/` and custom storage paths out of Git. The cookie encryption key protects saved cookies. Logs, account labels, session state and media can still contain private information.
- The dashboard can remember the admin key in browser storage. Use a trusted browser profile and sign out when finished.
- Anyone who can reach the gateway and has a generated media URL can read that file. Use `b64_json` when you want inline output.
- Before using [sandbox models](docs/guide.md#sandbox-mode), set both root variables and review the project contents. Write mode can change local files.
- Redact request details, account identifiers, keys, cookies and local paths before sharing issue reports.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| `EADDRINUSE` or an unexpected dashboard | Check which process owns port 18610. Stop the old instance or change `MUSE_PORT` and update your client URL. |
| HTTP 401 | Check the Bearer header and whether the route expects the admin key or an API key. |
| Health passes but readiness returns 503 | Open **Accounts**, enable an account and run **Diagnose**. Check the Muse session if connection fails. |
| Account store cannot be opened | Restore the original `.muse-cookie.key` beside the store, or restore the original `MUSE_COOKIE_ENCRYPTION_KEY` if you configured one. |
| A previous response ID returns 404 | Use the original client key and user label, or resend the full input if the cached response is gone. |
| Web search is unavailable | Check the Space slug, action name and account access in the [Spaces guide](docs/guide.md#spaces-and-web-search). |

## Development

```sh
npm ci
npm test
```

The [offline runner](tests/run-offline.mjs) runs unit tests and local integration tests. It starts temporary servers on loopback and needs no real Muse session. To verify live text generation, run `node tests/live/text-test.mjs` with an enabled managed account and its cookie encryption key. This opt-in test sends four short turns to Muse across two new conversations and can consume quota. It checks JSON and streaming replies, chat history reuse and Responses continuation. It uses temporary local storage and leaves the two conversations on Muse.

To check one enabled managed account, run `node tests/live/text-test.mjs --check-account "Account label"` with its label or ID. The checker adds that account to a temporary empty store and tests verification, diagnosis, quota, uncached web search and a required function call. It disables search auto-provisioning and failover so another account cannot mask a failure. The test can consume quota and leave a conversation and tool files on Muse.

| Command | Purpose |
| --- | --- |
| `npm run smoke` | Run the gateway smoke test |
| `npm run sandbox -- list` | List files through a running gateway |
| `npm run cleanup:sessions -- --help` | Show session retention options |
| `npm run migrate:legacy` | Import legacy cookies into the encrypted store |

Start with [the server](src/server.mjs), [HTTP routes](src/api/router.mjs), [dashboard](public/dashboard.html) or [maintenance scripts](scripts/). When reporting a problem, include your OS, Node version, steps to reproduce and a sanitized error message.

## License

Muse Gateway is distributed under the [MIT License](LICENSE).
