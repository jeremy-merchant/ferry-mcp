import os from "node:os";
import path from "node:path";

function configuredPath(value: string | undefined, baseDir: string): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? path.resolve(baseDir, trimmed) : undefined;
}

/** Where Ferry keeps its data: sign-ins, the audit log and what undo needs. */
export function resolveStateDir(environment: NodeJS.ProcessEnv = process.env, homeDir = os.homedir(), baseDir = process.cwd()): string {
  return configuredPath(environment.FERRY_STATE_DIR, baseDir) ?? path.join(homeDir, ".local", "share", "ferry-mcp");
}

/** The folder with the owner's projects: the one asked for, else the configured one, else the present one. */
export function resolveWorkspacePath(explicitWorkspace: string | undefined, environment: NodeJS.ProcessEnv = process.env, baseDir = process.cwd()): string {
  return configuredPath(explicitWorkspace, baseDir) ?? configuredPath(environment.FERRY_WORKSPACE, baseDir) ?? path.resolve(baseDir);
}
