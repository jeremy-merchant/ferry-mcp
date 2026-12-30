import { STATUS_CODES } from "node:http";
import express, { type NextFunction, type Request, type Response } from "express";
import { redact } from "../policy/secrets.js";

/** Checks that every HTTP request passes, and what a caller sees when something fails. */

const CHATGPT_ORIGINS = ["https://chatgpt.com", "https://chat.openai.com"];

const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "base-uri 'none'",
  "script-src 'self'",
  // Browsers also apply this to the way back from the approval page to the app: a site, or a program on this computer.
  // Whether Ferry sends anyone there was decided when the app registered.
  "form-action 'self' https: http://localhost:* http://127.0.0.1:*",
  // ChatGPT opens the approval page inside its own window.
  `frame-ancestors 'self' ${CHATGPT_ORIGINS.join(" ")}`,
  "style-src 'unsafe-inline'",
].join("; ");

export function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.set({ "Content-Security-Policy": CONTENT_SECURITY_POLICY, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" });
  next();
}

export function sendRpcError(res: Response, status: number, code: number, message: string): void {
  res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id: null });
}

function isHttpsBrowserOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return parsed.protocol === "https:"
      && parsed.origin === origin
      && parsed.pathname === "/"
      && !parsed.search && !parsed.hash
      && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

/** Sign-in pages open in the browser of whoever connects an app. They protect themselves with the owner token and PKCE. */
const SIGN_IN_PATH = /^\/(?:authorize|token|register|revoke|\.well-known)\//u;

/** Browser MCP requests can originate from new HTTPS agent sites, provided each real request presents an authorized Bearer token.
 * Preflight has no token by design; no cookies or credentials are enabled.
 * OAuth approval routes and other administrative endpoints are unchanged. */
export function allowBrowserOrigins(ownOrigins: readonly string[]): (req: Request, res: Response, next: NextFunction) => void {
  const allowedOrigins = new Set([...CHATGPT_ORIGINS, ...ownOrigins]);
  return (req, res, next) => {
    const origin = req.header("origin");
    // Programs that are not browsers send no origin.
    if (!origin || SIGN_IN_PATH.test(`${req.path}/`)) {
      next();
      return;
    }
    const mcpPath = req.path === "/mcp";
    if (!allowedOrigins.has(origin) && !(mcpPath && isHttpsBrowserOrigin(origin))) {
      sendRpcError(res, 403, -32000, "Origin not allowed");
      return;
    }
    if (mcpPath) {
      res.vary("Origin");
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers",
        "authorization,content-type,mcp-session-id,mcp-protocol-version,last-event-id,openai-conversation-id");
      res.setHeader("Access-Control-Expose-Headers", "mcp-session-id,mcp-protocol-version");
      if (req.method === "OPTIONS") {
        res.status(204).end();
        return;
      }
    }
    next();
  };
}

/** Files and pictures travel inside these calls; a picture of 10 MB is about 14 MB as text. */
const LARGE_BODY_PATH = /^\/mcp(?:\/|$)/u;
const largeJson = express.json({ limit: "16mb" });
const smallJson = express.json({ limit: "100kb" });

export function parseJson(req: Request, res: Response, next: NextFunction): void {
  (LARGE_BODY_PATH.test(req.path) ? largeJson : smallJson)(req, res, next);
}

/** Express would answer with a page that shows the stack trace, and with it the folders of this computer. */
export function answerFailure(error: unknown, req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) {
    next(error);
    return;
  }
  const claimed = (error as { status?: unknown } | null)?.status;
  const status = typeof claimed === "number" && claimed >= 400 && claimed < 500 ? claimed : 500;
  if (status === 500) console.error(`Request failed: ${redact(error instanceof Error ? error.message : String(error))}`);
  const message = STATUS_CODES[status] ?? "Request failed";
  if (req.path === "/mcp") sendRpcError(res, status, status === 400 ? -32700 : status === 500 ? -32603 : -32600, message);
  else res.status(status).json({ ok: false, error: message });
}
