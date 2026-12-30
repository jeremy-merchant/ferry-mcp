import { describe, expect, it } from "vitest";
import { isLocalHttpUrl } from "./local-url.js";

describe("isLocalHttpUrl", () => {
  it.each([
    "http://localhost", "http://localhost/", "HTTP://LOCALHOST:3000/a?b#c", "https://127.0.0.1:8443/x",
    "http://[::1]/", "http://[::1]:5173/app", "http://localhost?x=1",
  ])("accepts %s", (url) => expect(isLocalHttpUrl(url)).toBe(true));

  it.each([
    "http://localhost:1@example.com/", "http://127.0.0.1:pw@example.com/", "http://localhost@example.com/",
    "http://localhost:3\\@example.com/", "http://user:pw@localhost/", "http://localhost.example.com/",
    "http://127.0.0.1.example.com/", "http://127.1/", "http://2130706433/", "http://0.0.0.0/", "http://[::]/",
    "http://localhost:99999/", " http://localhost/", "http://localhost/ x", "http://localhost\n.example.com/",
    "https://example.com/?u=http://localhost/", "file:///etc/passwd", "ws://localhost/", "localhost:3000", "",
  ])("refuses %j", (url) => expect(isLocalHttpUrl(url)).toBe(false));

  it("refuses a missing URL", () => expect(isLocalHttpUrl(undefined)).toBe(false));
});
