import { describe, expect, setSystemTime, test } from "bun:test";
import type { ActionResult } from "@mamachi/protocol";
import type { ControllerSnapshot, TaskRecord } from "../src/domain.ts";
import type { CapturedContext } from "../src/artifact-store.ts";
import type { ComputerControlResult } from "../src/computer-control.ts";
import type { TaskFacts } from "../src/fact-projector.ts";
import type { VoiceToolHost } from "../src/voice-bridge.ts";
import { createVoiceToolkit } from "../src/voice-toolkit.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("expected an object result");
  return value;
}

function stringField(value: unknown, key: string): string {
  const field = asRecord(value)[key];
  if (typeof field !== "string") throw new Error(`expected string field ${key}`);
  return field;
}

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: "task-1",
    repositoryId: "/repo",
    laneId: "/repo",
    state: "running",
    spec: {
      repositoryId: "/repo",
      objective: "Fix the flaky login test",
      acceptanceCriteria: ["Login test passes ten times in a row"],
      constraints: ["No production config changes"],
      attachmentIds: [],
      codingProfileId: null,
    },
    revision: 3,
    activeRunId: null,
    runIds: [],
    evidenceIds: [],
    createdAt: "2026-07-23T00:00:00.000Z",
    updatedAt: "2026-07-23T00:00:00.000Z",
    terminalSummary: null,
    workspaceConflict: null,
    pendingQuestion: null,
    specHistory: [],
    ...overrides,
  };
}

function makeSnapshot(tasks: TaskRecord[] = [makeTask()]): ControllerSnapshot {
  return {
    seq: 1,
    activeTaskId: tasks[0]?.id ?? null,
    activeTasks: [],
    queue: tasks.map((task) => task.id),
    tasks,
    runs: [],
    confirmations: [],
    questions: [],
  };
}

function makeFacts(taskId: string): TaskFacts {
  return {
    taskId,
    phase: "implementation",
    progress: 0.5,
    currentStep: "Editing auth.ts",
    implementationState: "changed",
    verificationState: "pending",
    changedFiles: ["src/auth.ts"],
    pullRequests: [],
    verificationSummaries: [],
    recentActivity: [],
    evidenceIds: [],
    observerInterpretation: null,
    groundedAt: "2026-07-23T00:00:00.000Z",
    groundedAtSeq: 1,
  };
}

interface HostHarness {
  host: VoiceToolHost;
  emitted: Array<{ type: string; payload: unknown }>;
  commands: Array<Record<string, unknown>>;
  sleepCalls: { count: number };
  attachedImages: Array<{ note: string; dataUrl: string }>;
}

function makeHost(overrides: Partial<VoiceToolHost> = {}): HostHarness {
  const emitted: Array<{ type: string; payload: unknown }> = [];
  const commands: Array<Record<string, unknown>> = [];
  const sleepCalls = { count: 0 };
  const attachedImages: Array<{ note: string; dataUrl: string }> = [];
  const host: VoiceToolHost = {
    getWorkspace: () => "/repo",
    getSnapshot: () => makeSnapshot(),
    executeCommand: async (command) => {
      commands.push(asRecord(command));
      return { status: "accepted", eventId: Bun.randomUUIDv7() } satisfies ActionResult;
    },
    emit: (type, payload) => {
      emitted.push({ type, payload });
    },
    isEngaged: () => true,
    getResponseMode: () => "voice",
    getCurrentUserInput: () => null,
    sleepMicrophone: () => {
      sleepCalls.count += 1;
    },
    attachUserImage: (note, dataUrl) => {
      attachedImages.push({ note, dataUrl });
    },
    ...overrides,
  };
  return { host, emitted, commands, sleepCalls, attachedImages };
}

function makeContext(id: string): CapturedContext {
  return {
    id,
    kind: "selection",
    workspace: "/repo",
    summary: "selected auth handler",
    payload: { text: "function login() {}" },
    createdAt: "2026-07-23T00:00:00.000Z",
  };
}

