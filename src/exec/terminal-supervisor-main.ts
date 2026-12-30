import { parseArgs } from "node:util";
import { startTerminalSupervisor } from "./terminal-supervisor.js";

/** The process that runs commands. The server starts it, and it goes on when the server ends. */
const { values } = parseArgs({ options: { "state-dir": { type: "string" } } });
if (!values["state-dir"]) throw new Error("--state-dir is required");
startTerminalSupervisor(values["state-dir"], { idleExitMs: 10 * 60_000 });
