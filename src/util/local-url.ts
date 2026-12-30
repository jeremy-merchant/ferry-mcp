const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Whether a URL opens a web server on this computer. The URL is parsed first:
 * "http://localhost:1@example.com/" starts like a local address and opens
 * example.com. Sign-in details never belong in a local address, so they are refused.
 */
export function isLocalHttpUrl(value: string | undefined): value is string {
  // Parsers drop surrounding spaces and turn "\" into "/"; other programs that receive the text may not.
  if (typeof value !== "string" || !/^https?:\/\/[^\s\\]+$/iu.test(value)) return false;
  try {
    const url = new URL(value);
    // Shorthand such as 127.1 parses to 127.0.0.1; only the plain spellings are accepted.
    const written = /^https?:\/\/([^/?#]*)/iu.exec(value)![1]!.toLowerCase();
    return LOOPBACK_HOSTS.has(url.hostname) && url.username === "" && url.password === ""
      && LOOPBACK_HOSTS.has(written.replace(/:\d*$/u, ""));
  } catch {
    return false;
  }
}
