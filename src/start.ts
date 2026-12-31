import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { Resolver } from "node:dns/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { homedir } from "node:os";
import { hasOwnerToken, renewOwnerToken } from "./auth/sign-in-store.js";
import { numberFlag, textFlag, type Flags } from "./cli-flags.js";
import { resolveStateDir, resolveWorkspacePath } from "./product-paths.js";

/**
 * "ferry start" gets this computer ready for a chat app in one step: it makes the owner token, opens a Cloudflare tunnel
 * if a public address is wanted, and says where to connect. The server then runs in the same process.
 */
type Print = (line: string) => void;

const TUNNEL_ATTEMPTS = 3;
const TUNNEL_WAIT_MS = 40_000;
const PUBLIC_WAIT_MS = 60_000;
const QUICK_ADDRESS = /https:\/\/[a-z0-9]+(?:-[a-z0-9]+)+\.trycloudflare\.com/u;
const CLOUDFLARED_SECRETS = ["CLOUDFLARED_TUNNEL_TOKEN", "TUNNEL_TOKEN", "TUNNEL_TOKEN_FILE"];

/** Prepares everything around the server and returns the flags to serve with. */
export async function prepareStart(flags: Flags, print: Print = console.log): Promise<Flags> {
  const env = process.env;
  const token = env.CLOUDFLARED_TUNNEL_TOKEN?.trim();
  // Commands that a chat runs inherit this environment.
  for (const name of CLOUDFLARED_SECRETS) delete env[name];

  const workspace = chooseWorkspace(flags);
  const tunnel = chooseTunnel(flags, token);
  const wanted = numberFlag(flags, "port") ?? Number(setting("PORT") ?? 7979);
  const port = await freePort(wanted, flags["allow-port-fallback"] === true);
  if (port !== wanted) print("[ferry] port fallback: " + wanted + " -> " + port);
  const stateDir = resolveStateDir();
  if (flags["rotate-owner-token"] === true || !hasOwnerToken(stateDir)) {
    print("[ferry] your owner token (shown only now, so save it in a password manager):\n\n  " + renewOwnerToken(stateDir) + "\n");
  }

  const local = "http://127.0.0.1:" + port;
  let publicUrl = local;
  if (tunnel) {
    print("[ferry] opening a public address...");
    publicUrl = await openTunnel(tunnel, local, print);
  }
  void announce(local, publicUrl, tunnel?.kind === "quick", print);

  const idleMinutes = textFlag(flags, "idle-shutdown-minutes");
  return {
    http: true, workspace, port: String(port), "public-url": publicUrl,
    ...(idleMinutes ? { "idle-shutdown-minutes": idleMinutes } : {}),
    ...(flags.trusted ? { trusted: true } : {}),
  };
}

function setting(name: string): string | undefined {
  return process.env["FERRY_" + name]?.trim() || undefined;
}

function chooseWorkspace(flags: Flags): string {
  const usual = join(homedir(), "workspace");
  const chosen = resolveWorkspacePath(textFlag(flags, "workspace"), process.env, usual);
  if (chosen === usual) mkdirSync(usual, { recursive: true });
  return chosen;
}

type Tunnel =
  | { kind: "quick" }
  | { kind: "own"; hostname: string; args: string[]; token?: string };

