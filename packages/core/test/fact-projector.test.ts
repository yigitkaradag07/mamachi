import { describe, expect, test } from "bun:test";
import { ArtifactStore, type ToolEvidenceInput } from "../src/artifact-store.ts";
import { TaskController } from "../src/controller.ts";
import type { ControllerSnapshot, TaskRecord } from "../src/domain.ts";
import { EventStore } from "../src/event-store.ts";
import { FactProjector } from "../src/fact-projector.ts";

const repository = "/tmp/mamachi-fact-projector";

describe("FactProjector", () => {
  test("derives exact phase, files, and verification separately from observer interpretation", () => {
    const events = new EventStore();
    const artifacts = new ArtifactStore();
    try {
      const controller = new TaskController(events, {
        validateEvidence: (taskId, runId, evidenceIds) =>
          artifacts.validateCompletion(taskId, runId, evidenceIds),
      });
      const submitted = controller.handle({
        id: Bun.randomUUIDv7(),
        type: "task.submit",
        actor: "voice",
        expectedRevision: null,
        payload: {
          repositoryId: repository,
          objective: "Change and verify behavior",
          acceptanceCriteria: ["The check passes"],
          constraints: [],
          attachmentIds: [],
          codingProfileId: null,
        },
      });
      if (submitted.status !== "accepted" || !submitted.taskId) throw new Error("Task submission failed");
      const taskId = submitted.taskId;
      const runId = controller.snapshot().tasks[0]?.activeRunId;
      if (!runId) throw new Error("Task has no active run");
      const projector = new FactProjector(artifacts);
      const evidenceIds: string[] = [];
      const record = (input: Omit<ToolEvidenceInput, "taskId" | "runId" | "repository">): void => {
        const artifact = artifacts.recordToolEvidence({ taskId, runId, repository, ...input });
        evidenceIds.push(artifact.id);
        const result = controller.recordArtifact(artifact.id, taskId, artifact);
        if (result.status !== "accepted") throw new Error("Artifact projection failed");
      };

      expect(projector.project(controller.snapshot()).activeTask).toMatchObject({
        phase: "understanding",
        progress: 15,
        implementationState: "pending",
        verificationState: "not_required",
      });

      record({
        toolCallId: "read-1",
        toolName: "read",
        input: { path: "src/feature.ts" },
        result: { text: "source" },
        isError: false,
      });
      expect(projector.project(controller.snapshot()).activeTask).toMatchObject({
        phase: "execution",
        progress: 35,
        implementationState: "observed",
      });

      record({
        toolCallId: "write-1",
        toolName: "write",
        input: { path: "src/feature.ts", content: "export const enabled = true;" },
        result: { status: "ok" },
        isError: false,
      });
      expect(projector.project(controller.snapshot()).activeTask).toMatchObject({
        phase: "implementation",
        progress: 65,
        changedFiles: ["src/feature.ts"],
        verificationState: "pending",
      });

      record({
        toolCallId: "test-1",
        toolName: "bash",
        input: { command: "bun test src/feature.test.ts" },
        result: { exitCode: 1 },
        isError: true,
      });
      expect(projector.project(controller.snapshot()).activeTask).toMatchObject({
        phase: "verification",
        progress: 75,
        currentStep: "Fixing a failed verification",
        verificationState: "failed",
      });

      record({
        toolCallId: "test-2",
        toolName: "bash",
        input: { command: "bun test src/feature.test.ts" },
        result: { exitCode: 0, stdout: "1 pass" },
        isError: false,
      });
      artifacts.recordObserverInterpretation({
        taskId,
        runId,
        summary: "The change might still be risky.",
        risks: ["Interpretation only"],
        nextStep: "Review the evidence",
        model: "observer/mock",
      });
      const verifiedFacts = projector.project(controller.snapshot()).activeTask;
      expect(verifiedFacts).toMatchObject({
        phase: "verification",
        progress: 90,
        verificationState: "passed",
        observerInterpretation: {
          summary: "The change might still be risky.",
          model: "observer/mock",
        },
      });

      const completion = controller.completeTask(
        Bun.randomUUIDv7(),
        taskId,
        "Behavior changed and verification passed",
        evidenceIds,
      );
      expect(completion.status).toBe("accepted");
      expect(projector.project(controller.snapshot()).tasks[0]).toMatchObject({
        phase: "complete",
        progress: 100,
        implementationState: "complete",
        verificationState: "passed",
        changedFiles: ["src/feature.ts"],
      });
    } finally {
      artifacts.close();
      events.close();
    }
  });
});