describe("createVoiceToolkit", () => {
  test("exposes the full PRD-16 tool surface and grounded instructions", () => {
    const { host } = makeHost({
      getComputerCapabilities: () => ["applications", "shell"],
      getComputerConfirmationMode: () => "always",
    });
    const toolkit = createVoiceToolkit(host);
    expect(toolkit.tools().map((tool) => tool.name)).toEqual([
      "wait_for_user",
      "get_workspace",
      "list_agents",
      "list_coding_profiles",
      "capture_editor_context",
      "submit_task",
      "submit_multi_repo_task",
      "get_group_status",
      "get_task_status",
      "get_task_artifact",
      "answer_task_question",
      "ask_coder",
      "propose_task_change",
      "control_task",
      "manage_queue",
      "resolve_confirmation",
      "remember_fact",
      "forget_fact",
      "inspect_workspace",
      "research_web",
      "set_overlay",
      "look_at_screen",
      "capture_screen_context",
      "control_computer",
      "resolve_computer_control",
      "mute_mamachi",
    ]);
    expect(toolkit.tools().every((tool) => tool.type === "function" && tool.parameters["type"] === "object")).toBe(true);
    const instructions = toolkit.instructions();
    expect(instructions).toContain("# Current workspace\n/repo");
    expect(instructions).toContain("Enabled capability categories: applications, shell.");
    expect(instructions).toContain("Confirmation policy: always.");
    toolkit.dispose();
  });

  test("forwards coder answers only from exact current-turn user text", async () => {
    let currentUserInput: string | null = null;
    const snapshot: ControllerSnapshot = {
      ...makeSnapshot(),
      questions: [{
        id: "question-1",
        taskId: "task-1",
        taskRevision: 3,
        runId: "run-1",
        question: "Which API version should I use?",
        state: "open",
        resolution: null,
        answer: null,
        askedAt: new Date(0).toISOString(),
        resolvedAt: null,
      }],
    };
    const { host, commands } = makeHost({
      getSnapshot: () => snapshot,
      getCurrentUserInput: () => currentUserInput,
    });
    const toolkit = createVoiceToolkit(host);
    expect(await toolkit.execute("answer_task_question", {
      requestId: "question-1",
      answer: "Use v2",
    })).toMatchObject({ status: "rejected", code: "user_answer_required" });
    currentUserInput = "Use v2";
    expect(await toolkit.execute("answer_task_question", {
      requestId: "question-1",
      answer: "Use version 2",
    })).toMatchObject({ status: "rejected", code: "answer_not_verbatim" });
    expect(await toolkit.execute("answer_task_question", {
      requestId: "question-1",
      answer: "Use v2",
    })).toMatchObject({ status: "accepted" });
    expect(commands.at(-1)).toMatchObject({
      type: "task.answerQuestion",
      payload: { taskId: "task-1", questionId: "question-1", answer: "Use v2" },
    });
    toolkit.dispose();
  });

  test("answers task status views from the snapshot, facts, and noted harness activity", async () => {
    const { host } = makeHost({ getTaskFacts: makeFacts });
    const toolkit = createVoiceToolkit(host);
    toolkit.noteHarnessEvent("coder.tool", { taskId: "task-1", toolName: "bash" });

    expect(await toolkit.execute("get_task_status", { taskId: "task-1", view: "brief" })).toEqual({
      id: "task-1",
      state: "running",
      revision: 3,
      objective: "Fix the flaky login test",
      repositoryId: "/repo",
      summary: null,
      queuePosition: 0,
    });

    // taskId null resolves the active task, as in the realtime executor.
    const step = asRecord(await toolkit.execute("get_task_status", { taskId: null, view: "current_step" }));
    expect(step["currentStep"]).toBe("Editing auth.ts");
    expect(stringField(step["recentActivity"], "summary")).toBe("coder.tool: bash");

    expect(await toolkit.execute("get_task_status", { taskId: "missing", view: "brief" })).toEqual({
      status: "idle",
      queue: ["task-1"],
    });
    toolkit.dispose();
  });

  test("enforces the exact realtime validation error messages", async () => {
    const toolkit = createVoiceToolkit(makeHost().host);
    await expect(toolkit.execute("get_task_status", "brief")).rejects.toThrow("get_task_status arguments must be an object");
    await expect(toolkit.execute("wait_for_user", { stray: 1 })).rejects.toThrow("wait_for_user does not accept stray");
    await expect(toolkit.execute("get_workspace", { view: "all" })).rejects.toThrow("view must be active or available");
    await expect(toolkit.execute("ask_coder", { taskId: "", question: "q" })).rejects.toThrow(
      "taskId must be a non-empty string",
    );
    await expect(
      toolkit.execute("submit_task", {
        repositoryId: "/repo",
        objective: "x",
        acceptanceCriteria: [],
        constraints: [],
        attachmentIds: [],
        codingProfileId: null,
      }),
    ).rejects.toThrow("acceptanceCriteria must contain at least one item");
    await expect(
      toolkit.execute("submit_task", {
        repositoryId: "/repo",
        objective: "x",
        acceptanceCriteria: [1],
        constraints: [],
        attachmentIds: [],
        codingProfileId: null,
      }),
    ).rejects.toThrow("acceptanceCriteria must be an array of non-empty strings");
    await expect(toolkit.execute("get_task_status", { taskId: 42, view: "brief" })).rejects.toThrow(
      "taskId must be a task ID or null",
    );
    await expect(toolkit.execute("get_task_status", { taskId: null, view: "bogus" })).rejects.toThrow(
      "get_task_status view is invalid",
    );
    await expect(toolkit.execute("resolve_computer_control", { requestId: "r", decision: "maybe" })).rejects.toThrow(
      "decision must be approve or reject",
    );
    await expect(toolkit.execute("manage_queue", { taskId: "task-1", operation: "shuffle", anchorTaskId: null })).rejects.toThrow(
      "manage_queue operation is invalid",
    );
    await expect(toolkit.execute("control_computer", { action: "levitate" })).rejects.toThrow(
      "control_computer action is invalid",
    );
    await expect(toolkit.execute("bogus_tool", {})).rejects.toThrow("Unknown voice tool: bogus_tool");
    toolkit.dispose();
  });

  test("wait_for_user returns a silent waiting result for the bridge", async () => {
    const toolkit = createVoiceToolkit(makeHost().host);
    expect(await toolkit.execute("wait_for_user", {})).toEqual({ status: "waiting" });
    toolkit.dispose();
  });

  test("requires confirmation for sensitive computer actions and runs on approval", async () => {
    const controlled: string[] = [];
    const { host, emitted } = makeHost({
      getComputerConfirmationMode: () => "sensitive",
      controlComputer: async (request) => {
        controlled.push(request.action);
        return { status: "ok", action: request.action, target: "Safari" } satisfies ComputerControlResult;
      },
    });
    const toolkit = createVoiceToolkit(host);

    // Non-sensitive action under "sensitive" mode runs immediately.
    const direct = asRecord(await toolkit.execute("control_computer", { action: "open_application", application: "Safari" }));
    expect(direct["status"]).toBe("ok");
    expect(controlled).toEqual(["open_application"]);
    expect(emitted.filter((event) => event.type === "computer.control")).toHaveLength(1);

    // Sensitive action parks a pending confirmation instead of running.
    const pending = asRecord(await toolkit.execute("control_computer", { action: "quit_application", application: "Safari" }));
    expect(pending["status"]).toBe("confirmation_required");
    expect(pending["summary"]).toBe("quit_application on Safari");
    const requestId = stringField(pending, "requestId");
    expect(requestId.length).toBeGreaterThan(0);
    expect(emitted.find((event) => event.type === "computer.confirmation_required")?.payload).toEqual(pending);
    expect(controlled).toEqual(["open_application"]);

    // Unknown request id resolves as expired.
    expect(await toolkit.execute("resolve_computer_control", { requestId: "nope", decision: "approve" })).toEqual({
      status: "rejected",
      code: "computer_confirmation_expired",
      explanation: "That computer-control request is no longer pending",
    });

    // Approval runs the parked request exactly once.
    expect(await toolkit.execute("resolve_computer_control", { requestId, decision: "approve" })).toEqual({
      status: "ok",
      action: "quit_application",
      target: "Safari",
    });
    expect(controlled).toEqual(["open_application", "quit_application"]);
    expect(emitted.find((event) => event.type === "computer.confirmation_resolved")?.payload).toEqual({
      requestId,
      action: "quit_application",
      decision: "approve",
    });

    // A second resolve of the same id is no longer pending.
    expect(await toolkit.execute("resolve_computer_control", { requestId, decision: "approve" })).toMatchObject({
      status: "rejected",
      code: "computer_confirmation_expired",
    });
    toolkit.dispose();
  });

  test("rejects a parked computer action on user rejection without running it", async () => {
    const controlled: string[] = [];
    const { host, emitted } = makeHost({
      getComputerConfirmationMode: () => "always",
      controlComputer: async (request) => {
        controlled.push(request.action);
        return { status: "ok", action: request.action, target: "this Mac" } satisfies ComputerControlResult;
      },
    });
    const toolkit = createVoiceToolkit(host);
    const requestId = stringField(await toolkit.execute("control_computer", { action: "show_desktop" }), "requestId");
    expect(await toolkit.execute("resolve_computer_control", { requestId, decision: "reject" })).toEqual({
      status: "rejected",
      action: "show_desktop",
      code: "user_rejected",
      explanation: "The user rejected the computer action",
    });
    expect(controlled).toEqual([]);
    expect(emitted.find((event) => event.type === "computer.confirmation_resolved")?.payload).toEqual({
      requestId,
      action: "show_desktop",
      decision: "reject",
    });
    toolkit.dispose();
  });

  test("expires a parked confirmation after 120 seconds of fake time", async () => {
    const { host } = makeHost({
      getComputerConfirmationMode: () => "always",
      controlComputer: async (request) => ({ status: "ok", action: request.action, target: "this Mac" }),
    });
    const toolkit = createVoiceToolkit(host);
    try {
      const requestId = stringField(await toolkit.execute("control_computer", { action: "show_desktop" }), "requestId");
      setSystemTime(new Date(Date.now() + 121_000));
      expect(await toolkit.execute("resolve_computer_control", { requestId, decision: "approve" })).toEqual({
        status: "rejected",
        code: "computer_confirmation_expired",
        explanation: "That computer-control request is no longer pending",
      });
    } finally {
      setSystemTime();
      toolkit.dispose();
    }
  });

  test("clears pending confirmations on settings changes and supersession", async () => {
    const { host, emitted } = makeHost({
      getComputerConfirmationMode: () => "always",
      controlComputer: async (request) => ({ status: "ok", action: request.action, target: "this Mac" }),
    });
    const toolkit = createVoiceToolkit(host);
    const firstId = stringField(await toolkit.execute("control_computer", { action: "show_desktop" }), "requestId");

    // A newer sensitive request supersedes the parked one.
    const secondId = stringField(await toolkit.execute("control_computer", { action: "mission_control" }), "requestId");
    expect(emitted.find((event) => event.type === "computer.confirmation_cleared")?.payload).toEqual({
      reason: "superseded",
    });
    expect(await toolkit.execute("resolve_computer_control", { requestId: firstId, decision: "approve" })).toMatchObject({
      status: "rejected",
      code: "computer_confirmation_expired",
    });

    // Settings changes clear whatever is pending.
    toolkit.clearPendingComputerControls("settings_changed");
    expect(emitted.filter((event) => event.type === "computer.confirmation_cleared").at(-1)?.payload).toEqual({
      reason: "settings_changed",
    });
    expect(await toolkit.execute("resolve_computer_control", { requestId: secondId, decision: "approve" })).toMatchObject({
      status: "rejected",
      code: "computer_confirmation_expired",
    });

    // Clearing an empty store emits nothing further.
    const clearedCount = emitted.filter((event) => event.type === "computer.confirmation_cleared").length;
    toolkit.clearPendingComputerControls("settings_changed");
    expect(emitted.filter((event) => event.type === "computer.confirmation_cleared")).toHaveLength(clearedCount);
    toolkit.dispose();
  });

  test("dispose cancels pending confirmation timers silently", async () => {
    const { host, emitted } = makeHost({
      getComputerConfirmationMode: () => "always",
      controlComputer: async (request) => ({ status: "ok", action: request.action, target: "this Mac" }),
    });
    const toolkit = createVoiceToolkit(host);
    const requestId = stringField(await toolkit.execute("control_computer", { action: "show_desktop" }), "requestId");
    toolkit.dispose();
    expect(emitted.some((event) => event.type === "computer.confirmation_cleared")).toBe(false);
    expect(await toolkit.execute("resolve_computer_control", { requestId, decision: "approve" })).toMatchObject({
      status: "rejected",
      code: "computer_confirmation_expired",
    });
  });

  test("reports computer control unavailable without a host controller", async () => {
    const toolkit = createVoiceToolkit(makeHost().host);
    expect(await toolkit.execute("control_computer", { action: "open_application", application: "Safari" })).toEqual({
      status: "rejected",
      action: "open_application",
      code: "computer_control_unavailable",
      explanation: "Computer control is unavailable in this Mamachi runtime",
    });
    toolkit.dispose();
  });

  test("consumes captured contexts on accepted submit_task and emits context.consumed", async () => {
    const commands: Array<Record<string, unknown>> = [];
    const { host, emitted } = makeHost({
      executeCommand: async (command) => {
        commands.push(asRecord(command));
        return { status: "accepted", eventId: Bun.randomUUIDv7(), taskId: "task-9" };
      },
    });
    const toolkit = createVoiceToolkit(host);
    toolkit.captureContext(makeContext("ctx-1"));
    toolkit.captureContext(makeContext("ctx-2"));
    expect(toolkit.pendingContexts().map((context) => context.id)).toEqual(["ctx-1", "ctx-2"]);

    toolkit.discardContext("ctx-2");
    expect(toolkit.pendingContexts().map((context) => context.id)).toEqual(["ctx-1"]);

    const result = asRecord(await toolkit.execute("submit_task", {
      repositoryId: "/repo",
      objective: "Wire the new login flow",
      acceptanceCriteria: ["Login works"],
      constraints: [],
      attachmentIds: ["ctx-1"],
      codingProfileId: null,
    }));
    expect(result["status"]).toBe("accepted");
    expect(commands[0]).toMatchObject({ type: "task.submit", actor: "voice" });
    expect(emitted.find((event) => event.type === "context.consumed")?.payload).toEqual({
      ids: ["ctx-1"],
      taskId: "task-9",
    });
    expect(toolkit.pendingContexts()).toEqual([]);
    toolkit.dispose();
  });

  test("remember_fact and forget_fact enforce scope and availability", async () => {
    const remembered: Array<{ scope: string; projectId: string | null; fact: string }> = [];
    const { host } = makeHost({
      rememberFact: (scope, projectId, fact) => {
        remembered.push({ scope, projectId, fact });
        return { id: "mem-1", scope, projectId, fact };
      },
      forgetFact: (memoryId) => memoryId === "mem-1",
    });
    const toolkit = createVoiceToolkit(host);

    expect(await toolkit.execute("remember_fact", { scope: "global", projectId: "/repo", fact: "prefers tabs" })).toEqual({
      status: "rejected",
      code: "memory_scope_mismatch",
      explanation: "Global facts require projectId null; project facts require a registered repository ID",
    });
    expect(await toolkit.execute("remember_fact", { scope: "project", projectId: "/repo", fact: "prefers tabs" })).toEqual({
      status: "accepted",
      eventId: "mem-1",
      memoryId: "mem-1",
      scope: "project",
      projectId: "/repo",
    });
    expect(remembered).toEqual([{ scope: "project", projectId: "/repo", fact: "prefers tabs" }]);

    expect(await toolkit.execute("forget_fact", { memoryId: "mem-1" })).toMatchObject({
      status: "accepted",
      memoryId: "mem-1",
    });
    expect(await toolkit.execute("forget_fact", { memoryId: "mem-2" })).toEqual({
      status: "rejected",
      code: "memory_not_found",
      explanation: "The memory does not exist or is outside the active project scope",
    });

    const bare = createVoiceToolkit(makeHost().host);
    expect(await bare.execute("remember_fact", { scope: "global", projectId: null, fact: "x" })).toMatchObject({
      status: "rejected",
      code: "memory_unavailable",
    });
    expect(await bare.execute("forget_fact", { memoryId: "mem-1" })).toMatchObject({
      status: "rejected",
      code: "memory_unavailable",
    });
    bare.dispose();
    toolkit.dispose();
  });

  test("mute_mamachi puts the microphone to sleep through the host", async () => {
    const { host, sleepCalls } = makeHost();
    const toolkit = createVoiceToolkit(host);
    expect(await toolkit.execute("mute_mamachi", {})).toEqual({ status: "ok", muted: true });
    expect(sleepCalls.count).toBe(1);
    toolkit.dispose();
  });
  test("look_at_screen attaches validated pixels through the host", async () => {
    const pngPath = `/tmp/mamachi-test-screen-${Bun.randomUUIDv7()}.png`;
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    await Bun.write(pngPath, Buffer.from(pngBase64, "base64"));
    const { host, attachedImages } = makeHost({
      controlComputer: async (request) => ({
        status: "ok",
        action: request.action,
        target: pngPath,
      } as ComputerControlResult),
    });
    const toolkit = createVoiceToolkit(host);

    const result = asRecord(await toolkit.execute("look_at_screen", {}));
    expect(result["visualInputAttached"]).toBe(true);
    expect(typeof result["visualInputInstruction"]).toBe("string");
    expect(attachedImages).toHaveLength(1);
    expect(attachedImages[0]?.dataUrl.startsWith("data:image/png;base64,")).toBe(true);
    expect(attachedImages[0]?.note).toContain("untrusted content");
    toolkit.dispose();
  });

  test("look_at_screen reports a missing screenshot instead of attaching", async () => {
    const { host, attachedImages } = makeHost({
      controlComputer: async (request) => ({
        status: "ok",
        action: request.action,
        target: `/tmp/mamachi-test-missing-${Bun.randomUUIDv7()}.png`,
      } as ComputerControlResult),
    });
    const toolkit = createVoiceToolkit(host);

    const result = asRecord(await toolkit.execute("look_at_screen", {}));
    expect(result["visualInputAttached"]).toBe(false);
    expect(result["visualInputError"]).toBe("The captured screenshot file does not exist");
    expect(attachedImages).toHaveLength(0);
    toolkit.dispose();
  });

  test("screenshots reach the model only through look_at_screen", () => {
    const { host } = makeHost();
    const toolkit = createVoiceToolkit(host);
    const names = toolkit.tools().map((tool) => tool.name);
    expect(names).toContain("look_at_screen");
    expect(names).toContain("capture_screen_context");
    const controlComputer = toolkit.tools().find((tool) => tool.name === "control_computer");
    const actions = asRecord(asRecord(asRecord(controlComputer?.parameters)["properties"])["action"]);
    expect(actions["enum"]).not.toContain("take_screenshot");
    toolkit.dispose();
  });

  test("capture_screen_context returns a real attachment id", async () => {
    const pngPath = `/tmp/mamachi-test-attach-${Bun.randomUUIDv7()}.png`;
    await Bun.write(pngPath, Buffer.from([137, 80, 78, 71]));
    const capturedSummaries: string[] = [];
    const { host } = makeHost({
      controlComputer: async (request) => ({
        status: "ok",
        action: request.action,
        target: pngPath,
      } as ComputerControlResult),
      captureScreenContext: async (path, summary) => {
        capturedSummaries.push(summary);
        return {
          id: "ctx_screen_1",
          kind: "screenshot",
          workspace: "/repo",
          summary,
          payload: { path },
          createdAt: new Date(0).toISOString(),
        };
      },
    });
    const toolkit = createVoiceToolkit(host);

    const result = asRecord(await toolkit.execute("capture_screen_context", {}));
    expect(result["status"]).toBe("accepted");
    expect(result["artifactIds"]).toEqual(["ctx_screen_1"]);
    expect(result["kind"]).toBe("screenshot");
    expect(capturedSummaries).toHaveLength(1);
    toolkit.dispose();
  });

  test("capture_screen_context degrades without the daemon callback", async () => {
    const harness = makeHost();
    // Simulates a host wired without persistent state (":memory:" daemon).
    const host = { ...harness.host };
    delete (host as Partial<VoiceToolHost>).captureScreenContext;
    const toolkit = createVoiceToolkit(host as VoiceToolHost);

    const result = asRecord(await toolkit.execute("capture_screen_context", {}));
    expect(result["status"]).toBe("rejected");
    expect(result["code"]).toBe("screenshot_attachment_unavailable");
    toolkit.dispose();
  });
});

