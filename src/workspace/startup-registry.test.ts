import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ProjectRegistryEntry } from "../types.js";
import { projectsAtStart } from "./startup-registry.js";

let root: string;
let saved: ProjectRegistryEntry[];
const store = {
  loadProjects: async () => structuredClone(saved),
  saveProjects: async (projects: ProjectRegistryEntry[]) => { saved = structuredClone(projects); },
};
const names = (projects: ProjectRegistryEntry[]) => projects.map(({ name }) => name).sort();

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ferry-startup-")));
  saved = [];
});
afterEach(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

async function addProject(...folder: string[]): Promise<void> {
  await fs.mkdir(path.join(root, ...folder), { recursive: true });
  await fs.writeFile(path.join(root, ...folder, "package.json"), "{}");
}

it("finds the projects of a new workspace before it starts", async () => {
  await addProject("one");
  await addProject("two");
  expect(names(await projectsAtStart(store, root, () => undefined))).toEqual(["one", "two"]);
  expect(names(saved)).toEqual(["one", "two"]);
});

it("starts with the known projects and finds new ones meanwhile", async () => {
  await addProject("one");
  await projectsAtStart(store, root, () => undefined);
  await addProject("two");
  let first: string[] = [];
  const later = await new Promise<ProjectRegistryEntry[]>((done) => { void projectsAtStart(store, root, done).then((known) => { first = names(known); }); });
  expect(first).toEqual(["one"]);
  expect(names(later)).toEqual(["one", "two"]);
});

it("keeps projects of another workspace, and does not mistake them for this one's", async () => {
  await addProject("here", "app");
  await addProject("here-too", "other");
  await projectsAtStart(store, path.join(root, "here-too"), () => undefined);
  expect(names(await projectsAtStart(store, path.join(root, "here"), () => undefined))).toEqual(["app", "other"]);
});

it("takes a plain folder as one project", async () => {
  await fs.writeFile(path.join(root, "notes.txt"), "hello");
  const [only, ...others] = await projectsAtStart(store, root, () => undefined);
  expect(only).toMatchObject({ root });
  expect(others).toEqual([]);
});
