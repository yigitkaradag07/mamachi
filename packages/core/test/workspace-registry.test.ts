import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "../src/memory-store.ts";
import { WorkspaceRegistry, canonicalWorkspacePath, isInsideWorkspace } from "../src/workspace-registry.ts";

const temporaryDirectories: string[] = [];
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function workspace(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

test("registered workspaces and the focused one survive a restart", () => {
  const state = workspace("mamachi-registry-state-");
  const databasePath = join(state, "state.sqlite");
  const first = workspace("mamachi-registry-first-");
  const second = workspace("mamachi-registry-second-");

  const registry = new WorkspaceRegistry(databasePath, { initialWorkspaces: [first] });
  registry.add(second);
  registry.focus(second);
  expect(registry.paths()).toEqual([realpathSync(first), realpathSync(second)]);
  expect(registry.focused().path).toBe(realpathSync(second));
  registry.close();

  const reopened = new WorkspaceRegistry(databasePath);
  expect(reopened.paths()).toEqual([realpathSync(first), realpathSync(second)]);
  expect(reopened.focused().path).toBe(realpathSync(second));
  reopened.close();
});

test("an adopted workspace works this session but does not persist", () => {
  const state = workspace("mamachi-registry-adopt-state-");
  const databasePath = join(state, "state.sqlite");
  const pinned = workspace("mamachi-registry-adopt-pinned-");
  const adopted = workspace("mamachi-registry-adopt-transient-");

  const registry = new WorkspaceRegistry(databasePath, { initialWorkspaces: [pinned] });
  const record = registry.add(adopted, { pinned: false });
  expect(record.pinned).toBe(false);
  // Unpinned is only about persistence: it is a fully legal target now.
  expect(registry.has(realpathSync(adopted))).toBe(true);
  registry.focus(adopted);
  expect(registry.focused().path).toBe(realpathSync(adopted));
  registry.close();

  const reopened = new WorkspaceRegistry(databasePath);
  expect(reopened.paths()).toEqual([realpathSync(pinned)]);
  // Pinning an already adopted workspace is an upgrade, never a downgrade.
  expect(reopened.add(pinned, { pinned: false }).pinned).toBe(true);
  reopened.close();
});

test("symlink aliases collapse onto one identity", () => {
  const state = workspace("mamachi-registry-alias-state-");
  const directory = workspace("mamachi-registry-alias-");
  const registry = new WorkspaceRegistry(join(state, "state.sqlite"), { initialWorkspaces: [directory] });
  try {
    // On macOS `/tmp` is a symlink to `/private/tmp`; registering both spellings
    // must not produce two workspaces, or one repository would own two queues.
    const again = registry.add(realpathSync(directory));
    expect(registry.paths()).toEqual([realpathSync(directory)]);
    expect(again.path).toBe(realpathSync(directory));
    expect(registry.resolve(directory)?.path).toBe(realpathSync(directory));
    expect(registry.resolve(join(directory, "missing-child"))).toBeUndefined();
  } finally {
    registry.close();
  }
});

test("deregistering keeps the project row so repository memories survive", () => {
  const state = workspace("mamachi-registry-memory-state-");
  const databasePath = join(state, "state.sqlite");
  const kept = workspace("mamachi-registry-memory-kept-");
  const dropped = workspace("mamachi-registry-memory-dropped-");
  const droppedId = realpathSync(dropped);

  const memories = new MemoryStore(databasePath);
  const remembered = memories.remember("project", droppedId, "The deploy script lives in scripts/ship.sh");

  const registry = new WorkspaceRegistry(databasePath, { initialWorkspaces: [kept, dropped] });
  registry.focus(dropped);
  registry.remove(dropped);
  expect(registry.paths()).toEqual([realpathSync(kept)]);
  // Focus cannot dangle on a workspace that is gone.
  expect(registry.focused().path).toBe(realpathSync(kept));
  expect(() => registry.remove(kept)).toThrow("The last registered workspace cannot be removed");
  registry.close();

  expect(memories.get(remembered.id)?.fact).toBe("The deploy script lives in scripts/ship.sh");
  memories.close();

  const db = new Database(databasePath, { strict: true });
  expect(db.query<{ registered: number }, [string]>("SELECT registered FROM projects WHERE id = ?").get(droppedId))
    .toEqual({ registered: 0 });
  db.close();
});

test("a workspace whose directory disappeared is skipped instead of failing boot", () => {
  const state = workspace("mamachi-registry-missing-state-");
  const databasePath = join(state, "state.sqlite");
  const kept = workspace("mamachi-registry-missing-kept-");
  const vanishing = mkdtempSync(join(tmpdir(), "mamachi-registry-vanishing-"));

  const registry = new WorkspaceRegistry(databasePath, { initialWorkspaces: [kept, vanishing] });
  registry.close();
  rmSync(vanishing, { recursive: true, force: true });

  const reopened = new WorkspaceRegistry(databasePath);
  expect(reopened.paths()).toEqual([realpathSync(kept)]);
  reopened.close();
});

test("nested repositories resolve to the deepest owning workspace", () => {
  const state = workspace("mamachi-registry-nested-state-");
  const outer = workspace("mamachi-registry-outer-");
  const inner = mkdtempSync(join(realpathSync(outer), "inner-"));
  const registry = new WorkspaceRegistry(join(state, "state.sqlite"), { initialWorkspaces: [outer, inner] });
  try {
    expect(registry.owning(join(inner, "src", "main.ts"))?.path).toBe(realpathSync(inner));
    expect(registry.owning(join(realpathSync(outer), "README.md"))?.path).toBe(realpathSync(outer));
    expect(registry.owning(join(tmpdir(), "elsewhere.ts"))).toBeUndefined();
  } finally {
    registry.close();
  }
});

test("a file path is never accepted as a workspace", () => {
  const directory = workspace("mamachi-registry-file-");
  const file = join(directory, "notes.md");
  writeFileSync(file, "x");
  expect(() => canonicalWorkspacePath(file)).toThrow("is not a directory");
  expect(() => canonicalWorkspacePath(join(directory, "does-not-exist"))).toThrow("does not exist");
  expect(() => canonicalWorkspacePath("")).toThrow("non-empty string");
  expect(isInsideWorkspace(realpathSync(directory), join(realpathSync(directory), "a", "b"))).toBe(true);
  expect(isInsideWorkspace(realpathSync(directory), join(tmpdir(), "outside"))).toBe(false);
});
