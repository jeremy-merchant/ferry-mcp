import { describe, expect, it } from "vitest";

import { classifyExplicitProjectPath } from "./explicit-path.js";

describe("explicit project path recovery", () => {
  it("allows a trusted-owner Windows junction whose real path escapes the registry root", () => {
    expect(classifyExplicitProjectPath({
      workspaceRoot: "C:\\Code",
      realWorkspaceRoot: "C:\\Code",
      requestedPath: "C:\\Code\\_d_project\\nalang",
      realPath: "D:\\project\\nalang",
      trustedOwner: true,
      platform: "win32",
    })).toEqual({
      allowed: true,
      accessMode: "explicit-owner-path",
      requestedAbsolute: true,
      lexicalInsideWorkspace: true,
      realInsideWorkspace: false,
      junctionResolvedOutsideWorkspace: true,
      reason: "trusted-owner-explicit-absolute",
    });
  });

  it("keeps the same junction escape denied for non-trusted callers", () => {
    expect(classifyExplicitProjectPath({
      workspaceRoot: "C:\\Code",
      realWorkspaceRoot: "C:\\Code",
      requestedPath: "C:\\Code\\_d_project\\nalang",
      realPath: "D:\\project\\nalang",
      trustedOwner: false,
      platform: "win32",
    })).toMatchObject({ allowed: false, accessMode: "denied", junctionResolvedOutsideWorkspace: true });
  });

  it("allows a trusted owner to name the exact D drive project directly", () => {
    expect(classifyExplicitProjectPath({
      workspaceRoot: "C:\\Code",
      realWorkspaceRoot: "C:\\Code",
      requestedPath: "D:\\project\\nalang",
      realPath: "D:\\project\\nalang",
      trustedOwner: true,
      platform: "win32",
    })).toMatchObject({
      allowed: true,
      accessMode: "explicit-owner-path",
      requestedAbsolute: true,
      lexicalInsideWorkspace: false,
      realInsideWorkspace: false,
    });
  });

  it("never grants the trusted-owner external fallback to a relative path", () => {
    expect(classifyExplicitProjectPath({
      workspaceRoot: "C:\\Code",
      realWorkspaceRoot: "C:\\Code",
      requestedPath: "..\\..\\project\\nalang",
      realPath: "D:\\project\\nalang",
      trustedOwner: true,
      platform: "win32",
    })).toMatchObject({ allowed: false, accessMode: "denied", reason: "relative-path" });
  });

  it("uses case-insensitive containment on Windows", () => {
    expect(classifyExplicitProjectPath({
      workspaceRoot: "C:\\CODE",
      realWorkspaceRoot: "C:\\CODE",
      requestedPath: "c:\\code\\Nalang",
      realPath: "c:\\code\\Nalang",
      trustedOwner: false,
      platform: "win32",
    })).toMatchObject({ allowed: true, accessMode: "workspace", realInsideWorkspace: true });
  });

  it("continues to reject a POSIX realpath escape for a non-trusted caller", () => {
    expect(classifyExplicitProjectPath({
      workspaceRoot: "/workspace",
      realWorkspaceRoot: "/workspace",
      requestedPath: "/workspace/link/project",
      realPath: "/external/project",
      trustedOwner: false,
      platform: "linux",
    })).toMatchObject({ allowed: false, accessMode: "denied", junctionResolvedOutsideWorkspace: true });
  });
});
