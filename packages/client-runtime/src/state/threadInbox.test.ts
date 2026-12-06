import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { presentThreadShell, type EnvironmentThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  createInboxReturnTracker,
  isThreadWorking,
  sortInboxThreadsByReturn,
} from "./threadInbox.ts";
import {
  buildThreadListV2Items,
  buildThreadListV2ListItems,
  threadListV2ListItemsAreEqual,
} from "./threadListV2.ts";
import { resolveThreadListStatus } from "./threadStatus.ts";

const environmentId = EnvironmentId.make("environment-1");

function thread(id: string, working: boolean) {
  return {
    id: ThreadId.make(id),
    environmentId,
    createdAt: "2026-06-01T00:00:00.000Z",
    unsettledAt: null,
    latestRun: null,
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "default" as const,
    runtime: working
      ? {
          status: "running" as const,
          activeRunId: null,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: "Codex",
          lastError: null,
          updatedAt: "2026-06-01T00:00:00.000Z",
        }
      : null,
  };
}

describe("createInboxReturnTracker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });
  it("stamps a thread when it stops working, but never on the first observation", () => {
    const tracker = createInboxReturnTracker();
    const first = tracker.observe([thread("a", true), thread("b", false)]);
    expect(first.returnedAt(thread("a", true))).toBeUndefined();
    expect(first.returnedAt(thread("b", false))).toBeUndefined();

    const held = tracker.observe([thread("a", false), thread("b", false)]);
    vi.advanceTimersByTime(2_000);
    const second = tracker.observe([thread("a", false), thread("b", false)]);
    expect(second.returnedAt(thread("a", false))).toBeDefined();
    expect(second.returnedAt(thread("b", false))).toBeUndefined();
    expect(tracker.returnedAt(thread("a", false))).toBe(second.returnedAt(thread("a", false)));
    // An earlier observation keeps its answer, so lists built from it stay valid.
    expect(held.isWorking(thread("a", false))).toBe(true);
    expect(held.returnedAt(thread("a", false))).toBeUndefined();
  });

  it("holds only placement, then expires and notifies without another shell event", () => {
    const tracker = createInboxReturnTracker();
    const notify = vi.fn();
    const unsubscribe = tracker.subscribe(notify);
    tracker.observe([thread("a", true)]);
    tracker.observe([thread("a", false)]);
    expect(isThreadWorking(thread("a", false))).toBe(false);
    expect(tracker.isWorking(thread("a", false))).toBe(true);
    vi.advanceTimersByTime(1_999);
    tracker.observe([thread("a", false)]);
    expect(tracker.isWorking(thread("a", false))).toBe(true);
    expect(tracker.returnedAt(thread("a", false))).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(tracker.isWorking(thread("a", false))).toBe(false);
    expect(tracker.returnedAt(thread("a", false))).toBe(12_000);
    expect(notify).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("cancels a transient return on resume and grants a fresh grace after the next finish", () => {
    const tracker = createInboxReturnTracker();
    tracker.observe([thread("a", false)]);
    expect(tracker.isWorking(thread("a", false))).toBe(false);
    tracker.observe([thread("a", true)]);
    expect(tracker.isWorking(thread("a", true))).toBe(true);
    tracker.observe([thread("a", false)]);
    vi.advanceTimersByTime(1_500);
    tracker.observe([thread("a", true)]);
    vi.advanceTimersByTime(1_000);
    expect(tracker.returnedAt(thread("a", true))).toBeUndefined();
    tracker.observe([thread("a", false)]);
    vi.advanceTimersByTime(1_999);
    expect(tracker.isWorking(thread("a", false))).toBe(true);
    vi.advanceTimersByTime(1);
    expect(tracker.returnedAt(thread("a", false))).toBe(14_500);
  });

  it.each([{ hasPendingApprovals: true }, { pinnedAt: "2026-06-01T00:00:01Z" }])(
    "ends a grace immediately for attention or manual placement: %j",
    (change) => {
      const tracker = createInboxReturnTracker();
      tracker.observe([thread("a", true)]);
      tracker.observe([thread("a", false)]);
      tracker.observe([{ ...thread("a", false), ...change }]);
      expect(tracker.isWorking(thread("a", false))).toBe(false);
      expect(tracker.returnedAt(thread("a", false))).toBe(10_000);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("stamps only stable returns and sorts them in their actual return order", () => {
    const tracker = createInboxReturnTracker();
    const a = { ...thread("a", false), createdAt: "1970-01-01T00:00:00Z" };
    const b = { ...thread("b", false), createdAt: "1970-01-01T00:00:00Z" };
    tracker.observe([thread("a", true), thread("b", true)]);
    tracker.observe([a, thread("b", true)]);
    vi.advanceTimersByTime(500);
    tracker.observe([a, b]);
    vi.advanceTimersByTime(1_500);
    expect(tracker.returnedAt(a)).toBe(12_000);
    expect(tracker.returnedAt(b)).toBeUndefined();
    vi.advanceTimersByTime(500);
    expect(sortInboxThreadsByReturn([a, b], tracker.returnedAt).map((entry) => entry.id)).toEqual([
      "b",
      "a",
    ]);
  });
});

describe("resolveThreadListStatus", () => {
  const runtime = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: "2026-03-09T10:00:00.000Z",
  };
  const idle = { hasPendingApprovals: false, hasPendingUserInput: false, runtime: null };

  it("prioritizes awaiting input over a running runtime, below approval", () => {
    expect(
      resolveThreadListStatus({
        ...idle,
        hasPendingUserInput: true,
        runtime,
        blockedOnThreadWait: true,
      }),
    ).toBe("input");
    expect(
      resolveThreadListStatus({
        ...idle,
        hasPendingApprovals: true,
        hasPendingUserInput: true,
        blockedOnThreadWait: true,
        runtime,
      }),
    ).toBe("approval");
  });

  it("reports worktree setup as preparing, and failed only while the latest run failed", () => {
    expect(
      resolveThreadListStatus({
        ...idle,
        runtime: { ...runtime, status: "preparing" as const },
      }),
    ).toBe("preparing");
    expect(
      resolveThreadListStatus({
        ...idle,
        runtime: { ...runtime, status: "failed" as const, lastError: "boom" },
      }),
    ).toBe("failed");
    expect(
      resolveThreadListStatus({
        ...idle,
        runtime: { ...runtime, status: "completed" as const, lastError: "persisted" },
      }),
    ).toBe("ready");
    expect(
      resolveThreadListStatus({
        ...idle,
        runtime: { ...runtime, status: "idle" as const, lastError: "persisted" },
      }),
    ).toBe("waiting");
  });
});

describe("threadListV2 project folders", () => {
  const NOW = "2026-06-02T00:00:00.000Z";
  const baseShell = presentThreadShell(environmentId, v2ThreadShell);
  const alpha = ProjectId.make("alpha");
  const beta = ProjectId.make("beta");
  const makeShell = (
    id: string,
    projectId: ProjectId,
    createdAt: string,
    extra: Partial<EnvironmentThreadShell> = {},
  ): EnvironmentThreadShell => ({
    ...baseShell,
    id: ThreadId.make(id),
    title: id,
    projectId,
    createdAt,
    updatedAt: createdAt,
    latestUserMessageAt: createdAt,
    runtime: null,
    latestRun: null,
    pinnedAt: null,
    settledOverride: null,
    snoozedUntil: null,
    archivedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    ...extra,
  });
  const running = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: NOW,
  };
  const threads = [
    makeShell("alpha-old", alpha, "2026-06-01T01:00:00.000Z"),
    makeShell("alpha-new", alpha, "2026-06-01T03:00:00.000Z"),
    makeShell("beta-working", beta, "2026-06-01T02:00:00.000Z", { runtime: running }),
    makeShell("beta-asks", beta, "2026-06-01T04:00:00.000Z", {
      runtime: running,
      hasPendingApprovals: true,
    }),
    makeShell("pinned", alpha, "2026-06-01T00:00:00.000Z", {
      pinnedAt: "2026-06-01T00:00:00.000Z",
    }),
    makeShell("settled", alpha, "2026-06-01T00:00:00.000Z", { settledOverride: "settled" }),
  ];
  const groups = [
    { key: "beta", memberProjectRefs: [{ environmentId, projectId: beta }], keepEmpty: false },
    { key: "alpha", memberProjectRefs: [{ environmentId, projectId: alpha }], keepEmpty: false },
    {
      key: "kept",
      memberProjectRefs: [{ environmentId, projectId: ProjectId.make("kept") }],
      keepEmpty: true,
    },
    {
      key: "empty",
      memberProjectRefs: [{ environmentId, projectId: ProjectId.make("empty") }],
      keepEmpty: false,
    },
  ];
  const build = (
    input: {
      readonly threads?: ReadonlyArray<EnvironmentThreadShell>;
      readonly collapsed?: ReadonlyArray<string>;
      readonly showAll?: ReadonlyArray<string>;
      readonly selectedThreadKey?: string;
      readonly searchQuery?: string;
    } = {},
  ) => {
    const layout = buildThreadListV2Items({
      threads: input.threads ?? threads,
      environmentId: null,
      searchQuery: input.searchQuery ?? "",
      now: NOW,
      workingShelfEnabled: true,
      projectFolders: {
        groups,
        collapsedKeys: new Set(input.collapsed),
        showAllKeys: new Set(input.showAll),
      },
      ...(input.selectedThreadKey === undefined
        ? {}
        : { selectedThreadKey: input.selectedThreadKey }),
    });
    const listItems = buildThreadListV2ListItems({
      items: layout.items,
      pendingTasks: [],
      projectFolders: layout.projectFolders,
      settledCount: layout.settledCount,
      settledShelfHeaderIndex: layout.settledShelfHeaderIndex,
    });
    const rows = listItems.map((item) =>
      item.type === "v2-thread"
        ? item.item.thread.id
        : item.type === "v2-project-folder"
          ? `[${item.folderKey}${item.collapsed ? ` closed ${item.hiddenCount} ${item.dot}` : ""}]`
          : item.type === "v2-project-folder-more"
            ? `more ${item.hiddenCount}`
            : item.type,
    );
    return { layout, listItems, rows };
  };

  it("groups active threads into project folders sorted by send and disables Working shelf", () => {
    const { layout, rows } = build();
    expect(rows).toEqual([
      "pinned",
      "[beta]",
      "beta-asks",
      "beta-working",
      "[alpha]",
      "alpha-new",
      "alpha-old",
      "[kept]",
      "v2-settled-shelf",
      "settled",
    ]);
    expect(layout.workingCount).toBe(0);
    expect(layout.items.map((item) => [item.thread.id, item.inFolder])).toEqual([
      ["pinned", false],
      ["beta-asks", true],
      ["beta-working", true],
      ["alpha-new", true],
      ["alpha-old", true],
      ["settled", false],
    ]);
  });

  it("collapses with count/dot, previews six threads, keeps search flat, and tracks equality", () => {
    expect(build({ collapsed: ["beta"] }).rows.slice(0, 3)).toEqual([
      "pinned",
      "[beta closed 2 attention]",
      "[alpha]",
    ]);
    expect(
      build({ collapsed: ["beta"], selectedThreadKey: `${environmentId}:beta-asks` }).rows.slice(
        0,
        4,
      ),
    ).toEqual(["pinned", "[beta closed 1 working]", "beta-asks", "[alpha]"]);
    const many = Array.from({ length: 8 }, (_, index) =>
      makeShell(`alpha-${index}`, alpha, `2026-06-01T0${8 - index}:00:00.000Z`),
    );
    const alphaRows = (rows: ReadonlyArray<string>) => rows.slice(rows.indexOf("[alpha]") + 1);
    expect(alphaRows(build({ threads: many }).rows)).toEqual([
      "alpha-0",
      "alpha-1",
      "alpha-2",
      "alpha-3",
      "alpha-4",
      "alpha-5",
      "more 2",
      "[kept]",
    ]);
    expect(alphaRows(build({ threads: many, showAll: ["alpha"] }).rows)).toEqual([
      ...many.map((item) => item.id),
      "more 0",
      "[kept]",
    ]);
    const search = build({ searchQuery: "alpha" });
    expect(search.layout.projectFolders).toBeNull();
    expect(search.layout.items.every((item) => !item.inFolder)).toBe(true);
    const open = build().listItems;
    const closed = build({ collapsed: ["beta"] }).listItems;
    expect(threadListV2ListItemsAreEqual(open[1]!, closed[1]!)).toBe(false);
    expect(threadListV2ListItemsAreEqual(open[1]!, open[1]!)).toBe(true);
  });
});