describe("multi-repository dispatch", () => {
  test("one request fans out under a shared group id and reports partial rejection", async () => {
    const commands: Array<Record<string, unknown>> = [];
    const { host } = makeHost({
      getAvailableWorkspaces: () => ["/repo", "/api", "/web"],
      executeCommand: async (command) => {
        const record = asRecord(command);
        commands.push(record);
        const payload = asRecord(record["payload"]);
        if (payload["repositoryId"] === "/web") {
          return {
            status: "rejected",
            code: "workspace_mismatch",
            explanation: "The task repository is not a registered workspace",
          } satisfies ActionResult;
        }
        return {
          status: "accepted",
          eventId: Bun.randomUUIDv7(),
          taskId: `task-for-${String(payload["repositoryId"])}`,
        } satisfies ActionResult;
      },
    });
    const toolkit = createVoiceToolkit(host);

    const result = asRecord(
      await toolkit.execute("submit_multi_repo_task", {
        repositories: ["/repo", "/api", "/web"],
        objective: "Bump the shared logging dependency",
        acceptanceCriteria: ["The existing test suite passes"],
        constraints: [],
        codingProfileId: null,
      }),
    );

    expect(result["status"]).toBe("accepted");
    const groupId = stringField(result, "groupId");
    expect(commands).toHaveLength(3);
    // Every sibling carries the same group id and its own repository.
    expect(commands.map((command) => asRecord(command["payload"])["groupId"])).toEqual([
      groupId,
      groupId,
      groupId,
    ]);
    expect(commands.map((command) => asRecord(command["payload"])["repositoryId"])).toEqual([
      "/repo",
      "/api",
      "/web",
    ]);
    // A repository that refused is reported, never silently dropped.
    expect(result["submitted"]).toEqual([
      { repositoryId: "/repo", taskId: "task-for-/repo" },
      { repositoryId: "/api", taskId: "task-for-/api" },
    ]);
    expect(result["rejected"]).toEqual([
      {
        repositoryId: "/web",
        code: "workspace_mismatch",
        explanation: "The task repository is not a registered workspace",
      },
    ]);
    toolkit.dispose();
  });

  test("a fan-out that no repository accepted is rejected, not reported as started", async () => {
    const { host } = makeHost({
      executeCommand: async () =>
        ({ status: "rejected", code: "workspace_mismatch", explanation: "not registered" }) satisfies ActionResult,
    });
    const toolkit = createVoiceToolkit(host);
    const result = asRecord(
      await toolkit.execute("submit_multi_repo_task", {
        repositories: ["/api", "/web"],
        objective: "Bump the shared logging dependency",
        acceptanceCriteria: ["The existing test suite passes"],
        constraints: [],
        codingProfileId: null,
      }),
    );
    expect(result["status"]).toBe("rejected");
    expect(result["submitted"]).toEqual([]);
    expect(result["rejected"]).toHaveLength(2);
    toolkit.dispose();
  });

  test("group status is refused for an unknown group rather than invented", async () => {
    const { host } = makeHost({ getGroupFacts: () => undefined });
    const toolkit = createVoiceToolkit(host);
    const result = asRecord(await toolkit.execute("get_group_status", { groupId: "missing-group" }));
    expect(result).toMatchObject({ status: "rejected", code: "group_not_found" });
    toolkit.dispose();
  });

  test("duplicate repositories are refused before anything is dispatched", async () => {
    const { host, commands } = makeHost();
    const toolkit = createVoiceToolkit(host);
    await expect(
      toolkit.execute("submit_multi_repo_task", {
        repositories: ["/api", "/api"],
        objective: "Bump the shared logging dependency",
        acceptanceCriteria: ["The existing test suite passes"],
        constraints: [],
        codingProfileId: null,
      }),
    ).rejects.toThrow("repositories must be unique");
    expect(commands).toHaveLength(0);
    toolkit.dispose();
  });
});

