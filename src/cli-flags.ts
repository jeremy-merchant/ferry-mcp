/** Reads the command line. Kept free of other modules, because cli.ts loads it before it knows what is needed. */

export type Flags = Record<string, string | boolean>;

export interface CommandLine {
  command: string | undefined;
  /** Words after the command that belong to no flag. */
  words: string[];
  flags: Flags;
}

/** Understands "--name value", "--name=value" and "--name" alone, which means yes. */
export function parseCommandLine(argv: readonly string[]): CommandLine {
  const words: string[] = [];
  const flags: Flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index]!;
    if (word === "-h") {
      flags.help = true;
      continue;
    }
    if (!word.startsWith("--")) {
      words.push(word);
      continue;
    }
    const equals = word.indexOf("=");
    const following = argv[index + 1];
    if (equals > 0) {
      flags[word.slice(2, equals)] = word.slice(equals + 1);
    } else if (following !== undefined && !following.startsWith("--") && following !== "-h") {
      flags[word.slice(2)] = following;
      index += 1;
    } else {
      flags[word.slice(2)] = true;
    }
  }
  // A flag in front can take the command as its value, so the command has to come first.
  const command = argv[0]?.startsWith("-") ? undefined : words.shift();
  return { command, words, flags };
}

/** A flag's text. Undefined when the flag is missing or has no value. */
export function textFlag(flags: Flags, name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

/** A flag's number. A word in its place is an error, so that a limit never gets lost by a typing mistake. */
export function numberFlag(flags: Flags, name: string): number | undefined {
  if (flags[name] === undefined) return undefined;
  const value = Number(textFlag(flags, name)?.trim() || Number.NaN);
  if (!Number.isFinite(value)) throw new Error(`--${name} needs a number`);
  return value;
}
