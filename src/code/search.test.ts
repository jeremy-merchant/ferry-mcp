import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode } from "../types.js";
import { codeSearch } from "./search.js";

describe("searching a project", () => {
  let root: string;

  beforeEach(async () => { root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ferry-search-"))); });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

    it("stops ripgrep before it finishes emitting matches beyond the global cap", async () => {
      if (process.platform === "win32") return;
      const bin = path.join(root, "bin");
      const completed = path.join(root, "completed");
      await fs.mkdir(bin);
      await fs.writeFile(
        path.join(bin, "rg"),
        `#!/bin/sh
  i=1
  while [ "$i" -le 50000 ]; do
    printf '%s\\n' '{"type":"match","data":{"path":{"text":"file.ts"},"lines":{"text":"needle\\n"},"line_number":1}}'
    i=$((i + 1))
  done
  touch ${JSON.stringify(completed)}
  `,
        { mode: 0o755 },
      );
      const originalPath = process.env.PATH;
      process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
      try {
        const result = await codeSearch(root, "needle", undefined, 2);
        expect(result.matches).toHaveLength(2);
        expect(existsSync(completed)).toBe(false);
      } finally {
        process.env.PATH = originalPath;
      }
    });

    it("bounds a stuck ripgrep child and returns a typed timeout", async () => {
      if (process.platform === "win32") return;
      const bin = path.join(root, "bin");
      await fs.mkdir(bin);
      await fs.writeFile(path.join(bin, "rg"), "#!/bin/sh\nwhile :; do :; done\n", { mode: 0o755 });
      const originalPath = process.env.PATH;
      process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
      try {
        await expect(codeSearch(root, "needle", undefined, 2, 100)).rejects.toMatchObject({ code: "TIMEOUT" });
      } finally {
        process.env.PATH = originalPath;
      }
    });

    it("kills an active ripgrep child when the request is cancelled", async () => {
      if (process.platform === "win32") return;
      const bin = path.join(root, "bin");
      await fs.mkdir(bin);
      await fs.writeFile(path.join(bin, "rg"), "#!/bin/sh\nwhile :; do :; done\n", { mode: 0o755 });
      const originalPath = process.env.PATH;
      process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
      const controller = new AbortController();
      try {
        const search = codeSearch(root, "needle", undefined, 2, 1_000, controller.signal);
        setImmediate(() => controller.abort());
        await expect(search).rejects.toMatchObject({ code: "CANCELLED" });
      } finally {
        process.env.PATH = originalPath;
      }
    });

  describe.each([["with ripgrep", undefined], ["without any search program", "/nonexistent"]])("%s", (_name, searchPath) => {
    beforeEach(async () => {
      if (searchPath) vi.stubEnv("PATH", searchPath);
      for (const [name, text] of Object.entries({
        "src/a.ts": "const first = 1;\nconst needle = 2;\n",
        "src/b.ts": "use(needle);\nneedle += 1;\n",
        "node_modules/pkg/index.js": "needle",
        "dist/a.js": "needle",
        ".git/config": "needle",
        ".env": "needle",
      })) {
        await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
        await fs.writeFile(path.join(root, name), text);
      }
    });
    const found = async (query: string, maxResults?: number) =>
      (await codeSearch(root, query, undefined, maxResults)).matches.map(({ path: file, line }) => `${file}:${line}`).sort();

    it("finds the lines of the project's own code", async () => {
      expect(await found("needle")).toEqual(["src/a.ts:2", "src/b.ts:1", "src/b.ts:2"]);
      expect((await codeSearch(root, "needle")).matches.find((match) => match.path === "src/a.ts")).toMatchObject({ snippet: "const needle = 2;" });
      expect(await found("not in here")).toEqual([]);
      expect(await found("")).toEqual([]);
    });

    it("stops at the number of results asked for", async () => {
      expect(await found("needle", 2)).toHaveLength(2);
    });
  });

});
