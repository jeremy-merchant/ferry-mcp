import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { announce } from "./start.js";
import { VERSION } from "./version.js";

const undo: Array<() => void> = [];
let home: string;

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "ferry-start-"));
  // Not every user folder has an English name.
  home = join(dir, "홍길동");
  mkdirSync(join(home, "workspace"), { recursive: true });
  undo.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
});
afterEach(() => { for (const step of undo.splice(0).reverse()) step(); });

interface Running {
  child: ChildProcess;
  output: () => string;
  until: (pattern: RegExp) => Promise<RegExpExecArray>;
  ended: Promise<number | null>;
}

function ferry(args: string[], env: NodeJS.ProcessEnv = {}): Running {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:FERRY|CLOUDFLARED|TUNNEL)_/u.test(name)));
  const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", ...args],
    { env: { ...inherited, HOME: home, USERPROFILE: home, FERRY_STATE_DIR: join(home, "state"), ...env }, stdio: ["pipe", "pipe", "pipe"] });
  undo.push(() => { child.kill("SIGKILL"); });
  let output = "";
  child.stdout.on("data", (part) => { output += part; });
  child.stderr.on("data", (part) => { output += part; });
  const ended = new Promise<number | null>((done) => child.on("exit", done));
  const until = async (pattern: RegExp) => {
    for (let i = 0; i < 300 && !pattern.test(output); i += 1) await new Promise((done) => setTimeout(done, 100));
    expect(output).toMatch(pattern);
    return pattern.exec(output)!;
  };
  return { child, output: () => output, until, ended };
}

/** Holds a port until the test ends. */
async function busyPort(): Promise<number> {
  const taken = createServer();
  undo.push(() => taken.close());
  return await new Promise((done) => taken.listen(0, "127.0.0.1", () => done((taken.address() as { port: number }).port)));
}

async function freePort(): Promise<number> {
  const probe = createServer();
  const port = await new Promise<number>((done) => probe.listen(0, "127.0.0.1", () => done((probe.address() as { port: number }).port)));
  await new Promise((done) => probe.close(done));
  return port;
}

const READY = /\[ferry\] address for the chat app:\n {3}(\S+)\/mcp/u;

describe("ferry start", () => {
  it("makes an owner token once, and runs beside a busy port", async () => {
    const port = await busyPort();
    const first = ferry(["start", "--port", String(port), "--allow-port-fallback"]);
    const url = (await first.until(READY))[1]!;
    const moved = Number(/^\[ferry\] port fallback: \d+ -> (\d+)$/mu.exec(first.output())![1]);
    expect(moved).toBeGreaterThan(port);
    expect(url).toBe("http://127.0.0.1:" + moved);
    expect(await (await fetch(url + "/healthz")).json()).toEqual({ ok: true, name: "ferry", version: VERSION });
    expect(first.output()).toMatch(/your owner token.*\n\n {2}\S{32,}\n/u);
    first.child.kill("SIGTERM");
    await first.ended;

    const second = ferry(["start", "--port", String(await freePort())]);
    await second.until(READY);
    expect(second.output()).not.toContain("shown only now");
  }, 60_000);

  it("explains what is wrong before anything runs", async () => {
    const taken = await busyPort();
    for (const [args, env, message] of [
      [["--port", String(taken)], {}, "is already in use"],
      [["--port", "x"], {}, "--port needs a number"],
      [[], { CLOUDFLARED_TUNNEL_TOKEN: "secret" }, "Set FERRY_PUBLIC_HOSTNAME"],
      [["--public-hostname", "example.com/path"], {}, "must be a name such as"],
    ] as Array<[string[], NodeJS.ProcessEnv, string]>) {
      const failed = ferry(["start", ...args], env);
      expect(await failed.ended, failed.output()).toBe(1);
      expect(failed.output()).toContain(message);
    }
    expect(existsSync(join(home, "state"))).toBe(false);
  }, 60_000);
});

