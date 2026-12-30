import path from "node:path";
import type { ProjectRegistryEntry, ToolContext } from "../types.js";
import { mergeWorkspaceScan, scanWorkspace, scanWorkspaceOptionsFromEnv, type ScanWorkspaceOptions } from "./registry.js";

type ProjectStore = Pick<ToolContext["store"], "loadProjects" | "saveProjects">;

/** Looks for projects in the workspace folder and saves what it finds. Projects elsewhere, such as worktrees, stay known. */
export async function refreshProjects(store: ProjectStore, workspaceRoot: string, wanted: Pick<ScanWorkspaceOptions, "depth" | "includeHidden"> = {}): Promise<ProjectRegistryEntry[]> {
  const defaults = scanWorkspaceOptionsFromEnv();
  const options = { depth: wanted.depth ?? defaults.depth, includeHidden: wanted.includeHidden ?? defaults.includeHidden };
  let found = await scanWorkspace(workspaceRoot, options);
  // The owner chose this folder to work in. Without any project in it, it is one itself.
  if (found.length === 0) found = await scanWorkspace(workspaceRoot, { ...options, rootIsProject: true });
  const projects = mergeWorkspaceScan(workspaceRoot, await store.loadProjects(), found, options);
  await store.saveProjects(projects);
  return projects;
}

/**
 * The projects to start with. Looking through a large folder takes a while, so projects that are already known are used
 * at once, and onRefreshed gets the new list later.
 */
export async function projectsAtStart(store: ProjectStore, workspaceRoot: string, onRefreshed: (projects: ProjectRegistryEntry[]) => void): Promise<ProjectRegistryEntry[]> {
  const known = await store.loadProjects();
  const root = path.resolve(workspaceRoot);
  const isInside = ({ root: folder }: ProjectRegistryEntry) => path.resolve(folder) === root || path.resolve(folder).startsWith(root + path.sep);
  if (!known.some(isInside)) return refreshProjects(store, workspaceRoot);
  void refreshProjects(store, workspaceRoot).then(onRefreshed, () => undefined);
  return known;
}
