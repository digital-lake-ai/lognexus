import { describe, expect, it } from "vitest";
import {
  fromUpstreamLognexusState,
  type ScopeStateV2,
  toUpstreamLognexusState,
  type UpstreamLognexusState,
} from "../src/state/upstream-adapter.js";
import { SplitScopeError } from "../src/utils/ntfs-io.js";

describe("ScopeStateV2 <-> Upstream 1.0.0 Adapter (src/state/upstream-adapter.ts)", () => {
  it("projects and hydrates ScopeStateV2 with custom branch prefixes and rejects unsafe branches", () => {
    const scopeState: ScopeStateV2 = {
      schemaVersion: 2,
      scopeKey: "custom__fix-worktree-sync",
      branch: "custom/fix-worktree-sync",
      baseSha: "a".repeat(40),
      linkedIssueId: 42,
      status: "ACTIVE",
      activeTask: "T2",
      tasks: {
        T1: {
          id: "T1",
          title: "Initial prep",
          allowedFiles: ["src/a.ts"],
          forbiddenFiles: [],
          decisionBudget: "narrow",
          decisionsUsed: 0,
          completed: true,
        },
        T2: {
          id: "T2",
          title: "Fix worktree sync",
          allowedFiles: ["src/b.ts"],
          forbiddenFiles: ["src/mcp/tools.ts"],
          decisionBudget: "narrow",
          decisionsUsed: 0,
          startedAt: "2026-12-10T10:00:00Z",
          durationSec: 120,
          assignee: "google/gemini-4-hydrogen-high (antigravity)",
          isolation: "worktree",
          swarmWorkers: 2,
          swarmPosts: 4,
        },
      },
      createdAt: "2026-12-10T10:00:00Z",
      updatedAt: "2026-12-10T10:05:00Z",
    };

    const projected = toUpstreamLognexusState(scopeState, {
      extraBranchPrefixes: ["custom"],
    });
    expect(projected.schemaVersion).toBe("1.0.0");
    expect(projected.activeIssue?.id).toBe(42);
    expect(projected.activeIssue?.title).toBe("fix worktree sync");
    expect(projected.completedSubtasks).toEqual(["T1"]);
    expect(projected.currentSubtask?.id).toBe("T2");
    expect(projected.currentSubtask?.startedAt).toBe("2026-12-10T10:00:00Z");
    expect(projected.currentSubtask?.durationSec).toBe(120);
    expect(projected.currentSubtask?.contract?.swarmPosts).toBe(4);

    const hydrated = fromUpstreamLognexusState(projected, "b".repeat(40), {
      extraBranchPrefixes: ["custom"],
    });
    expect(hydrated.scopeKey).toBe("custom__fix-worktree-sync");
    expect(hydrated.linkedIssueId).toBe(42);
    expect(hydrated.tasks.T1?.completed).toBe(true);
    expect(hydrated.tasks.T2?.swarmPosts).toBe(4);
    expect(hydrated.tasks.T2?.startedAt).toBe("2026-12-10T10:00:00Z");

    const unsafeUpstream: UpstreamLognexusState = {
      ...projected,
      activeIssue: {
        ...(projected.activeIssue as NonNullable<UpstreamLognexusState["activeIssue"]>),
        branch: "issue/../escape",
      },
    };
    expect(() => fromUpstreamLognexusState(unsafeUpstream, "b".repeat(40))).toThrowError(
      SplitScopeError,
    );
  });
});
