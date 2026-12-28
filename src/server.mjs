import http from "node:http";
import { isIPv4 } from "node:net";
import { createRemotePolicy, remoteConfig } from "./api/remote.mjs";
import { pool } from "./accounts/service.mjs";
import { GENERATED_KEY, KEYS } from "./api/auth.mjs";
import { flushRequestLogs } from "./api/request-log.mjs";
import { cancelChatTasks } from "./api/chat-tasks.mjs";
import { handleRequest } from "./api/router.mjs";
import { COOKIE_TXT, HOST, PORT, WARM_POOL } from "./config/settings.mjs";
import { flushThreadCache, flushSessionUsage } from "./sessions/state.mjs";
import { shutdownProxy } from "./net/proxy.mjs";

const localHost = HOST === "localhost" ? "127.0.0.1" : HOST;
if (localHost !== "::1" && !(isIPv4(localHost) && localHost.startsWith("127.")))
    throw Error("MUSE_HOST must be loopback. Use MUSE_REMOTE_ENABLED for the remote API listener.");
const config = remoteConfig();
let remoteServer;
if (config) {
    const policy = createRemotePolicy(config);
    remoteServer = http.createServer({
        headersTimeout: 10000, requestTimeout: 30000,
        connectionsCheckingInterval: 1000, keepAliveTimeout: 3000,
    }, (req, res) => handleRequest(req, res, policy));
    remoteServer.maxConnections = 64;
    remoteServer.on("error", (e) => {
        console.error("Remote listener failed: " + e.message);
        process.exit(1);
    });
}
const server = http.createServer(handleRequest);

server.on("error", (e) => {
    console.error(`gateway listen error: ${e.message}`);
    process.exit(1);
});
server.listen(PORT, localHost, () => {
    remoteServer?.listen(config.port, config.host, () =>
        console.log("Remote API listening at " + (config.base ?? `http://${config.host}:${config.port}`)),
    );
    console.log(`muse gateway listening on http://${HOST}:${PORT}`);
    if (GENERATED_KEY) console.log(`generated API key: ${GENERATED_KEY}`);
    else console.log(`API keys: ${KEYS.length} configured`);
    console.log(
        `accounts: ${pool.accounts.length} (${pool.accounts.map((a) => a.label).join(", ") || "none"}) strategy=${pool.strategy} failover=${pool.maxFailover}`,
    );
    if (!pool.accounts.length)
        console.log(
            `warning: no cookie found; add an account from the dashboard, put one cookie header per line in ${COOKIE_TXT}, or set MUSE_COOKIE`,
        );
    pool.warm(WARM_POOL);
});
let shuttingDown = false;
async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    cancelChatTasks();
    pool.closeAll();
    await Promise.race([
        Promise.all([server, remoteServer].filter(Boolean).map((listener) =>
            new Promise((resolve) => listener.close(resolve)),
        )),
        new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
    await Promise.allSettled([
        flushRequestLogs(),
        flushThreadCache(),
        flushSessionUsage(),
        shutdownProxy(),
    ]);
    process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
if (process.send) process.on("disconnect", shutdown);