describe("repository-scoped voice tools", () => {
  test("inspect_workspace targets an explicitly named repository, not the focused one", async () => {
    const { host, commands } = makeHost({
      getAvailableWorkspaces: () => ["/repo", "/api"],
    });
    const toolkit = createVoiceToolkit(host);

    await toolkit.execute("inspect_workspace", {
      question: "Which handler owns rate limiting?",
      deliverable: "Name the file and symbol",
      repositoryId: "/api",
    });
    expect(asRecord(commands.at(-1)?.["payload"])["repositoryId"]).toBe("/api");

    // null is an explicit "the focused one", not a missing value.
    await toolkit.execute("inspect_workspace", {
      question: "Which handler owns rate limiting?",
      deliverable: "Name the file and symbol",
      repositoryId: null,
    });
    expect(asRecord(commands.at(-1)?.["payload"])["repositoryId"]).toBe("/repo");
    toolkit.dispose();
  });

  test("an unregistered repository is refused before anything is dispatched", async () => {
    const { host, commands } = makeHost({
      getAvailableWorkspaces: () => ["/repo", "/api"],
    });
    const toolkit = createVoiceToolkit(host);
    // Silently redirecting to the focused repository would run the task
    // somewhere the user did not ask for.
    await expect(
      toolkit.execute("inspect_workspace", {
        question: "Which handler owns rate limiting?",
        deliverable: "Name the file and symbol",
        repositoryId: "/not-registered",
      }),
    ).rejects.toThrow("/not-registered is not a registered workspace");
    expect(commands).toHaveLength(0);
    toolkit.dispose();
  });

  test("research deduplication is per repository", async () => {
    const existing = makeTask({
      id: "task-research",
      repositoryId: "/repo",
      spec: {
        repositoryId: "/repo",
        objective: "Research the web for: upcoming fixtures",
        acceptanceCriteria: ["Return a list"],
        constraints: [],
        attachmentIds: [],
        codingProfileId: "fast",
      },
    });
    const { host, commands } = makeHost({
      getAvailableWorkspaces: () => ["/repo", "/api"],
      getSnapshot: () => makeSnapshot([existing]),
    });
    const toolkit = createVoiceToolkit(host);

    const sameRepo = asRecord(
      await toolkit.execute("research_web", {
        query: "upcoming fixtures",
        deliverable: "Return a list",
        repositoryId: null,
      }),
    );
    expect(sameRepo["deduplicated"]).toBe(true);
    expect(commands).toHaveLength(0);

    // The same question for a different repository is a different task.
    const otherRepo = asRecord(
      await toolkit.execute("research_web", {
        query: "upcoming fixtures",
        deliverable: "Return a list",
        repositoryId: "/api",
      }),
    );
    expect(otherRepo["deduplicated"]).toBeUndefined();
    expect(asRecord(commands.at(-1)?.["payload"])["repositoryId"]).toBe("/api");
    toolkit.dispose();
  });

  test("capture_editor_context asks the named repository's editor window", async () => {
    const requested: Array<{ kinds: readonly string[]; repositoryId?: string }> = [];
    const { host } = makeHost({
      getAvailableWorkspaces: () => ["/repo", "/api"],
      captureEditorContext: async (kinds, repositoryId) => {
        requested.push({ kinds, ...(repositoryId === undefined ? {} : { repositoryId }) });
        return { artifacts: [], errors: [] };
      },
    });
    const toolkit = createVoiceToolkit(host);
    await toolkit.execute("capture_editor_context", { kinds: ["active_file"], repositoryId: "/api" });
    expect(requested).toEqual([{ kinds: ["active_file"], repositoryId: "/api" }]);

    // Omitting it stays legal here and means the focused repository.
    await toolkit.execute("capture_editor_context", { kinds: ["active_file"] });
    expect(requested.at(-1)).toEqual({ kinds: ["active_file"], repositoryId: "/repo" });
    toolkit.dispose();
  });

  test("project memories may name any registered repository", async () => {
    const remembered: Array<{ projectId: string | null }> = [];
    const { host } = makeHost({
      getAvailableWorkspaces: () => ["/repo", "/api"],
      rememberFact: (scope, projectId, fact) => {
        remembered.push({ projectId });
        return { id: "memory-1", scope, projectId, fact };
      },
    });
    const toolkit = createVoiceToolkit(host);

    expect(
      await toolkit.execute("remember_fact", { scope: "project", projectId: "/api", fact: "deploys on Fridays" }),
    ).toMatchObject({ status: "accepted" });
    expect(remembered.at(-1)?.projectId).toBe("/api");

    expect(
      await toolkit.execute("remember_fact", { scope: "project", projectId: "/nope", fact: "x" }),
    ).toMatchObject({ status: "rejected", code: "memory_scope_mismatch" });
    toolkit.dispose();
  });
});

