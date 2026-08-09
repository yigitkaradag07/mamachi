import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession, CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent";
import type { ActionResult, DomainEvent } from "@mamachi/protocol";
import { CodingRunner } from "../src/coding-runner.ts";
import { TaskController } from "../src/controller.ts";
import { EventStore } from "../src/event-store.ts";

function accepted(): ActionResult {
  return { status: "accepted", eventId: Bun.randomUUIDv7() };
}

function fakeSession(id: string): AgentSession {
  return {
    sessionId: id,
    sessionFile: `/tmp/${id}.jsonl`,
    sessionManager: { ensureOnDisk: async () => undefined },
    agent: { waitForIdle: async () => undefined },
    model: undefined,
    get isStreaming() {
      return false;
    },
    subscribe: () => () => undefined,
    // Never resolve: the run stays in flight so both lanes are active at once,
    // which is the whole point of the test.
    prompt: () => new Promise<boolean>(() => {}),
    followUp: async () => undefined,
    steer: async () => undefined,
    abort: async () => undefined,
    dispose: async () => undefined,
    getLastAssistantMessage: () => ({ stopReason: "stop" }),
    getLastAssistantText: () => "",
  } as unknown as AgentSession;
}

test("two repositories run in separate lanes with independent workspace guards", async () => {
  const api = mkdtempSync(join(tmpdir(), "mamachi-lane-api-"));
  const web = mkdtempSync(join(tmpdir(), "mamachi-lane-web-"));
  writeFileSync(join(api, "service.ts"), "export const port = 8080;\n");
  writeFileSync(join(web, "page.tsx"), "export const title = 'home';\n");
  const store = new EventStore();
  const sessions: Array<{ cwd: string | undefined }> = [];
  try {
    const controller = new TaskController(store, { maxConcurrentAgents: () => 2 });
    const submit = (repositoryId: string): string => {
      const result = controller.handle({
        id: Bun.randomUUIDv7(),
        type: "task.submit",
        actor: "voice",
        expectedRevision: null,
        payload: {
          repositoryId,
          objective: `Work inside ${repositoryId}`,
          acceptanceCriteria: ["The change is verified"],
          constraints: [],
          attachmentIds: [],
          codingProfileId: null,
        },
      });
      if (result.status !== "accepted" || !result.taskId) throw new Error("Task submission failed");
      return result.taskId;
    };

    const runner = new CodingRunner({
      getTask: (taskId) => controller.snapshot().tasks.find((task) => task.id === taskId),
      emit: () => undefined,
      onSafePause: async () => accepted(),
      onAuthorizeTool: async () => accepted(),
      onWorkspaceConflict: async () => accepted(),
      onRecordEvidence: async () => {
        throw new Error("No evidence expected");
      },
      onComplete: async () => accepted(),
      onFail: async (_taskId, error) => {
        throw new Error(error);
      },
      onNeedInput: async () => accepted(),
      onSessionBound: async () => accepted(),
      createSession: async (options: CreateAgentSessionOptions) => {
        sessions.push({ cwd: options.cwd });
        return { session: fakeSession(`session-${sessions.length}`) } as never;
      },
    });

    const apiTask = submit(api);
    const webTask = submit(web);
    const started = store.readAfter().filter((event): event is DomainEvent => event.type === "task.started");
    expect(started).toHaveLength(2);

    runner.handleEvents(started);
    // Wait for the condition, not for a duration: a fixed sleep is a coin flip
    // once the suite runs these files in parallel.
    const deadline = Date.now() + 5_000;
    while (sessions.length < 2 && Date.now() < deadline) await Bun.sleep(10);
    expect(sessions).toHaveLength(2);

    expect(controller.snapshot().activeTasks.map((entry) => entry.laneId).sort()).toEqual([api, web].sort());
    // Each lane opened its own session in its own working copy. A shared
    // WorkspaceGuard would have fingerprinted one tree for both.
    expect(sessions.map((session) => session.cwd).sort()).toEqual([api, web].sort());
    expect(apiTask).not.toBe(webTask);

    await runner.dispose();
  } finally {
    store.close();
    rmSync(api, { recursive: true, force: true });
    rmSync(web, { recursive: true, force: true });
  }
});
