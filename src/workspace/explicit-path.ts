import path from "node:path";

export type ExplicitProjectAccessMode = "workspace" | "explicit-owner-path" | "denied";

export interface ExplicitProjectPathInput {
  workspaceRoot: string;
  realWorkspaceRoot: string;
  requestedPath: string;
  realPath: string;
  trustedOwner: boolean;
  platform?: NodeJS.Platform;
}

export interface ExplicitProjectPathDecision {
  allowed: boolean;
  accessMode: ExplicitProjectAccessMode;
  requestedAbsolute: boolean;
  lexicalInsideWorkspace: boolean;
  realInsideWorkspace: boolean;
  junctionResolvedOutsideWorkspace: boolean;
  reason: "inside-workspace" | "trusted-owner-explicit-absolute" | "relative-path" | "outside-workspace";
}

function platformPath(platform: NodeJS.Platform): typeof path.posix | typeof path.win32 {
  return platform === "win32" ? path.win32 : path.posix;
}

function normalizeForCompare(value: string, platform: NodeJS.Platform): string {
  const api = platformPath(platform);
  const normalized = api.normalize(value);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isWithin(root: string, target: string, platform: NodeJS.Platform): boolean {
  const api = platformPath(platform);
  const normalizedRoot = normalizeForCompare(root, platform);
  const normalizedTarget = normalizeForCompare(target, platform);
  const relative = api.relative(normalizedRoot, normalizedTarget);
  return relative === ""
    || (relative !== ".." && !relative.startsWith(`..${api.sep}`) && !api.isAbsolute(relative));
}

export function classifyExplicitProjectPath(input: ExplicitProjectPathInput): ExplicitProjectPathDecision {
  const platform = input.platform ?? process.platform;
  const api = platformPath(platform);
  const requestedAbsolute = api.isAbsolute(input.requestedPath);
  const lexicalInsideWorkspace = requestedAbsolute
    && isWithin(input.workspaceRoot, input.requestedPath, platform);
  const realInsideWorkspace = isWithin(input.realWorkspaceRoot, input.realPath, platform);
  const junctionResolvedOutsideWorkspace = lexicalInsideWorkspace && !realInsideWorkspace;

  if (realInsideWorkspace) {
    return {
      allowed: true,
      accessMode: "workspace",
      requestedAbsolute,
      lexicalInsideWorkspace,
      realInsideWorkspace,
      junctionResolvedOutsideWorkspace,
      reason: "inside-workspace",
    };
  }
  if (!requestedAbsolute) {
    return {
      allowed: false,
      accessMode: "denied",
      requestedAbsolute,
      lexicalInsideWorkspace,
      realInsideWorkspace,
      junctionResolvedOutsideWorkspace,
      reason: "relative-path",
    };
  }
  if (input.trustedOwner) {
    return {
      allowed: true,
      accessMode: "explicit-owner-path",
      requestedAbsolute,
      lexicalInsideWorkspace,
      realInsideWorkspace,
      junctionResolvedOutsideWorkspace,
      reason: "trusted-owner-explicit-absolute",
    };
  }
  return {
    allowed: false,
    accessMode: "denied",
    requestedAbsolute,
    lexicalInsideWorkspace,
    realInsideWorkspace,
    junctionResolvedOutsideWorkspace,
    reason: "outside-workspace",
  };
}