describe("the other commands", () => {
  it("start says when the public address works, however long that takes", async () => {
    const [local, publicPort] = [createHttpServer((_request, response) => response.end("ok")), await freePort()];
    await new Promise<void>((done) => local.listen(0, "127.0.0.1", done));
    undo.push(() => local.close());
    const lines: string[] = [];
    const done = announce("http://127.0.0.1:" + (local.address() as { port: number }).port, "http://127.0.0.1:" + publicPort, true, (line) => lines.push(line), 100);
    await new Promise((later) => setTimeout(later, 600));
    expect(lines.filter((line) => line.includes("10 minutes"))).toHaveLength(1);
    expect(lines.join()).not.toContain("Ferry is ready");
    const reachable = createHttpServer((_request, response) => response.end("ok")).listen(publicPort, "127.0.0.1");
    undo.push(() => reachable.close());
    await done;
    expect(lines.join()).toContain("Ferry is ready");
  });

  it("say what they did", async () => {
    const run = async (...args: string[]) => {
      const command = ferry(args);
      return { code: await command.ended, output: command.output() };
    };
    expect(await run("--version")).toEqual({ code: 0, output: VERSION + "\n" });
    expect(await run("nonsense")).toMatchObject({ code: 1, output: expect.stringContaining("usage:") });
    expect(await run("serve", "--http")).toMatchObject({ code: 1, output: expect.stringContaining("owner-token --new") });
    expect((await run("owner-token", "--new")).output).toMatch(/shown only now:\n\n {2}\S{32,}\n/u);
    expect((await run("doctor")).output).toMatch(/owner token: +set/u);
    expect(await run("log", "--limit", "x")).toMatchObject({ code: 1, output: expect.stringContaining("--limit") });
  }, 60_000);
});

describe.skipIf(process.platform === "win32")("ferry start with a tunnel", () => {
  /** Puts a cloudflared in front of the real one that records how it was started. */
  function cloudflared(script: string): NodeJS.ProcessEnv {
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "cloudflared"), "#!/bin/sh\necho \"$* token=$TUNNEL_TOKEN\" >> \"$HOME/calls\"\necho $$ > \"$HOME/pid\"\n" + script);
    chmodSync(join(bin, "cloudflared"), 0o755);
    return { PATH: bin + delimiter + process.env.PATH };
  }
  const calls = () => readFileSync(join(home, "calls"), "utf8").trim().split("\n");
  const cloudflaredRuns = () => {
    try { process.kill(Number(readFileSync(join(home, "pid"), "utf8")), 0); return true; } catch { return false; }
  };

  it("takes the public address Cloudflare gives, and closes the tunnel at the end", async () => {
    const port = await freePort();
    // The first try gets no address.
    const env = cloudflared('[ -e "$HOME/tried" ] || { touch "$HOME/tried"; echo "failed to request quick Tunnel" >&2; exit 1; }\necho "|  https://two-words-here.trycloudflare.com  |" >&2\nexec sleep 60\n');
    const app = ferry(["start", "--tunnel", "--port", String(port)], env);
    expect((await app.until(READY))[1]).toBe("https://two-words-here.trycloudflare.com");
    expect(app.output()).toContain("[ferry] retrying public tunnel (2/3)...");
    expect(calls()).toEqual(Array(2).fill("tunnel --no-autoupdate --url http://127.0.0.1:" + port + " token="));
    // Chat apps read this to find out where to sign in.
    const resource = await (await fetch("http://127.0.0.1:" + port + "/.well-known/oauth-protected-resource/mcp")).json() as { resource: string };
    expect(resource.resource).toBe("https://two-words-here.trycloudflare.com/mcp");
    app.child.kill("SIGTERM");
    expect(await app.ended).toBe(143);
    await new Promise((done) => setTimeout(done, 300));
    expect(cloudflaredRuns()).toBe(false);
  }, 60_000);

  it("runs the owner's own tunnel without showing its token, and stops when that tunnel stops", async () => {
    const port = await freePort();
    const env = cloudflared("sleep 6\necho \"tunnel credentials revoked\" >&2\nexit 1\n");
    const app = ferry(["start", "--port", String(port)], { ...env, FERRY_PUBLIC_HOSTNAME: "ferry.example.invalid", CLOUDFLARED_TUNNEL_TOKEN: "top-secret" });
    expect((await app.until(READY))[1]).toBe("https://ferry.example.invalid");
    expect(calls()).toEqual(["tunnel --no-autoupdate run token=top-secret"]);
    expect(await app.ended).toBe(1);
    expect(app.output()).toContain("tunnel credentials revoked");
    expect(app.output()).not.toContain("top-secret");
  }, 60_000);
});
