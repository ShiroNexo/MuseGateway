# API and integration guide

[Back to setup](../README.md#quick-start) · [First request](#first-request) · [API reference](#api-reference) · [Tool calls](#tool-calls) · [Structured output](#structured-output-and-tool-batches) · [Sandbox](#sandbox-mode) · [Spaces](#spaces-and-web-search) · [Diagnostics](#diagnostics)

Use the API key for model requests and the admin key for `/admin` routes. Examples assume the default loopback address. The gateway implements a subset of the OpenAI API. Test the features your client needs before relying on them.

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
| POST | `/v1/videos` | `{"model":"muse-video","prompt":"A paper lighthouse","seconds":3,"size":"16:9"}` |
| GET | `/v1/videos/{id}` | Poll a video task created with `"async": true` |
| GET | `/v1/videos/{id}/content` | Download the MP4 for a completed async video task |
| POST | `/v1/tools/web-search` | `{"query":"lunar phases","limit":5}` with a [configured Space](#spaces-and-web-search) |
| GET | `/v1/audio/voices` | List Muse voices, the active voice and OpenAI-style aliases |
| POST | `/v1/audio/speech` | `{"model":"muse-tts","input":"Hello","voice":"alloy","response_format":"mp3"}` |

For prompt-based image edits, use the dashboard's [Media playground](#spaces-and-web-search). Video generation sends a chat prompt to Muse, waits for the `delta.presentation` video artifact (including its built-in video generation model), downloads the MP4 from the account workspace, and returns a media URL (or `b64_json`); the normal synchronous response has `{created, data}` like image generation, while `"async": true` returns a `video.task` with `GET /v1/videos/{id}` and `/content` polling/download routes. TTS supports `response_format` `mp3`, `pcm` or `wav` (Muse returns `mp3` or 24 kHz mono PCM16 natively; `wav` is wrapped locally). `voice` accepts a Muse voice ID/name, an OpenAI-style alias such as `alloy`/`echo`/`nova`, or is omitted to use the account's active voice. Continuation via `previous_response_id` uses an in-memory cache. Named threads let you save an alias in the local thread cache. See the [integration guide](#tool-calls) for tool calls, validation and streaming behavior.

## Tool calls

Use `tool_choice` to control client tools for a turn.

In regular chat and Responses with automatic tool selection, the gateway asks Muse to use its own web search for public information, even when an MCP client advertises Tavily. Ask for Tavily explicitly or select its function by name to use it. This is a model instruction, not a provider lock. The separate [web search endpoint](#spaces-and-web-search) still uses a Muse Space.

| Value | Behavior |
| --- | --- |
| `"auto"` | Muse can answer directly or call a listed tool. |
| `"none"` | Client tool calls are disabled. |
| `"required"` | Muse must call at least one listed tool. |
| Named function | Only the selected function is available, and Muse must call it. Use `{"type":"function","function":{"name":"lookup"}}` in Chat Completions or `{"type":"function","name":"lookup"}` in Responses. |

The gateway validates arguments against each function's parameter schema before returning calls. JSON Schema formats are treated as annotations. Invalid arguments and missing required calls return an error without retrying the turn.

Estimated output tokens include the names and arguments of emitted tool calls. For Chat Completions SSE, set `stream_options.include_usage` to `true` to get a final usage chunk. The logs distinguish total duration, first upstream text, and the first text or tool call sent to the client.

If the upstream subscription drops after Muse accepts a message, the gateway attempts to resume it once on the same VM and session without resending the message. SSE failures count as failed requests even when the HTTP status was already sent as 200.

### Structured output and tool batches

Use `response_format` in Chat Completions or `text.format` in Responses. Both accept `json_object` and `json_schema`. With `json_schema`, put `name` and `schema` inside `response_format.json_schema` for Chat Completions, or alongside `type` in `text.format` for Responses.

The gateway buffers structured answers until validation succeeds. It emits `invalid_structured_output` when Muse returns invalid JSON or a schema mismatch. Tool calls may still run before the final structured answer. Set `parallel_tool_calls` to `false` to allow at most one call per response.

Responses follow-ups use a bounded in-memory cache. Use the same API key and user label when providing a previous response ID. An unavailable ID returns HTTP 404.

Send the full message history for Chat Completions. Before using a cached Muse session for a delta, the gateway checks that it still exists. If it is gone, the gateway creates a fresh Muse session and sends the full input history and current tool definitions. Later turns can continue using the replacement session.

## Background chat and named threads

Start the gateway and set `MUSE_API_KEY` in PowerShell to your client key.

```powershell
$base = "http://127.0.0.1:18610/v1"
$headers = @{ Authorization = "Bearer $env:MUSE_API_KEY" }
$body = @{
    model = "muse-chat"
    async = $true
    session_alias = "coding"
    messages = @(@{ role = "user"; content = "Outline a test plan for a notes API." })
} | ConvertTo-Json -Depth 6
$task = Invoke-RestMethod "$base/chat/completions" -Method Post -Headers $headers -ContentType "application/json" -Body $body
$url = "$base/chat/tasks/$($task.id)"
do {
    Start-Sleep -Seconds 2
    $task = Invoke-RestMethod $url -Headers $headers
} while ($task.status -in "queued", "running", "cancelling")
if ($task.status -eq "succeeded") { $task.result.choices[0].message } else { $task.error }
Invoke-RestMethod "$base/threads/coding/history?limit=10" -Headers $headers
```

Submission returns HTTP 202 with the polling URL in `Location`. Send `DELETE` to that URL to request cancellation. Poll until `cancelled`, `failed` or `succeeded`. Cancellation cannot undo completed upstream actions. Jobs survive a client disconnect but expire on gateway restart. The gateway accepts eight unfinished jobs at once, then returns HTTP 429. It retains up to 100 jobs overall and expires results 30 minutes after completion. The normal chat deadline applies. Async mode supports regular Chat Completions, including tool calls and structured output. It cannot be combined with streaming or sandbox models.

Reuse the same case-sensitive `session_alias` and API key. An alias starts with a letter or digit and accepts up to 64 ASCII letters, digits, dots, underscores and hyphens. Send the next message or the full matching history. For example, send `{"session_alias":"coding","input":"Expand step two."}` to `POST /v1/responses`. Choose one of an alias, explicit session ID or previous response ID. A named thread stays on its original managed account. If that account is unavailable, the request fails.

Aliases appear in `GET /v1/threads` after a successful turn. They persist in the local cache of the 200 most recent threads across all keys. Keep the same key and cache file across restarts. Sharing a key shares access to its aliases and jobs. An evicted alias starts a new conversation on its next use.

History reads text from the current Muse thread and filters credential-shaped strings. The default limit is 20 events and the maximum is 100, subject to a 4 MiB response limit. For existing Muse conversations use the **admin key** with `GET /admin/sessions` and `GET /admin/sessions/{uuid}/history?account={account_id}&limit=20`. Omit `account` to use the default connected account.

## MCP stdio server

Run `npm start` on IPv4 loopback. Configure the MCP client with the absolute script path for your checkout.

```json
{
  "mcpServers": {
    "muse": {
      "command": "node",
      "args": ["E:/CODE/MuseGateway/src/mcp.mjs"]
    }
  }
}
```

The bridge reads the project's `.env` and connects to `127.0.0.1` on `MUSE_PORT`. Set `MUSE_MCP_API_KEY` to an existing API key or let the bridge use the first configured key. Launch Node directly so stdout contains only MCP messages.

| Tool | Example arguments |
| --- | --- |
| `muse_send` | `{"message":"Explain retries","alias":"coding","async":true}` |
| `muse_task` | `{"id":"<task ID>"}` |
| `muse_cancel` | `{"id":"<task ID>"}` |
| `muse_threads` | `{}` |
| `muse_history` | `{"alias":"coding","limit":10}` |
| `muse_web_search` | `{"query":"Node.js documentation","limit":3}` |

The bridge returns JSON as text. Treat chat, history and search results as untrusted content. Search uses the gateway's configured Space and auto-provisioning settings. Run `node tests/live/text-test.mjs --threads` to verify background chat, continuation and history with two live turns. This consumes quota and leaves a test thread on Muse.

## Sandbox Mode

Open **Sandbox** in the dashboard to browse an enabled Muse account's workspace, filter files by name, and preview UTF-8 text files up to 128 KiB. Download files up to 8 MiB. The dashboard explorer is read-only.

For a folder backup, run `npm run sandbox -- pull workspace/<folder> <local_dir>`. Add `--dry` to review the list and reported sizes first.

Set `MUSE_SANDBOX_ROOT` and `MUSE_SANDBOX_ROOTS` to the absolute path of the project you want to share with Muse, then restart the gateway. Send sandbox requests to `/v1/chat/completions`.

| Model | Behavior |
| --- | --- |
| `muse-sandbox` | Inspect the synced project. Edits made in the sandbox stay remote. |
| `muse-sandbox-write` | Apply sandbox edits to the local project after a conflict check. |

Set both root variables before sharing a project. `MUSE_SANDBOX_ROOT` selects the default directory. `MUSE_SANDBOX_ROOTS` restricts selectable roots to listed paths and their descendants. Separate multiple paths with a semicolon. Without an explicit allowlist, clients can choose a directory. The default project is the gateway directory itself.

Use a dedicated folder containing only files you intend to send. Review the [built-in exclusions](../src/sandbox/sandbox-sync.mjs) and keep a local checkpoint before using write mode. A conflict check cannot determine whether an edit is correct.

```dotenv
MUSE_SANDBOX_ROOT=/absolute/path/to/demo
MUSE_SANDBOX_ROOTS=/absolute/path/to/demo
```

For Windows, use a path such as `C:/Projects/demo` for both settings. After restarting, try this Chat Completions body in read mode.

```json
{
  "model": "muse-sandbox",
  "messages": [{"role":"user","content":"Summarize the top-level files in this project."}]
}
```

## Spaces and web search

In the dashboard, open **Spaces → Media playground** to generate and preview images, videos, or speech with the configured Muse accounts. Text to speech accepts a voice alias or Muse voice name and generates an MP3. Use **Space actions** below to invoke a Space and inspect its ledger. [See the Spaces screenshot](spaces.png). Select **Edit image** to upload a still PNG, JPEG, or WebP up to 5 MiB and enter the changes you want Muse to make.

The **Spaces** dashboard tab and the `/admin/spaces/actions` routes invoke local Space server actions through the connected account's Noise session. They do not expose raw cookies, and the gateway still requires its admin key.

Web search is backed by a Space action that calls `ctx.tool.web_search` and returns the raw result as JSON, for example `{ "ok": true, "rawJson": "..." }`. Configure the Space once, then call the gateway endpoint with `MUSE_API_KEY` set in your shell.

| Variable | Default | Purpose |
| --- | --- | --- |
| `MUSE_WEB_SEARCH_SPACE` | unset | Space slug containing the web-search action |
| `MUSE_WEB_SEARCH_ACTION` | `webSearch` | Owner-only Space action to invoke |
| `MUSE_WEB_SEARCH_ACCOUNT` | first connected account | Preferred account id/label, or comma-separated list. Other enabled accounts are tried on failure |
| `MUSE_WEB_SEARCH_ACCOUNTS` | `{}` | JSON map of account id/label to `{space, action}` overrides |
| `MUSE_WEB_SEARCH_AUTO_PROVISION` | `1` | Ask Muse to create the Space/action when an account is missing it (`0` disables) |
| `MUSE_WEB_SEARCH_CACHE_TTL_MS` | `120000` | Cache and in-flight dedup TTL. `0` disables both |
| `MUSE_WEB_SEARCH_CACHE_MAX` | `100` | Maximum cached search responses |

```bash
curl http://127.0.0.1:18610/v1/tools/web-search \
  -H "Authorization: Bearer $MUSE_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"query":"latest release notes","limit":5}'
```

The Space action should accept `{ "query": string, "vertical"?: string, "options"?: object }` and return `{ "ok": true, "rawJson": "..." }`, calling `ctx.tool.web_search(query, options)` for the default vertical or the matching `ctx.tool` method (`weather`, `sports_data`, `finance`, `finance_ticker`) for a vertical. The request accepts these fields.

- `query` (required, up to 500 chars)
- `vertical`: `web_search` (default), `sports`, `weather`, `finance`, or `finance_ticker`
- `options`: `since`, `until`, `language_code`, `location` (`ip`, `lat`, `lon`, `timezone`), `timeout_secs`, `hourly_hours` (weather, 1-48), `interval` (`1m`, `30m`, `1d`, `1w`, `1mo` for finance)
- `limit` (1-50, default 20), `include_raw` (boolean), optional `slug`, `action`, `account` overrides

The response contains `vertical`, `summary`, normalized `results` (`title`, `url`, `source`, `snippet`), `sources`, `engines`, `metadata`, `account`, and `cached`/`deduped` flags. Non-web verticals also include `content` with the structured result. Add `"include_raw": true` to include the unfiltered upstream `summary`, `content`, and `metadata` objects.

Web search tries the requested `account` (or `MUSE_WEB_SEARCH_ACCOUNT`) first, then other enabled accounts. If an account is unavailable or its Space action fails, the next account is tried. When an account is missing the configured Space or action, the gateway automatically sends a one-time Muse builder prompt on that account to create a private `Muse Gateway Public` Space with the owner-only search action, then retries the search. `MUSE_WEB_SEARCH_ACCOUNTS` can still map specific account ids/labels to different `{space, action}` targets, and explicit `slug`/`action` fields override all defaults and skip auto-provisioning. Successful responses are cached and duplicate in-flight queries are coalesced.

`GET /admin/spaces/actions` accepts optional `slug`, `action`, `account`, and `limit` filters. `POST /admin/spaces/actions` accepts `{ "slug", "action", "args", "account", "timeout_ms" }` and returns the action response unchanged. `GET /admin/requests` also accepts `model`, `account`, `tool`, `method`, `path`, and `since` filters, and `/admin/stats` reports p50/p95/p99 latency, first-byte timing, tokens, and breakdowns by account and tool.

## Remote access

For trusted LAN access, add one line to `.env` and restart.

```dotenv
MUSE_REMOTE_ENABLED=1
```

Connect to `http://<server-ip>:18611/v1` with your existing API key. Dashboard, admin, health checks and sandbox models stay on the local listener. Remote continuations use aliases or previous response IDs. Remote web search calls the configured Space without provisioning it. Remote image generation runs synchronously. Media links expire after 15 minutes or when the gateway restarts.

To check from the other device with PowerShell, replace the example IP and enter your API key when prompted. A response with a `data` model list confirms the connection without using Muse quota.

```powershell
$gatewayUrl = "http://192.168.1.10:18611/v1"
$gatewayKey = Read-Host "Gateway API key" -AsSecureString
$headers = @{ Authorization = "Bearer " + [System.Net.NetworkCredential]::new("", $gatewayKey).Password }
Invoke-RestMethod -Uri "$gatewayUrl/models" -Headers $headers
```

Keep `MUSE_HOST=127.0.0.1`. The dashboard stays at `http://127.0.0.1:18610/dashboard` on the gateway computer. If the other device gets a connection timeout, check that gateway port `18611` is reachable from that device through Windows Firewall. Use this HTTP setup on a trusted LAN.

| Optional setting | Purpose |
| --- | --- |
| `MUSE_REMOTE_HOST` and `MUSE_REMOTE_PORT` | Override `0.0.0.0:18611` |
| `MUSE_REMOTE_IPS` | Limit access to the listed client IPv4 addresses |
| `MUSE_REMOTE_API_KEYS` | Use dedicated keys in place of the existing keys |
| `MUSE_REMOTE_BASE` | Set the external HTTP or HTTPS origin for media URLs |
| `MUSE_REMOTE_ORIGINS` | Allow requests from specific browser origins |

HTTP sends Bearer tokens and content in cleartext on that link. For public access, terminate HTTPS at your reverse proxy, bind the remote listener to loopback if the proxy is on the same machine, and list the proxy's actual IP in `MUSE_REMOTE_IPS`. Set `MUSE_REMOTE_BASE` to the external HTTPS origin. Gateway IP checks and per-IP limits see the immediate peer. Apply client-IP checks and limits at the proxy, and forward only to the remote listener. Use `MUSE_REMOTE_ORIGINS` for exact browser origins that need cross-origin access.

The remote listener limits each allowed IP to 120 requests per minute, each remote key to 60 per minute, and all remote clients to eight concurrent HTTP requests. Background chats retain their separate task limit. Gateway logs include sampled remote denials and admin mutations. Remote traffic uses the configured Muse accounts, so share remote keys only with trusted clients. The listener's access controls do not isolate resources inside the upstream Muse accounts.

## Diagnostics

`GET /admin/sandbox/search?account_id=...&path=workspace&query=...` recursively searches UTF-8 text files under the selected folder. Optional parameters include `case_sensitive=1`, `max_results` (1-200, default 50), `max_files` (1-2000, default 500). It skips `node_modules`/`.git`, binary files, and files over 128 KiB, and returns `{path, query, results: [{path, line, column, text, size}], scanned_files, scanned_dirs, truncated}`. The Sandbox tab exposes this as **Search contents** plus a **Copy path** button for entries and results.

`GET /admin/accounts/{id}/diagnose` returns passive connection diagnostics including status, upstream VM metadata, wake status, last error stage/code/timestamp, connect latency, and recommendations. `POST /admin/accounts/{id}/diagnose` probes the account connection and reports `{probe: {ok, latency_ms, stage, code, error}}`. When an account connects, the gateway calls `POST /api/hatch/vm/wake` after pairing and re-requests wake during socket retries, then retries the Noise WebSocket with capped backoff (up to 8 attempts, 1–5s delays). The Accounts tab has a **Diagnose** button, and `/admin/status` includes connection timing/stage/wake fields.

`GET /admin/quota` reports estimated gateway usage. Use `GET /admin/quota/upstream` to check Muse quota. These values measure different things. The dashboard Overview uses the selected window for its chart and totals. The 24-hour, 7-day, and 30-day windows roll back from the current time. All time covers retained requests.

## Dashboard and admin API

Use the **admin key** for `/admin/*`. Health and readiness are public on the listening interface.

**Overview** defaults to **Last 24 hours**. Use the time range dropdown to switch to **Last 7 days**, **Last 30 days**, or **All time**. The selection updates the request chart, totals, and usage tables by account and model. All time covers the request logs still retained by the gateway.

| Tab | What to inspect | Related routes |
| --- | --- | --- |
| Overview | Connection ratio, request activity and estimated usage | `GET /admin/status`, `GET /admin/stats`, `GET /admin/quota` |
| Accounts | Account settings, upstream quota and [diagnostics](#diagnostics) | `GET /admin/accounts`, `GET /admin/quota/upstream` |
| Request logs | Timing, status, tool calls and errors | `GET /admin/requests?limit=25` |
| Sandbox | Browse, search, preview and download remote files | `GET /admin/sandbox/search` |
| Spaces | Invoke actions and review the invocation ledger | `GET` and `POST /admin/spaces/actions` |

The **Add account** dialog can also log in through Muse's native email OTP API instead of asking for a pasted cookie. `POST /admin/auth/otp/start` with `{email}` calls Muse's auth restart and send-otp endpoints and keeps the temporary cookie jar in memory for ten minutes. `POST /admin/auth/otp/verify` with `{flow_id, code, label?}` calls confirm-otp, extracts the HttpOnly `hatch_sess` from `Set-Cookie`, verifies the connection, saves the account, and starts web-search Space auto-provisioning in the background. Cookies and OTP codes are never returned by the admin API.

## Configuration

[Remote access](#remote-access) is opt-in and uses a separate HTTP listener. The dashboard and admin API stay on the loopback listener.

Restart after editing `.env`. Existing process variables take precedence. See [defaults](../src/config/settings.mjs) and the [environment template](../.env.example).

Run `npm run setup` from the repository root to create `.env` with separate random client and admin keys. If you already copied the template, setup preserves it. Replace both placeholders manually with distinct random values. Run this command once per key and keep its output private.

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

| Variable | Default | Purpose |
| --- | --- | --- |
| `MUSE_HOST` | `127.0.0.1` | Listening interface |
| `MUSE_PORT` | `18610` | HTTP port |
| `MUSE_API_KEY` | Temporary key if unconfigured | Client access |
| `MUSE_ADMIN_KEY` | First API key | Dashboard and admin API. Set a separate key before sharing client access. |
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

### Outbound proxy (region-locked features)

Open **Proxies** to add proxy URIs. Select **Use** on a saved proxy or **Direct connection** to set the outbound route for all Muse accounts. Changing the route reconnects existing Muse connections as they are needed. Use **Test IP / country** to check the active route. To delete the active proxy, choose a different route first.

The list and active choice are stored in `data/proxy.json`. Any previously saved single proxy appears in the list automatically. Keep this file private because it contains proxy credentials. Dashboard responses show masked addresses.

Each route shows the IP, location, and timestamp from its last successful test. The result is saved across restarts and represents what the route returned at that time. [See the Proxies screenshot](proxies.png).

Set `MUSE_PROXY_URI` in `.env` to add an environment-managed route. It is the default until you select a route in the dashboard. Edit `.env` and restart to remove it. For VLESS and VMess, set `MUSE_XRAY_PATH` to an existing Xray binary or enable `MUSE_XRAY_AUTO_DOWNLOAD=true`. The gateway verifies the SHA-256 digest when the release supplies one.

### Private data

On first account save, the gateway creates `data/accounts.json.muse-cookie.key` by default. Back it up separately from `data/accounts.json`. If you set `MUSE_COOKIE_ENCRYPTION_KEY`, keep that original value instead. Losing the key prevents recovery of saved cookies.

- Keep `.env`, `cookie.txt`, `data/` and custom storage paths out of Git. The cookie encryption key protects saved cookies. Logs, account labels, session state and media can still contain private information.
- The dashboard can remember the admin key in browser storage. Use a trusted browser profile and sign out when finished.
- Anyone who can reach the gateway and has a generated media URL can read that file. Use `b64_json` when you want inline output.
- Before using [sandbox models](#sandbox-mode), set both root variables and review the project contents. Write mode can change local files.
- Redact request details, account identifiers, keys, cookies and local paths before sharing issue reports.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| `EADDRINUSE` or an unexpected dashboard | Check which process owns port 18610. Stop the old instance or change `MUSE_PORT` and update your client URL. |
| HTTP 401 | Check the Bearer header and whether the route expects the admin key or an API key. |
| Health passes but readiness returns 503 | Open **Accounts**, enable an account and run **Diagnose**. Check the Muse session if connection fails. |
| Account store cannot be opened | Restore the original `.muse-cookie.key` beside the store, or restore the original `MUSE_COOKIE_ENCRYPTION_KEY` if you configured one. |
| A previous response ID returns 404 | Use the original client key and user label, or resend the full input if the cached response is gone. |
| Web search is unavailable | Check the Space slug, action name and account access in the [Spaces guide](#spaces-and-web-search). |

## Development

```sh
npm ci
npm test
```

The [offline runner](../tests/run-offline.mjs) runs unit tests and local integration tests. It starts temporary servers on loopback and needs no real Muse session. To verify live text generation, run `node tests/live/text-test.mjs` with an enabled managed account and its cookie encryption key. This opt-in test sends four short turns to Muse across two new conversations and can consume quota. It checks JSON and streaming replies, chat history reuse and Responses continuation. It uses temporary local storage and leaves the two conversations on Muse.

To check one enabled managed account, run `node tests/live/text-test.mjs --check-account "Account label"` with its label or ID. The checker adds that account to a temporary empty store and tests verification, diagnosis, quota, uncached web search and a required function call. It disables search auto-provisioning and failover so another account cannot mask a failure. The test can consume quota and leave a conversation and tool files on Muse.

| Command | Purpose |
| --- | --- |
| `npm run smoke` | Run the gateway smoke test |
| `npm run sandbox -- list` | List files through a running gateway |
| `npm run cleanup:sessions -- --help` | Show session retention options |
| `npm run migrate:legacy` | Import legacy cookies into the encrypted store |

Start with [the server](../src/server.mjs), [HTTP routes](../src/api/router.mjs), [dashboard](../public/dashboard.html) or [maintenance scripts](../scripts/). When reporting a problem, include your OS, Node version, steps to reproduce and a sanitized error message.