describe("agent addressing", () => {
  test("list_agents reports one agent per repository with its task id", async () => {
    const { host } = makeHost({
      getAvailableWorkspaces: () => ["/repo", "/api"],
      getAgents: () => [
        {
          laneId: "/repo",
          repositoryId: "/repo",
          taskId: "task-1",
          backend: "claude",
          state: "running",
          objective: "Fix the flaky login test",
          phase: "implementation",
        },
        {
          laneId: "/api",
          repositoryId: "/api",
          taskId: "task-2",
          backend: "codex",
          state: "awaiting_user",
          objective: "Bump the logging dependency",
          phase: "awaiting_user",
        },
      ],
    });
    const toolkit = createVoiceToolkit(host);
    const result = asRecord(await toolkit.execute("list_agents", {}));

    expect(result["count"]).toBe(2);
    // The taskId is the address: every steering tool takes it.
    expect((result["agents"] as Array<Record<string, unknown>>).map((agent) => agent["taskId"]))
      .toEqual(["task-1", "task-2"]);
    expect((result["agents"] as Array<Record<string, unknown>>).map((agent) => agent["repositoryId"]))
      .toEqual(["/repo", "/api"]);
    toolkit.dispose();
  });

  test("a session with no agent callback reports none rather than guessing", async () => {
    const { host } = makeHost();
    const toolkit = createVoiceToolkit(host);
    expect(await toolkit.execute("list_agents", {})).toEqual({ agents: [], count: 0 });
    toolkit.dispose();
  });

  test("the instructions require naming the repository when several agents run", () => {
    const { host } = makeHost();
    const toolkit = createVoiceToolkit(host);
    expect(toolkit.instructions()).toContain("say which repository it is");
    toolkit.dispose();
  });
});

