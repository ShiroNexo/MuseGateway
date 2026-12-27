# Muse Gateway

**Use Muse from your OpenAI-compatible apps, scripts, and MCP clients.** Run the gateway on your computer, connect a Muse account in the dashboard, and point your client at `http://127.0.0.1:18610/v1` with the `muse-chat` model.

[Quick start](#quick-start) · [LAN setup](#connect-from-another-device-lan) · [MCP setup](docs/guide.md#mcp-stdio-server) · [API reference](docs/guide.md#api-reference)

![Muse Gateway overview with request activity, connection status and usage by account and model](docs/dashboard.png)

> [!IMPORTANT]
> This is an unofficial integration for trusted clients. You need authorized access to Muse. Prompts and synced files go to Muse. Keep the dashboard on loopback and keep credentials, logs and generated files private.

## Why use Muse Gateway?

| If you want to… | Muse Gateway gives you… |
| --- | --- |
| Connect an app you already use | Chat Completions and Responses endpoints with streaming, function calling, and [JSON Schema validation](docs/guide.md#structured-output-and-tool-batches). |
| Keep track of work across requests | Named conversations, recent history from Muse, and [background jobs](docs/guide.md#background-chat-and-named-threads) you can poll or cancel. The same workflow is available through [MCP](docs/guide.md#mcp-stdio-server). |
| See which account handled a request | A dashboard with per-account quota, connection checks, latency, and request logs. Configure account failover and store session cookies encrypted on disk. |
| Use Muse images or web search in your app | An [image API](docs/guide.md#api-reference) that returns URLs or Base64, plus [web search through a configured Muse Space](docs/guide.md#spaces-and-web-search). |
| Work with local project files | A [sandbox](docs/guide.md#sandbox-mode) that syncs a selected folder to Muse and can apply edits after checking for local conflicts. |
| Connect from a second device | [One setting for LAN access](#connect-from-another-device-lan). Use your existing API key for the remote API while the dashboard and admin stay on localhost. |

## Quick start

You need **Node.js 22 or newer**, npm and a signed-in Muse account. Run the commands from the repository root.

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

Open [the dashboard](http://127.0.0.1:18610/dashboard), sign in with the admin key and select **Add account**. Enter your own Muse session cookie in the local form, verify the connection and save.

### 4. Connect a client

| Setting | Value |
| --- | --- |
| Base URL | `http://127.0.0.1:18610/v1` |
| API key | Value of `MUSE_API_KEY` |
| Model | `muse-chat` |

Try a [first request](docs/guide.md#first-request) from Bash or PowerShell.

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

Use HTTP on a trusted LAN. Find the [PowerShell connection check and remote options](docs/guide.md#remote-access) in the guide. The dashboard stays on localhost.

## Documentation

- [API reference and request examples](docs/guide.md#api-reference)
- [Configuration and troubleshooting](docs/guide.md#configuration)
- [Tests and development](docs/guide.md#development)

## License

Muse Gateway is distributed under the [MIT License](LICENSE).
