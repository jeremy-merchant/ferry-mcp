import os from "node:os";
import path from "node:path";

/** A path an owner's AI may name anywhere on this computer. "~/" is the home folder, as in a shell, never a folder called "~". */
export function hostPath(root: string, requested: string): string {
  const named = /^~(?=$|[\\/])/u.test(requested) ? path.join(os.homedir(), requested.slice(1)) : requested;
  return path.resolve(path.isAbsolute(named) ? named : path.join(root, named));
}
