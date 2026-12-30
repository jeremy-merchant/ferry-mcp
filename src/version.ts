import { readFileSync } from "node:fs";

/** The version in package.json, both from the source and from the built files. */
export const VERSION: string = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
