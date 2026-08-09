import { Database } from "bun:sqlite";
import { realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { migrateStorage } from "./storage-schema.ts";

/// One repository the daemon is allowed to work in.
///
/// `path` is the identity. It is the canonicalized absolute directory, and it
/// is exactly the string a `TaskSpec.repositoryId` carries — so a task can
/// never name a directory the user did not deliberately register. Multiple
/// repositories may be registered at once; which one is *focused* only decides
/// the default for surfaces that do not name a repository explicitly.
export interface WorkspaceRecord {
  path: string;
  name: string;
  addedAt: string;
  focusedAt: string | null;
  /// Pinned workspaces were added deliberately and come back on the next
  /// launch. Unpinned ones were adopted from an editor window that happened to
  /// take focus; they work identically for this session but are not persisted,
  /// so merely opening a repository never grows the registry forever.
  pinned: boolean;
}

export interface WorkspaceAddOptions {
  pinned?: boolean;
}

export interface WorkspaceRegistryOptions {
  initialWorkspaces?: readonly string[];
  now?: () => string;
}

interface ProjectRow {
  id: string;
  display_name: string;
  created_at: string;
  focused_at: string | null;
}

/// Resolves a caller-supplied directory to the canonical identity used
/// everywhere else. Symlink aliases (`/tmp` vs `/private/tmp` on macOS) must
/// collapse here, or the same repository would register twice under two names.
export function canonicalWorkspacePath(candidate: unknown): string {
  if (typeof candidate !== "string" || candidate.trim().length === 0) {
    throw new Error("A workspace path must be a non-empty string");
  }
  let path: string;
  try {
    path = realpathSync(resolve(candidate));
  } catch {
    throw new Error(`Workspace ${candidate} does not exist`);
  }
  if (!statSync(path).isDirectory()) throw new Error(`Workspace ${candidate} is not a directory`);
  return path;
}

/// Is `candidate` inside `workspace` (or the workspace itself)?
export function isInsideWorkspace(workspace: string, candidate: string): boolean {
  const relation = relative(workspace, candidate);
  if (relation === "") return true;
  return !(relation === ".." || relation.startsWith(`..${sep}`) || isAbsolute(relation));
}

export class WorkspaceRegistry {
  readonly #db: Database;
  readonly #now: () => string;
  readonly #records = new Map<string, WorkspaceRecord>();
  #focused: string;

  constructor(databasePath: string, options: WorkspaceRegistryOptions = {}) {
    this.#db = new Database(databasePath);
    migrateStorage(this.#db);
    this.#now = options.now ?? (() => new Date().toISOString());

    for (const row of this.#db
      .query<ProjectRow, []>(
        `SELECT id, display_name, created_at, focused_at FROM projects
         WHERE registered = 1 ORDER BY created_at, id`,
      )
      .all()) {
      // A registered directory can vanish between launches (unmounted volume,
      // deleted checkout). Skip it instead of failing daemon boot; the row
      // survives, so the workspace returns when the directory does.
      try {
        if (!statSync(row.id).isDirectory()) continue;
      } catch {
        continue;
      }
      this.#records.set(row.id, {
        path: row.id,
        name: row.display_name,
        addedAt: row.created_at,
        focusedAt: row.focused_at,
        pinned: true,
      });
    }

    for (const candidate of options.initialWorkspaces ?? []) this.add(candidate);
    // The registry is never empty: every boundary check below reads from it,
    // and an empty registry would reject every task.
    if (this.#records.size === 0) this.add(process.cwd());

    const mostRecentlyFocused = [...this.#records.values()]
      .filter((record) => record.focusedAt !== null)
      .sort((left, right) => (left.focusedAt ?? "").localeCompare(right.focusedAt ?? ""))
      .at(-1);
    const first = [...this.#records.keys()][0];
    if (!first) throw new Error("Workspace registry failed to establish a workspace");
    this.#focused = mostRecentlyFocused?.path ?? first;
  }

  list(): WorkspaceRecord[] {
    return [...this.#records.values()].map((record) => ({ ...record }));
  }

  paths(): string[] {
    return [...this.#records.keys()];
  }

  has(path: string): boolean {
    return this.#records.has(path);
  }

  get(path: string): WorkspaceRecord | undefined {
    const record = this.#records.get(path);
    return record ? { ...record } : undefined;
  }

  focused(): WorkspaceRecord {
    const record = this.#records.get(this.#focused);
    if (!record) throw new Error("Workspace registry lost its focused workspace");
    return { ...record };
  }

  /// Canonicalizes `candidate` and returns the registered record for it, or
  /// undefined when that directory is not registered. Callers use this instead
  /// of a raw string comparison so a symlinked path still resolves.
  resolve(candidate: unknown): WorkspaceRecord | undefined {
    let path: string;
    try {
      path = canonicalWorkspacePath(candidate);
    } catch {
      return undefined;
    }
    return this.get(path);
  }

  /// The registered workspace that contains `absolutePath`, preferring the
  /// deepest match so a repository nested inside another one wins.
  owning(absolutePath: string): WorkspaceRecord | undefined {
    let best: WorkspaceRecord | undefined;
    for (const record of this.#records.values()) {
      if (!isInsideWorkspace(record.path, absolutePath)) continue;
      if (!best || record.path.length > best.path.length) best = record;
    }
    return best ? { ...best } : undefined;
  }

  add(candidate: unknown, options: WorkspaceAddOptions = {}): WorkspaceRecord {
    const path = canonicalWorkspacePath(candidate);
    const pinned = options.pinned ?? true;
    const now = this.#now();
    const existing = this.#records.get(path);
    if (existing) {
      // Adopting a workspace and later pinning it is an upgrade, never a
      // downgrade: an editor taking focus must not unpin a repository the
      // user deliberately added.
      if (pinned && !existing.pinned) {
        existing.pinned = true;
        this.#persist(existing, now);
      }
      return { ...existing };
    }
    const record: WorkspaceRecord = {
      path,
      name: basename(path) || path,
      addedAt: now,
      focusedAt: null,
      pinned,
    };
    if (pinned) this.#persist(record, now);
    this.#records.set(path, record);
    return { ...record };
  }

  #persist(record: WorkspaceRecord, now: string): void {
    this.#db
      .query(
        `INSERT INTO projects(id, workspace_identity, display_name, created_at, updated_at, registered, focused_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(id) DO UPDATE SET
           registered = 1,
           display_name = excluded.display_name,
           updated_at = excluded.updated_at`,
      )
      .run(record.path, record.path, record.name, record.addedAt, now, record.focusedAt);
  }

  /// Deregisters a workspace. The `projects` row is kept and only flagged
  /// unregistered: `memories.project_id` cascades on delete, so removing the
  /// row would silently destroy that repository's memories.
  remove(candidate: unknown): WorkspaceRecord {
    const path = canonicalWorkspacePath(candidate);
    const record = this.#records.get(path);
    if (!record) throw new Error(`Workspace ${path} is not registered`);
    if (this.#records.size === 1) throw new Error("The last registered workspace cannot be removed");
    this.#records.delete(path);
    if (record.pinned) {
      this.#db
        .query("UPDATE projects SET registered = 0, updated_at = ? WHERE id = ?")
        .run(this.#now(), path);
    }
    if (this.#focused === path) {
      const next = [...this.#records.keys()][0];
      if (!next) throw new Error("Workspace registry emptied itself");
      this.focus(next);
    }
    return { ...record };
  }

  focus(candidate: unknown): WorkspaceRecord {
    const path = canonicalWorkspacePath(candidate);
    const record = this.#records.get(path);
    if (!record) throw new Error(`Workspace ${path} is not registered`);
    const now = this.#now();
    record.focusedAt = now;
    this.#focused = path;
    if (record.pinned) {
      this.#db.query("UPDATE projects SET focused_at = ?, updated_at = ? WHERE id = ?").run(now, now, path);
    }
    return { ...record };
  }

  close(): void {
    this.#db.close();
  }
}
