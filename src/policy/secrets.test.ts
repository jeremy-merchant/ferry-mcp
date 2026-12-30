import path from "node:path";
import { describe, expect, it } from "vitest";
import { isSecretPath, redact } from "./secrets.js";

describe("files that hold secrets", () => {
  it.each([
    ".env", ".env.local", ".ENV", ".npmrc", "server.pem", "private.key", "cert.p12", "cert.pfx", "release.keystore", "id_rsa", "id_rsa.pub",
    "api-token.txt", "client_secret.json", "Credentials.csv", ".aws/config", ".ssh/known_hosts", ".config/gcloud/properties", "notes/.ssh/a/b.txt",
  ])("knows %s", (name) => {
    expect(isSecretPath(path.join("/home/me/project", name))).toBe(true);
  });

  it.each(["index.ts", "README.md", "environment.ts", ".envrc", "keyboard.ts", "src/pem.ts", "aws/config.ts", "monkey.json"])("does not mistake %s for one", (name) => {
    expect(isSecretPath(path.join("/home/me/project", name))).toBe(false);
  });
});

/** Written in two parts, so that no scanner mistakes this file for a leak. */
const made = (...parts: string[]) => parts.join("");

describe("hiding secrets in text", () => {
  it.each([
    ["an AWS key id", made("AKIA", "QWERTYUIOPASDFGH")],
    ["an AWS secret", made("aws_secret_", "access_key = ", "abcdEFGHijklMNOPqrstUVWXyz0123456789+/ab")],
    ["a Google key", made("AIza", "SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q")],
    ["a GitHub token", made("ghp_", "abcdefghijklmnopqrstuvwxyz0123456789")],
    ["a database address", made("DATABASE_URL=", "postgres://me:hunter22@db.example/app")],
    ["a password in an address", made("redis://user:", "hunter22", "@cache.example:6379")],
    ["a bearer token", made("Authorization: Bearer ", "abc.def-ghi_jkl")],
    ["a named password", made("password: ", "correct-horse")],
    ["a named key", made("API_KEY=", "0123456789")],
    ["a private key", made("-----BEGIN RSA PRIVATE", " KEY-----\nabc\ndef\n-----END RSA PRIVATE", " KEY-----")],
    ["a random token without a name", made("Zk3Qp9", "Xv7Lm2Rt8Wy4Bn6Hc1Jd5Fs0Ga")],
  ])("hides %s", (_what, secret) => {
    const hidden = redact(`before ${secret} after`);
    expect(hidden).toContain("[REDACTED]");
    expect(hidden).toMatch(/^before [\s\S]* after$/u);
    for (const part of secret.split(/[\s:=@/]+/u).filter((piece) => /\d/u.test(piece) && piece.length > 9)) expect(hidden).not.toContain(part);
    for (const word of ["hunter22", "correct-horse", "abc.def-ghi_jkl"]) expect(hidden).not.toContain(word);
  });

  it("keeps enough to see what was hidden", () => {
    expect(redact(made("password: ", "correct-horse"))).toBe("password: [REDACTED]");
    expect(redact(made("postgres://me:", "hunter22", "@db.example/app"))).toBe("postgres://me:[REDACTED]@db.example/app");
  });

  it.each([
    "The quick brown fox jumps over the lazy dog.",
    "const total = items.reduce((sum, item) => sum + item.price, 0);",
    "src/components/navigation/PrimaryNavigationMenuButton.tsx",
    "https://example.com/docs/getting-started?tab=install",
    "thisisaverylongwordwithoutanynumbersorcapitals",
    "password: short",
  ])("leaves ordinary text alone: %s", (text) => {
    expect(redact(text)).toBe(text);
  });

  it("finds a token in the middle of a very long text", () => {
    const token = made("Zk3Qp9", "Xv7Lm2Rt8Wy4Bn6Hc1Jd5Fs0Ga");
    for (const before of [64 * 1024 - 10, 64 * 1024, 200_000]) {
      const text = "word ".repeat(before / 5) + " " + token + " " + "more ".repeat(20_000);
      expect(redact(text)).not.toContain(token);
    }
  });
});
