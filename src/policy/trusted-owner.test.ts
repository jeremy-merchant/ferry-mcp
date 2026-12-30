import { describe, expect, it } from "vitest";
import { isTrustedOwnerRemote } from "./trusted-owner.js";

describe("isTrustedOwnerRemote", () => {
  it("requires both the remote transport and the explicit trusted-owner policy", () => {
    expect(isTrustedOwnerRemote(true, { FERRY_REMOTE_POLICY: "trusted-owner" })).toBe(true);
    expect(isTrustedOwnerRemote(true, { FERRY_REMOTE_POLICY: "TRUSTED-OWNER" })).toBe(true);
    expect(isTrustedOwnerRemote(false, { FERRY_REMOTE_POLICY: "trusted-owner" })).toBe(false);
    expect(isTrustedOwnerRemote(true, {})).toBe(false);
  });
});
