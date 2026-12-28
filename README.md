<h1 align="center">
  <img src="public/favicon.svg" width="56" height="56" alt=""><br>
  Muse Gateway
</h1>

<p align="center">
  A self-hosted OpenAI-compatible API and MCP bridge for Muse.<br>
  Connect multiple Muse accounts to one endpoint and track usage, quota, and latency.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#features">Features</a> ·
  <a href="docs/guide.md#api-reference">API reference</a> ·
  <a href="docs/guide.md#mcp-stdio-server">MCP</a> ·
  <a href="#connect-from-another-device-lan">LAN setup</a>
</p>

![Dashboard showing hourly traffic and usage by account and model (sample data)](docs/dashboard.png)

## Quick start

You'll need **Node.js 22+**, npm, and a signed-in [Muse](https://muse.ai/) account. This is an unofficial integration. The gateway runs locally. Muse processes prompts and any files you sync.

```sh
git clone https://github.com/ShiroNexo/MuseGateway.git
cd MuseGateway
npm ci
npm run setup
npm start
```

Open the local `.env` file to find your two keys. Setup generates them once and leaves an existing `.env` unchanged.

1. **Sign in** to the [local dashboard](http://127.0.0.1:18610/dashboard) with `MUSE_ADMIN_KEY`.
2. **Add an account.** Select **+ Add account**. Under **Email**, enter your Muse email, select **Send code**, then enter the six-digit code and select **Verify & add**. You can also paste a session cookie under **Cookie** or add several accounts with **Bulk import**. The gateway [encrypts saved cookies automatically](docs/guide.md#private-data).
3. **Connect your app** using the settings below. Give trusted clients only the API key. Keep the admin key and session cookie private.

| Client setting | Value |
| --- | --- |
| Base URL | `http://127.0.0.1:18610/v1` |
| API key | The value of `MUSE_API_KEY` in `.env` |
| Model | `muse-chat` |

Send a message in your app or try the [Bash or PowerShell example](docs/guide.md#first-request). In **Request logs**, look for your request, its HTTP status, and the account that handled it.

## Dashboard

Screenshots use demo accounts, requests, and proxy addresses.

| Accounts | Request logs |
| --- | --- |
| [![Three demo accounts with connection checks and quota bars](docs/accounts.png)](docs/accounts.png) | [![Sample requests with status, latency, and token counts](docs/logs.png)](docs/logs.png) |
| Check Muse quota or diagnose a connection. | Compare time to first text and total duration. |

| Spaces | Proxies |
| --- | --- |
| [![Spaces playground with a voice selector, text input, and MP3 player](docs/spaces.png)](docs/spaces.png) | [![Proxies tab with the active route and saved IP test results](docs/proxies.png)](docs/proxies.png) |
| Generate or edit images, create video or speech, and run Space actions. | Switch outbound routes and see when each IP was last tested. |

## Features

- **[Chat Completions and Responses](docs/guide.md#api-reference)** support streaming, [tool calls](docs/guide.md#tool-calls), and [JSON Schema validation](docs/guide.md#structured-output-and-tool-batches).
- **[Account routing](docs/guide.md#configuration)** selects the least recently used account by default. Switch to round-robin or adjust the failover limit.
- **[Named conversations](docs/guide.md#background-chat-and-named-threads)** let you resume a thread, read recent messages, and run background jobs through the API or [MCP](docs/guide.md#mcp-stdio-server).
- **[Outbound proxy](docs/guide.md#outbound-proxy-region-locked-features)** routes Muse HTTP and Noise WebSocket traffic through HTTP, SOCKS5, VLESS, or VMess from the dashboard, with optional automatic Xray core download and an IP/country test.
- **[Image generation](docs/guide.md#api-reference)** returns URLs or Base64, and **video generation** exposes Muse's built-in video model through `/v1/videos` (sync or async task). **[Web search](docs/guide.md#spaces-and-web-search)** uses a Muse Space action. **[Text to speech](docs/guide.md#api-reference)** exposes Muse voices through `/v1/audio/speech` (MP3/PCM/WAV).
- **[Sandbox](docs/guide.md#sandbox-mode)** lets you browse remote files, sync a project folder, and check for conflicts before applying edits locally.

## Connect from another device (LAN)

On a trusted network, set `MUSE_REMOTE_ENABLED=1` in `.env` and restart the gateway. Use the host's LAN address and port **18611**, for example `http://192.168.1.10:18611/v1`. Keep the same API key and model.

The LAN listener uses plain HTTP. The dashboard and admin API stay on localhost. See [remote access](docs/guide.md#remote-access) for connection checks and IP restrictions.

## Documentation

[Configuration](docs/guide.md#configuration) · [Troubleshooting](docs/guide.md#troubleshooting) · [Development](docs/guide.md#development) · [MIT license](LICENSE)
