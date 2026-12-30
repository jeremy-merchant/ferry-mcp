import { isIP } from "node:net";

/**
 * Where the browser may go after the owner approved an app. Whoever answers there receives the code that opens this
 * computer, so Ferry refuses an app with any other address when it registers.
 */
export interface ReturnRules {
  hosts: readonly string[];
  /** Also takes sites that are not on the list. The owner still has to approve each app. */
  anySite?: boolean;
}

/** A program on this computer listens on a port of its own, usually without a certificate. */
const THIS_COMPUTER = ["localhost", "127.0.0.1", "[::1]"];

export function mayReturnTo(address: string, { hosts, anySite = false }: ReturnRules): boolean {
  if (!URL.canParse(address)) return false;
  const { protocol, hostname, username, password, hash } = new URL(address);
  if (username + password + hash !== "") return false;
  if (THIS_COMPUTER.includes(hostname)) return protocol === "http:" || protocol === "https:";
  return protocol === "https:" && (hosts.includes(hostname) || (anySite && isSiteName(hostname)));
}

const isSiteName = (hostname: string): boolean => /^[a-z0-9.-]+$/u.test(hostname) && isIP(hostname) === 0;

const GEMINI = /^https:\/\/oauth-redirect\.googleusercontent\.com\/r\/user_bound_custom-mcp-\d{8,30}-([a-z0-9-]+(?:_[a-z0-9-]+)+)$/u;

/**
 * Google gives every account that connects Gemini an address of its own. Its end names the Ferry it is for, with "_" for
 * each dot. Returns that end, or nothing for any other address.
 */
export function geminiServer(address: string): string | undefined {
  return GEMINI.exec(address)?.[1];
}
