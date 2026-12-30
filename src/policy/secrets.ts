import path from "node:path";

const MASK = "[REDACTED]";

const PRIVATE_DIRECTORIES = new Set([".aws", ".ssh", "gcloud"]);
const PRIVATE_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx", ".keystore"]);

/** Judges by name alone, so a path is refused however it was reached. */
export function isSecretPath(abs: string): boolean {
  const segments = path.normalize(abs).toLowerCase().split(path.sep);
  if (segments.some((segment) => PRIVATE_DIRECTORIES.has(segment))) return true;
  const name = path.basename(abs).toLowerCase();
  return (
    name === ".npmrc" ||
    name === ".env" ||
    name.startsWith(".env.") ||
    name.startsWith("id_rsa") ||
    PRIVATE_EXTENSIONS.has(path.extname(name)) ||
    /token|secret|credential/.test(name)
  );
}

/** Applied in order; each keeps enough context to show what was hidden. */
const KNOWN_SECRETS: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z]+ )*PRIVATE KEY-----/g, MASK],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, MASK],
  [/(\baws_secret_access_key\s*[=:]\s*["']?)[A-Za-z0-9/+=]{40,}/gi, "$1" + MASK],
  [/\bAIza[0-9A-Za-z_-]{35,}/g, MASK],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, MASK],
  [/(\bDATABASE_URL\s*=\s*)\S+/gi, "$1" + MASK],
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@]+@/gi, "$1" + MASK + "@"],
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{10,}/gi, "$1" + MASK],
  [/(\b(?:api[_-]?key|(?:access|auth)[_-]?token|secret|password|passwd|pwd)\s*[=:]\s*["']?)[A-Za-z0-9._~+/=-]{8,}/gi, "$1" + MASK],
];

/** Masks secrets in text that leaves the machine. */
export function redact(text: string): string {
  return maskOpaqueTokens(KNOWN_SECRETS.reduce((masked, [pattern, replacement]) => masked.replace(pattern, replacement), text));
}

const OPAQUE_TOKEN = /\b[A-Za-z0-9+/_-]{32,}={0,2}\b/g;
const WINDOW = 64 * 1024;
const LONGEST_SPLIT_TOKEN = 512;

/** Catches random-looking tokens that no named rule covers. */
function maskOpaqueTokens(text: string): string {
  const mask = (token: string): string => (looksRandom(token) ? MASK : token);
  if (text.length <= WINDOW) return text.replace(OPAQUE_TOKEN, mask);
  // Very large inputs overflow the regex engine's stack, so go window by
  // window and end each one after a token rather than inside it.
  const pieces: string[] = [];
  for (let start = 0; start < text.length; ) {
    let end = Math.min(start + WINDOW, text.length);
    if (end < text.length) {
      for (const token of text.slice(start, end + LONGEST_SPLIT_TOKEN).matchAll(OPAQUE_TOKEN)) {
        const tokenEnd = start + token.index + token[0].length;
        if (start + token.index < end && tokenEnd > end) end = tokenEnd;
      }
    }
    pieces.push(text.slice(start, end).replace(OPAQUE_TOKEN, mask));
    start = end;
  }
  return pieces.join("");
}

/** Words use one kind of character and random tokens mix them. Mixed case alone also describes a file path. */
function looksRandom(token: string): boolean {
  const lower = /[a-z]/.test(token);
  const upper = /[A-Z]/.test(token);
  if (/[0-9]/.test(token)) return lower || upper;
  return lower && upper && !token.includes("/");
}
