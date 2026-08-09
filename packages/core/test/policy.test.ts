import { describe, expect, test } from "bun:test";
import { assessToolCall } from "../src/policy.ts";
import { taskAuthorizesEffect } from "../src/external-cli-runner.ts";
import type { TaskRecord } from "../src/domain.ts";

const repository = "/tmp/mamachi-policy-workspace";

describe("assessToolCall", () => {
  test("allows routine in-repository work without approval", () => {
    const assessment = assessToolCall("write", { path: "src/app.ts", content: "export {};" }, repository);

    expect(assessment.tier).toBe("automatic");
    expect(assessment.category).toBe("routine");
  });

  test("requires exact approval for external and out-of-repository effects", () => {
    const publication = assessToolCall("bash", { command: "git push origin feature/rate-limit" }, repository);
    const outsideWrite = assessToolCall("write", { path: "/tmp/other/file.ts", content: "unsafe" }, repository);
    const outsideEdit = assessToolCall(
      "edit",
      { patch: "*** Begin Patch\n[/tmp/other/file.ts#ABCD]\nSWAP 1.=1:\n+unsafe\n*** End Patch\n" },
      repository,
    );
    const credential = assessToolCall("bash", { command: "printenv OPENAI_API_KEY" }, repository);

    expect(publication).toMatchObject({ tier: "visual_approval", category: "external_publication" });
    expect(outsideWrite).toMatchObject({ tier: "visual_approval", category: "outside_repository" });
    expect(outsideEdit).toMatchObject({ tier: "visual_approval", category: "outside_repository" });
    expect(credential).toMatchObject({ tier: "reject", category: "credential_access" });
    expect(publication.effectFingerprint).not.toBe(outsideWrite.effectFingerprint);
  });

  test("rejects commands that enumerate the daemon environment", () => {
    expect(assessToolCall("bash", { command: "env" }, repository))
      .toMatchObject({ tier: "reject", category: "credential_access" });
    expect(assessToolCall("bash", { command: "export -p" }, repository))
      .toMatchObject({ tier: "reject", category: "credential_access" });
    expect(assessToolCall("bash", { command: "echo $MAMACHI_TOKEN" }, repository))
      .toMatchObject({ tier: "reject", category: "credential_access" });
  });

  test("rejects catastrophic computer-wide commands even with approval", () => {
    const assessment = assessToolCall("bash", { command: "rm -rf /" }, repository);

    expect(assessment).toMatchObject({ tier: "reject", category: "unsupported" });
  });

  test("binds effect fingerprints to exact tool arguments", () => {
    const first = assessToolCall("bash", { command: "git push origin feature/a" }, repository);
    const same = assessToolCall("bash", { command: "git push origin feature/a" }, repository);
    const changed = assessToolCall("bash", { command: "git push origin feature/b" }, repository);

    expect(same.effectFingerprint).toBe(first.effectFingerprint);
    expect(changed.effectFingerprint).not.toBe(first.effectFingerprint);
  });
});

describe("publication effects", () => {
  const repository = "/tmp/mamachi-policy";

  test("opening a pull request is approvable; merging and protected pushes are not", () => {
    // A pull request is reviewable and reversible, so it goes through the
    // ordinary approval card like any other publishing effect.
    for (const command of ["gh pr create --fill", "gh pr edit 12 --title x", "gh pr ready 12"]) {
      expect(assessToolCall("bash", { command }, repository)).toMatchObject({
        tier: "visual_approval",
        category: "external_publication",
      });
    }

    // Landing it is somebody else's decision and cannot be undone by review.
    expect(assessToolCall("bash", { command: "gh pr merge 12 --squash" }, repository)).toMatchObject({
      tier: "reject",
      category: "external_publication",
    });
    expect(assessToolCall("bash", { command: "gh repo delete owner/name" }, repository)).toMatchObject({
      tier: "reject",
    });
  });

  test("a protected-branch or force push is refused, a feature-branch push is not", () => {
    for (const command of [
      "git push origin main",
      "git push origin master",
      "git push --force origin feature/x",
      "git push -f origin feature/x",
      "git push origin HEAD:main",
    ]) {
      expect(assessToolCall("bash", { command }, repository)).toMatchObject({
        tier: "reject",
        category: "external_publication",
      });
    }

    expect(assessToolCall("bash", { command: "git push -u origin feature/rate-limit" }, repository)).toMatchObject({
      tier: "visual_approval",
      category: "external_publication",
    });
  });

  test("the refusals sit above the approval rung, so ordering cannot leak them", () => {
    // `gh pr merge` also matches the publication pattern; first-match ordering
    // is what makes it a refusal rather than an approval card.
    const merge = assessToolCall("bash", { command: "gh pr merge 12" }, repository);
    expect(merge.tier).toBe("reject");
  });
});

describe("task effect authorization", () => {
  type TaskEffects = NonNullable<TaskRecord["spec"]["effects"]>;
  function taskWith(effects: TaskEffects | undefined, objective = "Add a rate limiter"): TaskRecord {
    const spec = {
      repositoryId: "/repo",
      objective,
      acceptanceCriteria: ["Requests over the limit are rejected"],
      constraints: [],
      attachmentIds: [],
      codingProfileId: null,
      ...(effects === undefined ? {} : { effects }),
    };
    return {
      id: "task-1",
      repositoryId: "/repo",
      laneId: "/repo",
      state: "running",
      spec,
      revision: 1,
      activeRunId: null,
      runIds: [],
      evidenceIds: [],
      createdAt: "2026-08-09T00:00:00.000Z",
      updatedAt: "2026-08-09T00:00:00.000Z",
      terminalSummary: null,
      workspaceConflict: null,
      pendingQuestion: null,
      specHistory: [{ revision: 1, objective, revisedAt: "2026-08-09T00:00:00.000Z" }],
    };
  }

  test("a declared effects list is the whole answer", () => {
    const task = taskWith(["branch", "commit", "push", "pull_request"]);
    expect(taskAuthorizesEffect(task, "pull_request")).toBe(true);
    expect(taskAuthorizesEffect(task, "commit")).toBe(true);

    const editOnly = taskWith([]);
    // An explicit empty list means "publish nothing", even if the objective
    // happens to use the word commit.
    expect(taskAuthorizesEffect(editOnly, "commit")).toBe(false);
    expect(taskAuthorizesEffect(taskWith([], "Commit the fix"), "commit")).toBe(false);
  });

  test("a task accepted before the effects field falls back to prose, and only for committing", () => {
    const legacy = taskWith(undefined, "Commit the rate limiter fix");
    expect(taskAuthorizesEffect(legacy, "commit")).toBe(true);
    // Prose can never authorize publishing outward.
    expect(taskAuthorizesEffect(legacy, "push")).toBe(false);
    expect(taskAuthorizesEffect(legacy, "pull_request")).toBe(false);

    const plain = taskWith(undefined);
    expect(taskAuthorizesEffect(plain, "commit")).toBe(false);
  });
});
