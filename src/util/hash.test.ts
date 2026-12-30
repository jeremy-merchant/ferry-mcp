import { describe, expect, it } from "vitest";
import { rangeHash, sha256Hex } from "./hash.js";

describe("digests", () => {
  it("are plain SHA-256, for text and for bytes", () => {
    // The digest of nothing, as every SHA-256 tool prints it.
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex(Buffer.from("한글"))).toBe(sha256Hex("한글"));
  });

  it("do not depend on how a checkout ends its lines", () => {
    expect(rangeHash("one\r\ntwo\r\n")).toBe(rangeHash("one\ntwo\n"));
    expect(rangeHash("one\ntwo")).not.toBe(rangeHash("one\ntwo\n"));
  });

});
