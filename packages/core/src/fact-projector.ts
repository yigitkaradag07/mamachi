import type { ArtifactStore, ObserverInterpretation } from "./artifact-store.ts";
import type { ControllerSnapshot, TaskRecord } from "./domain.ts";

export type TaskPhase =
  | "queued"
  | "understanding"
  | "execution"
  | "implementation"
  | "verification"
  | "awaiting_user"
  | "paused"
  | "complete"
  | "failed"
  | "cancelled";

export type ImplementationState = "pending" | "observed" | "changed" | "complete";
export type VerificationState = "not_required" | "pending" | "passed" | "failed";

export interface FactActivity {
  artifactId: string;
  kind: "tool_result" | "file_change" | "verification" | "pull_request";
  summary: string;
  successful: boolean;
  at: string;
}

export interface TaskFacts {
  taskId: string;
  phase: TaskPhase;
  progress: number;
  currentStep: string;
  implementationState: ImplementationState;
  verificationState: VerificationState;
  changedFiles: string[];
  /// Pull request URLs this run actually opened, read from evidence rather
  /// than from anything the model said.
  pullRequests: string[];
  verificationSummaries: string[];
  recentActivity: FactActivity[];
  evidenceIds: string[];
  observerInterpretation: ObserverInterpretation | null;
  groundedAt: string;
  groundedAtSeq: number;
}

export interface GroupMemberFacts {
  taskId: string;
  repositoryId: string;
  state: string;
  phase: TaskPhase;
  progress: number;
  verificationState: VerificationState;
  changedFiles: number;
  pullRequests: string[];
  currentStep: string;
}

/// Aggregate of the sibling tasks one request dispatched across several
/// repositories. Every field is derived from member facts, which are
/// themselves derived from evidence — a group never reports further along
/// than its slowest repository.
export interface GroupFacts {
  groupId: string;
  objective: string;
  taskIds: string[];
  repositories: string[];
  phase: TaskPhase;
  progress: number;
  verificationState: VerificationState;
  changedFiles: number;
  /// One entry per repository that actually opened a pull request.
  pullRequests: Array<{ repositoryId: string; url: string }>;
  completed: number;
  failed: number;
  cancelled: number;
  inFlight: number;
  members: GroupMemberFacts[];
}

export interface FactSnapshot {
  seq: number;
  activeTask: TaskFacts | null;
  tasks: TaskFacts[];
  groups: GroupFacts[];
}

/// Least-advanced-first. Terminal phases are handled separately; this order
/// only ranks phases a group can still be sitting in.
const phaseRank: Record<TaskPhase, number> = {
  queued: 0,
  understanding: 1,
  execution: 2,
  implementation: 3,
  verification: 4,
  awaiting_user: 5,
  paused: 6,
  complete: 7,
  failed: 8,
  cancelled: 9,
};

export class FactProjector {
  readonly #artifacts: ArtifactStore;

  constructor(artifacts: ArtifactStore) {
    this.#artifacts = artifacts;
  }

  project(snapshot: ControllerSnapshot): FactSnapshot {
    const tasks = snapshot.tasks.map((task) => this.projectTask(task, snapshot.seq));
    return {
      seq: snapshot.seq,
      activeTask: tasks.find((facts) => facts.taskId === snapshot.activeTaskId) ?? null,
      tasks,
      groups: this.#projectGroups(snapshot, tasks),
    };
  }

  #projectGroups(snapshot: ControllerSnapshot, tasks: readonly TaskFacts[]): GroupFacts[] {
    const factsById = new Map(tasks.map((facts) => [facts.taskId, facts]));
    const grouped = new Map<string, TaskRecord[]>();
    for (const task of snapshot.tasks) {
      const groupId = task.spec.groupId;
      if (typeof groupId !== "string" || groupId.length === 0) continue;
      const members = grouped.get(groupId);
      if (members) members.push(task);
      else grouped.set(groupId, [task]);
    }

