import path from "node:path";
import { expect, it } from "vitest";
import { resolveStateDir, resolveWorkspacePath } from "./product-paths.js";

const home = path.resolve("/home/me");
const base = path.resolve("/work");

it("keeps its data in the user's folder, unless the setting says otherwise", () => {
  const usual = path.join(home, ".local", "share", "ferry-mcp");
  expect(resolveStateDir({}, home, base)).toBe(usual);
  expect(resolveStateDir({ FERRY_STATE_DIR: "  " }, home, base)).toBe(usual);
  expect(resolveStateDir({ FERRY_STATE_DIR: " ./state " }, home, base)).toBe(path.join(base, "state"));
});

it("works in the folder asked for, else the configured one, else the present one", () => {
  const env = { FERRY_WORKSPACE: "./configured" };
  expect(resolveWorkspacePath("./asked", env, base)).toBe(path.join(base, "asked"));
  expect(resolveWorkspacePath(undefined, env, base)).toBe(path.join(base, "configured"));
  expect(resolveWorkspacePath(" ", {}, base)).toBe(base);
});
