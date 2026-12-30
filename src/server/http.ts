import { createHash, randomUUID } from "node:crypto";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { createOAuthMetadata, getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { hostHeaderValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { checkResourceAllowed, resourceUrlFromServerUrl } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import express, { type Express, type Request, type Response } from "express";
import { APPROVE_SCRIPT, CONTINUE_SCRIPT } from "../auth/page-scripts.js";
import type { ReturnRules } from "../auth/return-address.js";
import { SCOPES } from "../auth/scope.js";
import { ownerSignIn } from "../auth/sign-in.js";
import { redact } from "../policy/secrets.js";
import { PRODUCT_CLI, PRODUCT_NAME } from "../product-identity.js";
import type { ToolContext } from "../types.js";
import { VERSION } from "../version.js";
import { allowBrowserOrigins, answerFailure, parseJson, securityHeaders, sendRpcError } from "./http-guards.js";
import { createServer as createMcpServer } from "./mcp-server.js";

/**
 * Ferry's HTTP server: MCP for chat apps, and the sign-in that protects it. Everything that touches the computer needs
 * the owner's approval first.
 */

export interface HttpServerConfig {
  /** The port this server listens on. Browser pages it serves itself may call it there. */
  port: number;
  /** The address clients use, for example the tunnel's. */
  publicUrl: string;
  /** Which chat apps may register, by the place they return to after signing in. */
  returnRules: ReturnRules;
  /** An MCP session is closed when it was not used for this long. */
  sessionTtlMs: number;
  /** At this number the session that waited longest makes room for a new one. */
  maxSessions: number;
  /** Calls onIdleTimeout once when there was no session for this long. */
  idleShutdownMs?: number;
  onIdleTimeout?: () => void;
}

/** Where the chat apps that are known to work return to. */
const KNOWN_RETURN_HOSTS = [
  "chatgpt.com", "chat.openai.com", "claude.ai", "claude.com", "callback.mistral.ai", "console.mistral.ai", "agent.meta.ai",
  // Gemini. Google gives every connector an address of its own on this host.
  "oauth-redirect.googleusercontent.com",
];

export function defaultHttpServerConfig(changes: Partial<HttpServerConfig> = {}, env: NodeJS.ProcessEnv = process.env): HttpServerConfig {
  const added = (env.FERRY_ALLOWED_REDIRECT_HOSTS ?? "").split(",").map((host) => host.trim().toLowerCase()).filter(Boolean);
  return {
    port: 7979,
    publicUrl: "http://127.0.0.1:7979",
    returnRules: { hosts: [...KNOWN_RETURN_HOSTS, ...added.filter((host) => host !== "*")], anySite: added.includes("*") },
    sessionTtlMs: 30 * 60_000,
    maxSessions: 100,
    ...changes,
  };
}

interface Session {
  transport: StreamableHTTPServerTransport;
  ownerId: string;
  /** The app that opened the session. No other app may use it. */
  clientId: string;
  lastActiveAt: number;
}

export interface RunningHttpServer {
  app: Express;
  close: () => void;
}

const digest = (value: string): string => createHash("sha256").update(value).digest("base64url");

/** What the tools of one connection work with. Each chat selects its own project; only the lease outlives the connection. */
function sessionContext(ctx: ToolContext, ownerId: string, publicUrl: URL): ToolContext {
  let selected: unknown = { activeProjectId: null, mode: "observe", lease: null };
  return {
    ...ctx,
    remote: true,
    ownerId,
    config: { ...ctx.config, publicUrl: publicUrl.origin },
    ...(ctx.runtime ? { runtime: { ...ctx.runtime, sessionId: "mcp-" + randomUUID() } } : {}),
    store: {
      loadProjects: () => ctx.store.loadProjects(),
      saveProjects: (projects) => ctx.store.saveProjects(projects),
      getSession: async () => structuredClone(selected),
      setSession: async (next) => { selected = structuredClone(next); },
      getProjectLeases: (projectId) => ctx.store.getProjectLeases(projectId),
      addProjectLease: (lease) => ctx.store.addProjectLease(lease),
    },
  };
}

/** Builds the app and its background work. The caller listens on a port and calls close at the end. */
export function createHttpServer(ctx: ToolContext, config: HttpServerConfig): RunningHttpServer {
  const publicUrl = new URL(config.publicUrl);
  const resourceServerUrl = resourceUrlFromServerUrl(new URL("/mcp", publicUrl));

  const app = express();
  // A tunnel on this computer passes requests on; it says in a header who really sent them.
  app.set("trust proxy", "loopback");
  app.use(securityHeaders);
  // Another site must not reach this port by pointing its own name at this computer.
  app.use(hostHeaderValidation([publicUrl.hostname, "localhost", "127.0.0.1", "[::1]"]));
  app.use(parseJson, express.urlencoded({ extended: false }));
  app.use(allowBrowserOrigins([publicUrl.origin, `http://127.0.0.1:${config.port}`, `http://localhost:${config.port}`]));

  const signIn = ownerSignIn({
    stateDir: ctx.stateDir,
    serverUrl: resourceServerUrl,
    returnRules: config.returnRules,
    onAttempt: ({ outcome, address, app: { client_id: id, client_name: appName } }) => {
      // A log that cannot be written must not decide who gets in.
      ctx.ledger.append({ type: "sign_in", outcome, appName, appHash: digest(id), addressHash: digest(address) }).catch(() => undefined);
    },
  });
  app.use("/authorize", (req, res, next) => {
    const { client_id: clientId, redirect_uri: redirectUri } = ((req.method === "POST" ? req.body : req.query) ?? {}) as Record<string, unknown>;
    if (typeof clientId === "string" && typeof redirectUri === "string") signIn.welcome(clientId, redirectUri);
    next();
  });
  const authorization = { provider: signIn, issuerUrl: publicUrl, scopesSupported: [...SCOPES] };
  app.use(mcpAuthRouter({ ...authorization, resourceServerUrl, resourceName: PRODUCT_NAME }));
  // Some clients look for the sign-in details under the OpenID name.
  app.get("/.well-known/openid-configuration", (_req, res) => {
    res.set({ "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" }).json(createOAuthMetadata(authorization));
  });
  for (const [name, script] of [["approve", APPROVE_SCRIPT], ["continue", CONTINUE_SCRIPT]] as const) {
    app.get(`/assets/${name}.js`, (_req, res) => {
      res.set("Cache-Control", "no-store").type("application/javascript").send(script);
    });
  }
  app.get("/favicon.ico", (_req, res) => { res.set("Cache-Control", "public, max-age=86400").status(204).end(); });
  app.get("/healthz", (_req, res) => { res.json({ ok: true, name: PRODUCT_CLI, version: VERSION }); });

  const sessions = new Map<string, Session>();
  let lastActiveAt = Date.now();
  let reportedIdle = false;

  function closeLongestWaiting(): void {
    const [longest] = [...sessions.values()].sort((left, right) => left.lastActiveAt - right.lastActiveAt);
    void longest?.transport.close();
  }

  function closeUnused(): void {
    const now = Date.now();
    for (const session of sessions.values()) if (now - session.lastActiveAt > config.sessionTtlMs) void session.transport.close();
    if (reportedIdle || !config.idleShutdownMs || sessions.size > 0 || now - lastActiveAt < config.idleShutdownMs) return;
    reportedIdle = true;
    config.onIdleTimeout?.();
  }
  const shortestWaitMs = Math.min(config.sessionTtlMs, config.idleShutdownMs || Infinity);
  const housekeeping = setInterval(closeUnused, Math.min(60_000, Math.max(20, shortestWaitMs / 2)));
  housekeeping.unref();

  async function openSession(ownerId: string, clientId: string): Promise<StreamableHTTPServerTransport> {
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        if (sessions.size >= config.maxSessions) closeLongestWaiting();
        sessions.set(id, { transport, ownerId, clientId, lastActiveAt });
      },
    });
    transport.onclose = () => {
      lastActiveAt = Date.now();
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    await createMcpServer(sessionContext(ctx, ownerId, publicUrl)).connect(transport);
    return transport;
  }

  const bearerAuth = requireBearerAuth({
    verifier: signIn,
    requiredScopes: [...SCOPES],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceServerUrl),
  });
  app.all("/mcp", bearerAuth, async (req: Request, res: Response) => {
    const { resource, clientId, extra } = req.auth!;
    // A token is only good for the address it was issued for.
    if (!resource || !checkResourceAllowed({ requestedResource: resource, configuredResource: resourceServerUrl })) {
      return sendRpcError(res, 401, -32001, "Unauthorized");
    }
    const ownerId = "owner:" + String(extra?.owner);
    const sessionId = req.header("mcp-session-id");
    lastActiveAt = Date.now();
    try {
      let transport: StreamableHTTPServerTransport;
      if (sessionId) {
        const session = sessions.get(sessionId);
        if (!session) return sendRpcError(res, 404, -32000, "Unknown MCP session");
        if (session.ownerId !== ownerId || session.clientId !== clientId) return sendRpcError(res, 403, -32002, "This MCP session belongs to another app");
        session.lastActiveAt = lastActiveAt;
        transport = session.transport;
      } else if (req.method === "POST" && isInitializeRequest(req.body)) {
        transport = await openSession(ownerId, clientId);
      } else {
        return sendRpcError(res, 400, -32000, "No valid MCP session");
      }
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      if (!res.headersSent) sendRpcError(res, 500, -32603, redact(error instanceof Error ? error.message : String(error)));
    }
  });
  app.use(answerFailure);

  return {
    app,
    close: () => {
      clearInterval(housekeeping);
      for (const session of sessions.values()) void session.transport.close();
      signIn.close();
    },
  };
}

/**
 * Chat apps reuse a connection for minutes. Node would close it after five seconds, and a request that arrives in that
 * moment is lost. The headers timeout has to be longer than the keep-alive one for the same reason.
 */
export function keepConnectionsOpen(server: { keepAliveTimeout: number; headersTimeout: number; maxRequestsPerSocket: number | null }): void {
  server.keepAliveTimeout = 180_000;
  server.headersTimeout = 185_000;
  server.maxRequestsPerSocket = 0;
}
