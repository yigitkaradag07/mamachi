import type { ActionResult, DomainEvent } from "@mamachi/protocol";
import {
  ExternalCliRunner,
  type ExternalCliRunnerOptions,
} from "./external-cli-runner.ts";
import {
  defaultRuntimeSettings,
  type CodingBackend,
  type RuntimeSettings,
} from "./model-router.ts";
import { OmpRunner, type OmpRunnerOptions } from "./omp-runner.ts";
import { WorkspaceGuard, type EditorDocumentState } from "./workspace-guard.ts";

interface CodingBackendRunner {
  configure(settings: RuntimeSettings): void;
  updateEditorState(state: EditorDocumentState): void;
  askCoder(taskId: string, question: string): Promise<boolean>;
  steer(taskId: string, clarification: string): Promise<boolean>;
  followUp(taskId: string, addition: string): Promise<boolean>;
  handleEvents(events: readonly DomainEvent[]): void;
  dispose(): Promise<void>;
}

export interface CodingRunnerOptions
  extends Omit<OmpRunnerOptions, "onSessionBound" | "runtimeSettings" | "workspaceGuard"> {
  onSessionBound?: (
    taskId: string,
    runId: string,
    backend: CodingBackend,
    sessionId: string,
    sessionFile: string | null,
  ) => Promise<ActionResult>;
  runtimeSettings?: RuntimeSettings;
  codexExecutable?: string;
  claudeExecutable?: string;
}

/// One execution lane: its own `WorkspaceGuard` and its own backend runners.
/// The guard is per lane because it fingerprints a whole working tree and
/// tracks who wrote what — two lanes sharing one guard would attribute each
/// other's edits and raise phantom conflicts.
interface Lane {
  guard: WorkspaceGuard;
  runners: Partial<Record<CodingBackend, CodingBackendRunner>>;
  activeBackend: CodingBackend | null;
}

export class CodingRunner {
  readonly #options: CodingRunnerOptions;
  readonly #lanes = new Map<string, Lane>();
  #runtimeSettings: RuntimeSettings;
  #editorStates: EditorDocumentState[] = [];

  constructor(options: CodingRunnerOptions) {
    this.#options = options;
    this.#runtimeSettings = options.runtimeSettings ?? defaultRuntimeSettings;
  }

  configure(settings: RuntimeSettings): void {
    this.#runtimeSettings = settings;
    for (const lane of this.#lanes.values()) {
      for (const runner of Object.values(lane.runners)) runner.configure(settings);
    }
  }

  updateEditorState(state: EditorDocumentState): void {
    // Editor state arrives before a lane may exist, and a lane created later
    // still needs it, so keep the latest per document and replay on creation.
    this.#editorStates = [
      ...this.#editorStates.filter((candidate) => candidate.path !== state.path),
      state,
    ];
    for (const lane of this.#lanes.values()) {
      lane.guard.updateEditorState(state);
      for (const runner of Object.values(lane.runners)) runner.updateEditorState(state);
    }
  }

  async askCoder(taskId: string, question: string): Promise<boolean> {
    const runner = this.#activeRunnerFor(taskId);
    return runner ? runner.askCoder(taskId, question) : false;
  }

  async steer(taskId: string, clarification: string): Promise<boolean> {
    const runner = this.#activeRunnerFor(taskId);
    return runner ? runner.steer(taskId, clarification) : false;
  }

  async followUp(taskId: string, addition: string): Promise<boolean> {
    const runner = this.#activeRunnerFor(taskId);
    return runner ? runner.followUp(taskId, addition) : false;
  }

  handleEvents(events: readonly DomainEvent[]): void {
    for (const event of events) {
      if (!event.taskId) continue;
      const task = this.#options.getTask(event.taskId);
      if (!task) continue;
      const lane = this.#lane(task.laneId);
      if (event.type === "task.started" || event.type === "task.resumed") {
        // A task pinned to a persisted session resumes on that backend; a
        // fresh one takes the configured backend. A task never migrates.
        lane.activeBackend = task.codingSession?.backend ?? this.#runtimeSettings.codingBackend;
      }
      if (!lane.activeBackend) continue;
      this.#runner(lane, lane.activeBackend).handleEvents([event]);
    }
  }

  async dispose(): Promise<void> {
    const runners = [...this.#lanes.values()].flatMap((lane) => Object.values(lane.runners));
    await Promise.all(runners.map((runner) => runner.dispose()));
    this.#lanes.clear();
  }

  #activeRunnerFor(taskId: string): CodingBackendRunner | null {
    const task = this.#options.getTask(taskId);
    if (!task) return null;
    const lane = this.#lanes.get(task.laneId);
    if (!lane?.activeBackend) return null;
    return this.#runner(lane, lane.activeBackend);
  }

  #lane(laneId: string): Lane {
    const existing = this.#lanes.get(laneId);
    if (existing) return existing;
    const guard = new WorkspaceGuard();
    for (const state of this.#editorStates) guard.updateEditorState(state);
    const lane: Lane = { guard, runners: {}, activeBackend: null };
    this.#lanes.set(laneId, lane);
    return lane;
  }

  /// Backend runners are built per lane, on first use. `#backendRunner` keeps
  /// the `Record<CodingBackend, …>` exhaustiveness that makes adding a backend
  /// a compile error until every branch exists.
  #runner(lane: Lane, backend: CodingBackend): CodingBackendRunner {
    const existing = lane.runners[backend];
    if (existing) return existing;
    const runner = this.#backendRunner(backend, lane.guard);
    for (const state of this.#editorStates) runner.updateEditorState(state);
    lane.runners[backend] = runner;
    return runner;
  }

  #backendRunner(backend: CodingBackend, workspaceGuard: WorkspaceGuard): CodingBackendRunner {
    const options = this.#options;
    const shared = {
      getTask: options.getTask,
      ...(options.getArtifacts ? { getArtifacts: options.getArtifacts } : {}),
      emit: options.emit,
      onSafePause: options.onSafePause,
      onAuthorizeTool: options.onAuthorizeTool,
      onWorkspaceConflict: options.onWorkspaceConflict,
      onRecordEvidence: options.onRecordEvidence,
      onComplete: options.onComplete,
      onFail: options.onFail,
      onNeedInput: options.onNeedInput,
      ...(options.onSessionBound ? { onSessionBound: options.onSessionBound } : {}),
      runtimeSettings: this.#runtimeSettings,
      workspaceGuard,
    };
    const factories: Record<CodingBackend, () => CodingBackendRunner> = {
      omp: () =>
        new OmpRunner({
          ...shared,
          ...(options.authStorage ? { authStorage: options.authStorage } : {}),
          ...(options.createSession ? { createSession: options.createSession } : {}),
          ...(options.openSession ? { openSession: options.openSession } : {}),
        }),
      codex: () =>
        new ExternalCliRunner({
          ...(shared as Omit<ExternalCliRunnerOptions, "backend" | "executable">),
          backend: "codex",
          ...(options.codexExecutable ? { executable: options.codexExecutable } : {}),
        }),
      claude: () =>
        new ExternalCliRunner({
          ...(shared as Omit<ExternalCliRunnerOptions, "backend" | "executable">),
          backend: "claude",
          ...(options.claudeExecutable ? { executable: options.claudeExecutable } : {}),
        }),
    };
    return factories[backend]();
  }
}
