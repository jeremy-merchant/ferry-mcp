import { randomUUID } from "node:crypto";
import type { OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { CustomOAuthError, InvalidGrantError, InvalidScopeError, InvalidTargetError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationFull as App, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { checkResourceAllowed } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import { geminiServer, mayReturnTo, type ReturnRules } from "./return-address.js";
import { SCOPES } from "./scope.js";
import { approvalHtml, geminiContinueHtml, pageLocale, type ApprovalPage } from "./sign-in-page.js";
import { ACCESS_SECONDS, newToken, SignInStore, type Approval, type IssuedTokens } from "./sign-in-store.js";

/**
 * How a chat app gets in. The MCP SDK speaks OAuth with the app and checks its PKCE proof; this decides who is let in.
 * The app sends the owner's browser to Ferry's page, the owner enters the owner token there, and the browser goes back
 * to the app with a code that the app changes into tokens.
 *
 * The page needs no value against forged forms: a form without the owner token does nothing. It also keeps working when
 * Ferry was started again in the meantime.
 */
export interface SignInOptions {
  stateDir: string;
  /** The address of Ferry's MCP endpoint, as apps know it. */
  serverUrl: URL;
  returnRules: ReturnRules;
  /** Hears of every attempt with an owner token, but not the token. */
  onAttempt?: (attempt: Attempt) => void;
}

export interface Attempt {
  outcome: "approved" | "wrong-token" | "paused";
  address: string;
  app: App;
}

export interface SignIn extends OAuthServerProvider {
  /** To be called before the SDK looks at a request: adds what it does not know yet and what is fine. */
  welcome: (appId: string, returnTo: string) => void;
  close: () => void;
}

const CODE_MS = 5 * 60_000;
const WRONG_TOKENS = 5;
const PAUSE_MS = 15 * 60_000;
const OWN_APP_ID = /^ferry-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
/** One app connects many Google accounts, but not without end. */
const GEMINI_ACCOUNTS = 1_000;
/** Meta's Muse does not say which server it wants. This address is its own, so it can only mean this one. */
const NAMES_NO_SERVER = "https://agent.meta.ai/api/hatch/oauth/callback";

export function ownerSignIn({ stateDir, serverUrl, returnRules, onAttempt }: SignInOptions): SignIn {
  const store = new SignInStore(stateDir);
  const approved = new ShortMemory<Approval & { returnTo: string; challenge: string }>(CODE_MS);
  const wrongTokens = new ShortMemory<number>(PAUSE_MS);

  function mustBeThisServer(address: URL | undefined): asserts address is URL {
    if (address && checkResourceAllowed({ requestedResource: address, configuredResource: serverUrl })) return;
    throw new InvalidTargetError("The app has to ask for the resource " + serverUrl.href);
  }

  function mustBeKnown(scopes: readonly string[] = []): void {
    // An empty scope parameter arrives as one empty name.
    if (scopes.some((scope) => scope && !SCOPES.includes(scope))) throw new InvalidScopeError("Ferry only knows the scope " + SCOPES.join(" "));
  }

  function approvalFor(code: string, app: App) {
    const found = approved.get(code)?.value;
    if (found?.app === app.client_id) return found;
    throw new InvalidGrantError("This code is not valid, or not any more. Connect the app again.");
  }

  function answer(tokens: IssuedTokens | undefined): OAuthTokens {
    if (!tokens) throw new InvalidGrantError("The owner's approval has ended. Connect the app again.");
    return { access_token: tokens.access, refresh_token: tokens.renewal, token_type: "bearer", expires_in: ACCESS_SECONDS, scope: SCOPES.join(" ") };
  }

  return {
    clientsStore: {
      getClient: (id) => store.app(id),
      registerClient: (request) => {
        const refused = request.redirect_uris.find((address) => !mayReturnTo(address, returnRules));
        if (refused !== undefined || request.redirect_uris.length === 0) {
          throw new CustomOAuthError("invalid_redirect_uri", "This Ferry does not send anyone to " + (refused ?? "an app without a return address"));
        }
        const app: App = { ...request, client_id: "ferry-" + randomUUID() };
        store.atOnce(() => store.saveApp(app));
        return app;
      },
    },

    welcome(appId, returnTo) {
      if (store.app(appId)?.redirect_uris.includes(returnTo)) return;
      store.atOnce(() => {
        const app = store.app(appId);
        if (app) {
          if (isSameGeminiApp(app, returnTo)) store.saveApp({ ...app, redirect_uris: [...app.redirect_uris, returnTo] });
        } else if (OWN_APP_ID.test(appId) && mayReturnTo(returnTo, { hosts: returnRules.hosts })) {
          // The app still has the id Ferry gave it, but Ferry's data was deleted since. The name it had is gone too.
          store.saveApp({ client_id: appId, client_name: new URL(returnTo).host, redirect_uris: [returnTo], token_endpoint_auth_method: "none" });
        }
      });
    },

    async authorize(app, { redirectUri: returnTo, codeChallenge: challenge, state, scopes, resource }, res) {
      const server = resource ?? (returnTo === NAMES_NO_SERVER ? serverUrl : undefined);
      mustBeThisServer(server);
      mustBeKnown(scopes);

      const { req } = res;
      const sent = (req.method === "POST" ? req.body : req.query) as Record<string, unknown>;
      const languages = typeof sent.ui_locales === "string" ? sent.ui_locales : undefined;
      const locale = pageLocale(languages, req.headers["accept-language"]);
      const show = (status: number, problem?: ApprovalPage["problem"]): void => {
        res.status(status).type("html").send(approvalHtml({
          locale,
          appName: app.client_name || app.client_id,
          server: server.href,
          returnTo,
          problem,
          // The form repeats the request, because Ferry remembers nothing until the owner approves.
          request: {
            client_id: app.client_id, redirect_uri: returnTo, resource: server.href, scope: scopes?.join(" ") || undefined, state,
            response_type: "code", code_challenge: challenge, code_challenge_method: "S256", ui_locales: languages,
          },
        }));
      };
      if (req.method !== "POST" || typeof sent.owner_token !== "string") return show(200);

      const address = req.ip ?? "unknown";
      const earlier = wrongTokens.get(address);
      if (earlier && earlier.value >= WRONG_TOKENS) {
        onAttempt?.({ outcome: "paused", address, app });
        res.set("Retry-After", String(Math.ceil((earlier.until - Date.now()) / 1_000)));
        return show(429, "wait");
      }
      const owner = store.ownerWith(sent.owner_token.trim());
      if (!owner) {
        wrongTokens.set(address, (earlier?.value ?? 0) + 1);
        onAttempt?.({ outcome: "wrong-token", address, app });
        return show(401, "wrong");
      }
      wrongTokens.delete(address);
      onAttempt?.({ outcome: "approved", address, app });

      const code = newToken();
      approved.set(code, { owner, app: app.client_id, server: server.href, returnTo, challenge });
      const back = new URL(returnTo);
      back.searchParams.set("code", code);
      if (state !== undefined) back.searchParams.set("state", state);
      // Samsung's browser silently drops a redirect to Google that answers a form, so a page takes the owner there.
      if (back.origin === "https://oauth-redirect.googleusercontent.com") res.type("html").send(geminiContinueHtml(back, locale));
      else res.redirect(back.href);
    },

    challengeForAuthorizationCode: async (app, code) => approvalFor(code, app).challenge,

    async exchangeAuthorizationCode(app, code, _checkedBySdk, returnTo, resource) {
      const approval = approvalFor(code, app);
      approved.delete(code); // It is good for one try.
      if (resource) mustBeThisServer(resource);
      if (returnTo !== undefined && returnTo !== approval.returnTo) throw new InvalidGrantError("The owner approved another return address");
      return answer(store.approve(approval));
    },

    async exchangeRefreshToken(app, renewal, scopes, resource) {
      if (resource) mustBeThisServer(resource);
      mustBeKnown(scopes);
      return answer(store.renew(app.client_id, renewal));
    },

    async verifyAccessToken(token) {
      const approval = store.approvalOf(token);
      if (!approval) throw new InvalidTokenError("This access token is not valid, or not any more");
      return {
        token, clientId: approval.app, scopes: [...SCOPES], expiresAt: approval.ends, resource: new URL(approval.server), extra: { owner: approval.owner },
      };
    },

    revokeToken: async (app, { token }) => store.end(app.client_id, token),

    close: () => store.close(),
  };
}

/** Gemini registers once, and then comes with another address for each Google account. */
function isSameGeminiApp({ redirect_uris: known, token_endpoint_auth_method: method }: App, returnTo: string): boolean {
  const server = geminiServer(returnTo);
  return server !== undefined && method === "none" && known.length < GEMINI_ACCOUNTS && known.every((address) => geminiServer(address) === server);
}

/** Forgets each value after a while, and the oldest one when there are too many. */
class ShortMemory<T> {
  private readonly kept = new Map<string, { value: T; until: number }>();

  constructor(private readonly ms: number) {}

  get(key: string): { value: T; until: number } | undefined {
    const found = this.kept.get(key);
    return found && found.until > Date.now() ? found : undefined;
  }

  set(key: string, value: T): void {
    this.kept.delete(key);
    this.kept.set(key, { value, until: Date.now() + this.ms });
    for (const oldest of this.kept.keys()) {
      if (this.kept.size <= 1_000) break;
      this.kept.delete(oldest);
    }
  }

  delete(key: string): void {
    this.kept.delete(key);
  }
}