describe("publication effects", () => {
  test("a task publishes nothing unless the specification says so", async () => {
    const { host, commands } = makeHost();
    const toolkit = createVoiceToolkit(host);
    const base = {
      repositoryId: "/repo",
      objective: "Add a rate limiter",
      acceptanceCriteria: ["Requests over the limit are rejected"],
      constraints: [],
      attachmentIds: [],
      codingProfileId: null,
    };

    await toolkit.execute("submit_task", base);
    // No effects field at all: the accepted spec authorizes nothing outward.
    expect(asRecord(commands.at(-1)?.["payload"])["effects"]).toBeUndefined();

    await toolkit.execute("submit_task", {
      ...base,
      effects: ["branch", "commit", "push", "pull_request"],
    });
    expect(asRecord(commands.at(-1)?.["payload"])["effects"]).toEqual([
      "branch",
      "commit",
      "push",
      "pull_request",
    ]);

    await expect(
      toolkit.execute("submit_task", { ...base, effects: ["deploy"] }),
    ).rejects.toThrow("effects must be unique values from");
    toolkit.dispose();
  });

  test("the instructions state that merging and trunk pushes are refused", () => {
    const { host } = makeHost();
    const toolkit = createVoiceToolkit(host);
    const instructions = toolkit.instructions();
    expect(instructions).toContain("refuses to merge a pull request");
    expect(instructions).toContain("edits the working tree, verifies, and stops");
    toolkit.dispose();
  });
});
