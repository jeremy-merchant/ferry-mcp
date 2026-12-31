import path from "node:path";

/** How answers name a file of a project: from the project's folder on, and with "/" on Windows too, as Git does. */
export function projectPath(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}