    return [...grouped.entries()].map(([groupId, members]) => {
      const memberFacts: GroupMemberFacts[] = members.map((task) => {
        const facts = factsById.get(task.id);
        if (!facts) throw new Error(`Group ${groupId} references unprojected task ${task.id}`);
        return {
          taskId: task.id,
          repositoryId: task.repositoryId,
          state: task.state,
          phase: facts.phase,
          progress: facts.progress,
          verificationState: facts.verificationState,
          changedFiles: facts.changedFiles.length,
          pullRequests: facts.pullRequests,
          currentStep: facts.currentStep,
        };
      });
      const phases = memberFacts.map((member) => member.phase);
      const verifications = memberFacts.map((member) => member.verificationState);
      // A group is only "complete" when every repository is; a single failure
      // makes the whole group failed. Otherwise it reports the least advanced
      // member, so the aggregate never overstates progress.
      const phase: TaskPhase = phases.includes("failed")
        ? "failed"
        : phases.every((candidate) => candidate === "complete")
          ? "complete"
          : phases.every((candidate) => candidate === "complete" || candidate === "cancelled")
            ? "cancelled"
            : (phases
                .filter((candidate) => candidate !== "complete" && candidate !== "cancelled")
                .sort((left, right) => phaseRank[left] - phaseRank[right])[0] ?? "queued");
      const verificationState: VerificationState = verifications.includes("failed")
        ? "failed"
        : verifications.includes("pending")
          ? "pending"
          : verifications.includes("passed")
            ? "passed"
            : "not_required";
      const firstMember = members[0];
      return {
        groupId,
        objective: firstMember?.spec.objective ?? "",
        taskIds: memberFacts.map((member) => member.taskId),
        repositories: [...new Set(memberFacts.map((member) => member.repositoryId))],
        phase,
        progress: Math.floor(
          memberFacts.reduce((total, member) => total + member.progress, 0) / memberFacts.length,
        ),
        verificationState,
        changedFiles: memberFacts.reduce((total, member) => total + member.changedFiles, 0),
        pullRequests: memberFacts.flatMap((member) =>
          member.pullRequests.map((url) => ({ repositoryId: member.repositoryId, url })),
        ),
        completed: memberFacts.filter((member) => member.state === "completed").length,
        failed: memberFacts.filter((member) => member.state === "failed").length,
        cancelled: memberFacts.filter((member) => member.state === "cancelled").length,
        inFlight: memberFacts.filter(
          (member) => !["completed", "failed", "cancelled"].includes(member.state),
        ).length,
        members: memberFacts,
      };
    });
  }

  projectTask(task: TaskRecord, seq: number): TaskFacts {
    const evidence = this.#artifacts.listEvidenceForTask(task.id);
    const successful = evidence.filter((artifact) => artifact.successful);
    const fileChanges = successful.filter((artifact) => artifact.kind === "file_change");
    const lastFileChangeOrdinal = Math.max(0, ...fileChanges.map((artifact) => artifact.ordinal));
    const verificationAfterChange = evidence.filter(
      (artifact) => artifact.kind === "verification" && artifact.ordinal > lastFileChangeOrdinal,
    );
    const latestVerification = verificationAfterChange.at(-1);
    const changedFiles = fileChanges
      .flatMap((artifact) => {
        const paths = artifact.payload["changedFiles"];
        return Array.isArray(paths) ? paths.filter((path): path is string => typeof path === "string") : [];
      })
      .filter((path, index, paths) => paths.indexOf(path) === index);
    const latestEvidence = evidence.at(-1);
    const implementationState: ImplementationState =
      task.state === "completed"
        ? "complete"
        : fileChanges.length > 0
          ? "changed"
          : successful.length > 0
            ? "observed"
            : "pending";
    const verificationState: VerificationState =
      fileChanges.length === 0
        ? "not_required"
        : !latestVerification
          ? "pending"
          : latestVerification.successful
            ? "passed"
            : "failed";
    const runningPhase = this.#runningPhase(fileChanges.length, successful.length, verificationState);
    const phase: TaskPhase =
      task.state === "queued"
        ? "queued"
        : task.state === "awaiting_user"
          ? "awaiting_user"
          : task.state === "paused" || task.state === "pause_requested"
            ? "paused"
            : task.state === "completed"
              ? "complete"
              : task.state === "failed"
                ? "failed"
                : task.state === "cancelled"
                  ? "cancelled"
                  : runningPhase;
    const progress = this.#progress(task, runningPhase, verificationState, fileChanges.length, successful.length);
    return {
      taskId: task.id,
      phase,
      progress,
      currentStep: this.#currentStep(task, phase, latestEvidence?.summary, verificationState),
      implementationState,
      verificationState,
      changedFiles,
      pullRequests: successful
        .filter((artifact) => artifact.kind === "pull_request")
        .flatMap((artifact) => {
          const url = artifact.payload["pullRequestUrl"];
          return typeof url === "string" ? [url] : [];
        })
        .filter((url, index, urls) => urls.indexOf(url) === index),
      verificationSummaries: verificationAfterChange.slice(-5).map((artifact) => artifact.summary),
      recentActivity: evidence.slice(-8).map((artifact) => ({
        artifactId: artifact.id,
        kind: artifact.kind,
        summary: artifact.summary,
        successful: artifact.successful,
        at: artifact.createdAt,
      })),
      evidenceIds: [...task.evidenceIds],
      observerInterpretation: this.#artifacts.latestObserverInterpretation(task.id),
      groundedAt: latestEvidence?.createdAt ?? task.updatedAt,
      groundedAtSeq: seq,
    };
  }

  #runningPhase(
    fileChangeCount: number,
    successfulEvidenceCount: number,
    verificationState: VerificationState,
  ): TaskPhase {
    if (fileChangeCount > 0 && verificationState !== "pending") return "verification";
    if (fileChangeCount > 0) return "implementation";
    if (successfulEvidenceCount > 0) return "execution";
    return "understanding";
  }

  #progress(
    task: TaskRecord,
    runningPhase: TaskPhase,
    verificationState: VerificationState,
    fileChangeCount: number,
    successfulEvidenceCount: number,
  ): number {
    if (task.state === "queued") return 0;
    if (task.state === "completed") return 100;
    if (task.state === "failed" || task.state === "cancelled") return 100;
    let progress =
      runningPhase === "understanding"
        ? 15
        : runningPhase === "execution"
          ? 35
          : runningPhase === "implementation"
            ? 65
            : verificationState === "passed"
              ? 90
              : 75;
    if (fileChangeCount === 0 && successfulEvidenceCount > 2) progress = 50;
    if (task.state === "awaiting_user" || task.state === "paused" || task.state === "pause_requested") {
      progress = Math.max(10, progress);
    }
    return progress;
  }

  #currentStep(
    task: TaskRecord,
    phase: TaskPhase,
    latestEvidenceSummary: string | undefined,
    verificationState: VerificationState,
  ): string {
    if (phase === "queued") return "Waiting in the task queue";
    if (phase === "awaiting_user") {
      return task.workspaceConflict
        ? `Waiting to reconcile user changes in ${task.workspaceConflict.paths.join(", ")}`
        : "Waiting for a user decision";
    }
    if (phase === "paused") return "Paused at a safe boundary";
    if (phase === "complete") return task.terminalSummary ?? "Completed with grounded evidence";
    if (phase === "failed") return task.terminalSummary ?? "Task failed";
    if (phase === "cancelled") return task.terminalSummary ?? "Task cancelled";
    if (verificationState === "failed") return "Fixing a failed verification";
    if (verificationState === "passed") return "Verification passed; preparing the result";
    return latestEvidenceSummary ?? "Understanding the task and repository";
  }
}