function chooseTunnel(flags: Flags, token: string | undefined): Tunnel | undefined {
  if (flags["no-tunnel"]) return undefined;
  const hostname = textFlag(flags, "public-hostname") ?? (setting("PUBLIC_HOSTNAME"));
  const name = process.env.CLOUDFLARED_TUNNEL_NAME?.trim();
  if (!hostname) {
    if (token || name) throw new Error("Set FERRY_PUBLIC_HOSTNAME to the address of your Cloudflare tunnel");
    return flags.tunnel ? { kind: "quick" } : undefined;
  }
  const address = "https://" + hostname.replace(/^https:\/\//iu, "").replace(/\/$/u, "");
  if (!URL.canParse(address) || new URL(address).origin !== address.toLowerCase()) {
    throw new Error("The public hostname must be a name such as ferry.example.com, not " + JSON.stringify(hostname));
  }
  const own = { kind: "own", hostname: new URL(address).hostname } as const;
  if (token) return { ...own, args: ["run"], token };
  return { ...own, args: name ? ["run", name] : ["--hostname", own.hostname] };
}

async function openTunnel(tunnel: Tunnel, local: string, print: Print): Promise<string> {
  if (tunnel.kind === "own") {
    // "tunnel run" takes its target from the tunnel's own settings.
    const target = tunnel.args[0] === "run" ? [] : ["--url", local];
    const cloudflared = startCloudflared([...tunnel.args, ...target], tunnel.token);
    keepOpen(cloudflared);
    return "https://" + tunnel.hostname;
  }
  for (let attempt = 1; ; attempt += 1) {
    const cloudflared = startCloudflared(["--url", local]);
    const address = await quickAddress(cloudflared);
    if (address) {
      keepOpen(cloudflared);
      return address;
    }
    cloudflared.process.kill();
    if (attempt === TUNNEL_ATTEMPTS) throw new Error("Cloudflare gave no public address.\n" + cloudflared.log());
    print("[ferry] retrying public tunnel (" + (attempt + 1) + "/" + TUNNEL_ATTEMPTS + ")...");
  }
}

interface Cloudflared {
  process: ChildProcess;
  /** The last lines it wrote. */
  log: () => string;
  ended: Promise<void>;
}

function startCloudflared(args: string[], token?: string): Cloudflared {
  // The token goes in the environment, because everyone on this computer can read a command line.
  const child = spawn("cloudflared", ["tunnel", "--no-autoupdate", ...args], {
    env: { ...process.env, ...(token ? { TUNNEL_TOKEN: token } : {}) }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (part: Buffer) => { output = (output + part.toString()).slice(-8_000); });
  const ended = new Promise<void>((done) => {
    child.once("close", () => done());
    child.once("error", (error: NodeJS.ErrnoException) => {
      output += error.code === "ENOENT" ? "cloudflared is not installed. Install it, or start without a tunnel." : error.message;
      done();
    });
  });
  process.once("exit", () => child.kill());
  return { process: child, log: () => output.trim().split("\n").slice(-20).join("\n"), ended };
}

async function quickAddress({ log, ended }: Cloudflared): Promise<string | undefined> {
  let running = true;
  void ended.then(() => { running = false; });
  for (const until = Date.now() + TUNNEL_WAIT_MS; running && Date.now() < until; await pause(200)) {
    const address = QUICK_ADDRESS.exec(log())?.[0];
    if (address) return address;
  }
  return undefined;
}

/** Without its tunnel the address in the chat app is dead, so a service manager or the owner should start Ferry again. */
function keepOpen({ log, ended }: Cloudflared): void {
  void ended.then(() => {
    console.error("[ferry] the public tunnel ended:\n" + log());
    process.exit(1);
  });
}

async function freePort(wanted: number, fallback: boolean): Promise<number> {
  if (!Number.isInteger(wanted) || wanted < 1 || wanted > 65535) throw new Error("--port must be a TCP port");
  for (let port = wanted; port <= Math.min(65535, wanted + (fallback ? 200 : 0)); port += 1) if (await isFree(port)) return port;
  throw new Error(fallback
    ? "Port " + wanted + " and the next 200 ports are in use."
    : "Port " + wanted + " is already in use. Stop the program that uses it, or choose another one with --port.");
}

function isFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const probe = createServer();
    probe.once("error", () => done(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => done(true)));
  });
}

/**
 * Says the address once the runtime answers, and that it works once it can be reached. Neither is given up on: a first
 * start on a new PC is slow, and Cloudflare can need many minutes until a new address of its own is known everywhere.
 */
export async function announce(local: string, publicUrl: string, temporary: boolean, print: Print, patienceMs = PUBLIC_WAIT_MS): Promise<void> {
  while (!(await answers(local))) await pause(500);
  print("[ferry] address for the chat app:");
  print("   " + publicUrl + "/mcp");
  if (publicUrl !== local) {
    print("[ferry] waiting until the address can be reached...");
    let warnAt = Date.now() + patienceMs;
    while (!(await isPublished(new URL(publicUrl).hostname)) || !(await answers(publicUrl))) {
      if (Date.now() >= warnAt) {
        print("[ferry] not yet. " + (temporary ? "A new Cloudflare address can take 10 minutes or more." : "Check that your tunnel leads to " + local + ".") + " Ferry keeps trying and tells you here.");
        warnAt = Infinity;
      }
      await pause(Math.min(patienceMs, 3_000));
    }
  }
  print("[ferry] Ferry is ready. Add the address above in the chat app and approve it with your owner token.");
  if (temporary) print("[ferry] This address changes at every start. Set FERRY_PUBLIC_HOSTNAME and your own Cloudflare tunnel to keep one.");
}

/**
 * Whether Cloudflare's own DNS knows a new address yet. If this computer's DNS were asked too early, it would remember
 * for minutes that there is no such address, and the owner's browser could not open the sign-in page.
 */
async function isPublished(hostname: string): Promise<boolean> {
  if (!hostname.endsWith(".trycloudflare.com")) return true;
  const cloudflare = new Resolver({ timeout: 3_000, tries: 1 });
  cloudflare.setServers(["1.1.1.1", "1.0.0.1"]);
  return cloudflare.resolve4(hostname).then(() => true, (error: NodeJS.ErrnoException) => error.code !== "ENOTFOUND");
}

async function answers(base: string): Promise<boolean> {
  try {
    const response = await fetch(base + "/healthz", { signal: AbortSignal.timeout(5_000), headers: { connection: "close" } });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

function pause(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}