function groupedTask(overrides: Partial<TaskRecord>): TaskRecord {
  return {
    id: "task",
    repositoryId: repository,
    laneId: repository,
    state: "running",
    spec: {
      repositoryId: repository,
      objective: "Bump the shared logging dependency",
      acceptanceCriteria: ["The existing test suite passes"],
      constraints: [],
      attachmentIds: [],
      codingProfileId: null,
      groupId: "group-1",
    },
    revision: 1,
    activeRunId: null,
    runIds: [],
    evidenceIds: [],
    createdAt: "2026-08-09T00:00:00.000Z",
    updatedAt: "2026-08-09T00:00:00.000Z",
    terminalSummary: null,
    workspaceConflict: null,
    pendingQuestion: null,
    specHistory: [{ revision: 1, objective: "Bump the shared logging dependency", revisedAt: "2026-08-09T00:00:00.000Z" }],
    ...overrides,
  };
}

function groupSnapshot(tasks: TaskRecord[]): ControllerSnapshot {
  return { seq: 1, activeTaskId: null, activeTasks: [], queue: [], tasks, runs: [], confirmations: [], questions: [] };
}

describe("FactProjector multi-repository groups", () => {
  test("a group never reports further along than its slowest repository", () => {
    const artifacts = new ArtifactStore();
    try {
      const projector = new FactProjector(artifacts);
      const groups = projector.project(
        groupSnapshot([
          groupedTask({ id: "task-api", repositoryId: "/api", state: "completed" }),
          groupedTask({ id: "task-web", repositoryId: "/web", state: "running" }),
          groupedTask({ id: "task-cli", repositoryId: "/cli", state: "queued" }),
        ]),
      ).groups;

      expect(groups).toHaveLength(1);
      const group = groups[0];
      // Two thirds are past the queue, but the aggregate reports the least
      // advanced member so nobody hears "done" while a repository is waiting.
      expect(group).toMatchObject({
        groupId: "group-1",
        phase: "queued",
        completed: 1,
        failed: 0,
        inFlight: 2,
        verificationState: "not_required",
      });
      expect(group?.repositories).toEqual(["/api", "/web", "/cli"]);
      expect(group?.progress).toBe(Math.floor((100 + 15 + 0) / 3));
      expect(group?.members.map((member) => member.repositoryId)).toEqual(["/api", "/web", "/cli"]);
    } finally {
      artifacts.close();
    }
  });

  test("one failed repository fails the group, and only all-complete completes it", () => {
    const artifacts = new ArtifactStore();
    try {
      const projector = new FactProjector(artifacts);
      const failed = projector.project(
        groupSnapshot([
          groupedTask({ id: "task-api", repositoryId: "/api", state: "completed" }),
          groupedTask({ id: "task-web", repositoryId: "/web", state: "failed" }),
        ]),
      ).groups[0];
      expect(failed).toMatchObject({ phase: "failed", completed: 1, failed: 1, inFlight: 0 });

      const complete = projector.project(
        groupSnapshot([
          groupedTask({ id: "task-api", repositoryId: "/api", state: "completed" }),
          groupedTask({ id: "task-web", repositoryId: "/web", state: "completed" }),
        ]),
      ).groups[0];
      expect(complete).toMatchObject({ phase: "complete", progress: 100, inFlight: 0 });
    } finally {
      artifacts.close();
    }
  });

  test("tasks without a group id produce no group", () => {
    const artifacts = new ArtifactStore();
    try {
      const projector = new FactProjector(artifacts);
      const { groupId: _groupId, ...ungroupedSpec } = groupedTask({}).spec;
      const ungrouped = groupedTask({ id: "task-solo", spec: ungroupedSpec });
      expect(projector.project(groupSnapshot([ungrouped])).groups).toEqual([]);
    } finally {
      artifacts.close();
    }
  });
});
