import { expect, it } from "vitest";
import { geminiServer, mayReturnTo } from "./return-address.js";

const listed = { hosts: ["chat.example"] };

it("sends the owner only to known apps and to programs on this computer", () => {
  for (const address of ["https://chat.example/back", "https://chat.example:8443/", "http://localhost:4100/back", "http://127.0.0.1/", "http://[::1]:9/"]) {
    expect(mayReturnTo(address, listed), address).toBe(true);
  }
  for (const address of [
    "http://chat.example/back", "https://other.example/", "https://chat.example.other.example/", "https://sub.chat.example/", "https://me:pw@chat.example/",
    "https://chat.example/#part", "javascript:alert(1)", "ftp://localhost/", "not an address", "",
  ]) {
    expect(mayReturnTo(address, listed), address).toBe(false);
  }
});

it("takes every site with a name when the owner wants that", () => {
  const any = { ...listed, anySite: true };
  expect(mayReturnTo("https://other.example/back", any)).toBe(true);
  for (const address of ["http://other.example/", "https://192.0.2.7/", "https://3221225991/", "https://[2001:db8::7]/", "https://me@other.example/"]) {
    expect(mayReturnTo(address, any), address).toBe(false);
  }
});

it("reads which Ferry a Gemini address is for", () => {
  const start = "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-";
  expect(geminiServer(start + "123456789-ferry_example_com")).toBe("ferry_example_com");
  for (const address of [
    start + "123456789-ferry_example_com?next=x", start + "123456789-ferry_example_com/more", start + "123-ferry_example_com", start + "123456789-ferry",
    start.replace("https", "http") + "123456789-ferry_example_com", start.replace(".com/", ".com.other.example/") + "123456789-ferry_example_com",
  ]) {
    expect(geminiServer(address), address).toBeUndefined();
  }
});
