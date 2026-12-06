import {
  deriveWorkflowGroups,
  projectedSubagentsToRuntime,
  type RuntimeSubagent,
  type SubagentWorkflowGroup,
} from "@t3tools/client-runtime/state/subagentRuntime";
import {
  deriveThreadRelationshipGraph,
  immediateThreadRelationships,
  isParentThreadRelationship,
  orderWebThreadLineageRows,
  resolveMergeBackTargetThreadId,
  selectLatestSubagentsByChildThread,
  threadRelationshipRowStatus,
  type ThreadRelationshipEdge,
  type ThreadRelationshipGraph,
  type ThreadRelationshipWalkRow,
} from "@t3tools/client-runtime/state/thread-relationships";
import {
  isOrchestrationV2WorkActive,
  type NodeId,
  type OrchestrationV2DelegatedFrom,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItemStatus,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import * as DateTime from "effect/DateTime";
import { m, type MessageResolver } from "~/i18n/messages";

export type RemoteSubagentEntry = OrchestrationV2Subagent & {
  readonly remoteChild: OrchestrationV2RemoteTaskChild;
};

export interface ProjectedSubagentRecord extends RuntimeSubagent {
  readonly id: NodeId;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly nativeTaskRef: OrchestrationV2Subagent["nativeTaskRef"];
  readonly nativeStatus: OrchestrationV2Subagent["status"];
  readonly driver: ProviderDriverKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly origin: OrchestrationV2Subagent["origin"];
  readonly modelSelection: OrchestrationV2Subagent["modelSelection"];
}

export type SubagentPanelParentItem =
  | {
      readonly kind: "parent";
      readonly key: string;
      readonly threadId: ThreadId;
      readonly edge: ThreadRelationshipEdge;
      readonly shell: OrchestrationV2ThreadShell | null;
      readonly status: string | null;
      readonly isMergeTarget: boolean;
    }
  | {
      readonly kind: "delegated-from";
      readonly key: string;
      readonly delegatedFrom: OrchestrationV2DelegatedFrom;
    };

export interface LocalSubagentPanelLine {
  readonly kind: "subagent";
  readonly key: string;
  readonly depth: number;
  readonly parentThreadId: ThreadId;
  readonly childThreadId: ThreadId | null;
  readonly subagent: ProjectedSubagentRecord | null;
  readonly childShell: OrchestrationV2ThreadShell | null;
  readonly status: OrchestrationV2TurnItemStatus;
  readonly active: boolean;
  readonly subtreeActive: boolean;
  readonly childCount: number;
  readonly workflowGroup: SubagentWorkflowGroup | null;
  readonly updatedAt: string | null;
  readonly sortTimeMs: number;
}

export interface RemoteSubagentPanelLine {
  readonly kind: "remote-subagent";
  readonly key: string;
  readonly depth: number;
  readonly agent: RemoteSubagentEntry;
  readonly status: OrchestrationV2TurnItemStatus;
  readonly active: boolean;
  readonly subtreeActive: boolean;
  readonly updatedAt: string | null;
  readonly sortTimeMs: number;
}

export type SubagentPanelLine = LocalSubagentPanelLine | RemoteSubagentPanelLine;

export interface RelatedThreadPanelItem {
  readonly key: string;
  readonly threadId: ThreadId;
  readonly edge: ThreadRelationshipEdge;
  readonly shell: OrchestrationV2ThreadShell | null;
  readonly status: string | null;
  readonly isSideChat: boolean;
}

export interface ThreadSubagentsPanelSummary {
  readonly totalSubagents: number;
  readonly statuses: ReadonlyArray<OrchestrationV2TurnItemStatus>;
  readonly activeCount: number;
  readonly attentionCount: number;
  readonly sideChatCount: number;
  readonly relatedCount: number;
}

export interface ThreadSubagentsPanelModel {
  readonly graph: ThreadRelationshipGraph;
  readonly parentItems: ReadonlyArray<SubagentPanelParentItem>;
  readonly subagentLines: ReadonlyArray<SubagentPanelLine>;
  readonly sideChats: ReadonlyArray<RelatedThreadPanelItem>;
  readonly relatedThreads: ReadonlyArray<RelatedThreadPanelItem>;
  readonly summary: ThreadSubagentsPanelSummary;
}

const VALID_SUBAGENT_STATUSES = new Set<string>([
  "idle",
  "pending",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

function shellParentThreadId(
  thread: Pick<OrchestrationV2ThreadShell, "forkedFrom" | "lineage">,
): ThreadId | null {
  return thread.forkedFrom?.type === "run"
    ? thread.forkedFrom.threadId
    : thread.lineage.parentThreadId;
}

function normalizeSubagentStatus(status: string | null | undefined): OrchestrationV2TurnItemStatus {
  if (status === "preparing" || status === "starting" || status === "queued") return "pending";
  if (status === "in_progress") return "running";
  if (status === "blocked") return "waiting";
  if (status === "error") return "failed";
  if (status === "rolled_back") return "interrupted";
  if (status !== null && status !== undefined && VALID_SUBAGENT_STATUSES.has(status)) {
    return status as OrchestrationV2TurnItemStatus;
  }
  return "idle";
}

function reconcileProjectedSubagent(
  agent: ProjectedSubagentRecord | null,
  childShell: OrchestrationV2ThreadShell | null,
): ProjectedSubagentRecord | null {
  if (!agent || !childShell || isOrchestrationV2WorkActive(agent.status)) return agent;
  const liveStatus =
    childShell.activityRunStatus ?? (childShell.status === "queued" ? "queued" : null);
  const newerRun =
    childShell.latestRunRequestedAt &&
    DateTime.toEpochMillis(childShell.latestRunRequestedAt) >
      Date.parse(agent.completedAt ?? agent.startedAt ?? agent.updatedAt);
  if (!liveStatus && !newerRun) return agent;
  const status = normalizeSubagentStatus(liveStatus ?? childShell.status);
  const startedAt = liveStatus ? childShell.activityRunStartedAt : childShell.latestRunStartedAt;
  const completedAt = liveStatus ? null : childShell.latestRunCompletedAt;
  const startedIso = startedAt ? DateTime.formatIso(startedAt) : null;
  const completedIso = completedAt ? DateTime.formatIso(completedAt) : null;
  return {
    ...agent,
    status,
    startedAt: startedIso,
    completedAt: completedIso,
    updatedAt: completedIso ?? startedIso ?? DateTime.formatIso(childShell.updatedAt),
    progress: null,
    result: null,
    error: null,
  };
}

function dateTimeIso(value: DateTime.Utc | null | undefined): string | null {
  return value ? DateTime.formatIso(value) : null;
}

function dateTimeMillis(value: DateTime.Utc | null | undefined): number {
  return value ? DateTime.toEpochMillis(value) : 0;
}

function parseIsoMillis(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function subagentPendingRequestKind(
  shell: Pick<OrchestrationV2ThreadShell, "pendingRuntimeRequest"> | null,
): "approval" | "user_input" | null {
  const kind = shell?.pendingRuntimeRequest?.kind;
  if (kind === undefined || kind === "auth_refresh") return null;
  return kind === "user_input" ? "user_input" : "approval";
}

function threadNeedsAttention(shell: OrchestrationV2ThreadShell | null): boolean {
  return subagentPendingRequestKind(shell) !== null;
}

interface SubagentTreeNode {
  readonly line: SubagentPanelLine;
  readonly children: ReadonlyArray<SubagentTreeNode>;
}

function compareTreeNodes(left: SubagentTreeNode, right: SubagentTreeNode): number {
  if (left.line.subtreeActive !== right.line.subtreeActive) {
    return left.line.subtreeActive ? -1 : 1;
  }
  if (left.line.sortTimeMs !== right.line.sortTimeMs) {
    return right.line.sortTimeMs - left.line.sortTimeMs;
  }
  return left.line.key < right.line.key ? -1 : left.line.key > right.line.key ? 1 : 0;
}

function flattenTreeNodes(nodes: ReadonlyArray<SubagentTreeNode>): SubagentPanelLine[] {
  const result: SubagentPanelLine[] = [];
  const visit = (node: SubagentTreeNode) => {
    result.push(node.line);
    for (const child of node.children) visit(child);
  };
  for (const node of nodes) visit(node);
  return result;
}

/**
 * Builds the full subagent tree (including nested sub-subagents, workflow groups, remote delegated
 * subagents, parent lineage, side chats, and forks/transfers) for the Subagents right-panel tab.
 */
export function buildThreadSubagentsPanelModel(input: {
  readonly currentThreadId: ThreadId;
  readonly currentThread: Pick<OrchestrationV2ThreadShell, "delegatedFrom"> | null;
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly projection: ThreadStructure | null;
  readonly reopenedRemoteTaskIds: ReadonlySet<NodeId>;
  readonly hiddenThreadIds?: ReadonlySet<ThreadId>;
  readonly hidingAnywhere?: boolean;
  readonly resolve?: MessageResolver;
}): ThreadSubagentsPanelModel {
  const resolve = input.resolve ?? m;
  const hiddenThreadIds = input.hiddenThreadIds;
  const hidingAnywhere = input.hidingAnywhere === true;
  const isHidden = (threadId: ThreadId) => hiddenThreadIds?.has(threadId) === true;

  const shellsById = new Map<ThreadId, OrchestrationV2ThreadShell>();
  for (const shell of input.shells) {
    if (!shellsById.has(shell.id)) shellsById.set(shell.id, shell);
  }
  const shells = [...shellsById.values()];
  const graph = deriveThreadRelationshipGraph({ threads: shells, projection: input.projection });

  const projected = input.projection?.subagents ?? [];
  const runtimeSubagents = projectedSubagentsToRuntime(projected);
  const runtimeById = new Map(runtimeSubagents.map((agent) => [agent.id, agent]));
  const toProjectedRecord = (subagent: OrchestrationV2Subagent): ProjectedSubagentRecord => ({
    ...runtimeById.get(subagent.id)!,
    id: subagent.id,
    threadId: subagent.threadId,
    runId: subagent.runId,
    nativeTaskRef: subagent.nativeTaskRef,
    nativeStatus: subagent.status,
    driver: subagent.driver,
    providerInstanceId: subagent.providerInstanceId,
    origin: subagent.origin,
    modelSelection: subagent.modelSelection,
  });

  const subagentsByChildThreadId = new Map<ThreadId, ProjectedSubagentRecord>(
    [...selectLatestSubagentsByChildThread(projected).entries()].map(
      ([childThreadId, subagent]) => [childThreadId, toProjectedRecord(subagent)],
    ),
  );
  const workflowGroupsById = new Map<string, SubagentWorkflowGroup>(
    deriveWorkflowGroups(runtimeSubagents, resolve).map((group) => [group.workflow.id, group]),
  );

  // Workflow member child threads are shown inside their workflow's phases, not duplicated outside.
  const workflowMemberThreadIds = new Set<ThreadId>();
  for (const group of workflowGroupsById.values()) {
    for (const phase of group.phases) {
      for (const member of phase.members) {
        if (member.childThreadId !== null) {
          workflowMemberThreadIds.add(member.childThreadId as ThreadId);
        }
      }
    }
    for (const member of group.unphasedMembers) {
      if (member.childThreadId !== null) {
        workflowMemberThreadIds.add(member.childThreadId as ThreadId);
      }
    }
  }

  // Adjacency map of nested subagent children from every loaded shell in the family.
  const childSubagentsByParentId = new Map<ThreadId, OrchestrationV2ThreadShell[]>();
  for (const shell of shells) {
    if (isHidden(shell.id)) continue;
    if (shell.lineage.relationshipToParent !== "subagent") continue;
    if (shell.lineage.sideChat === true) continue;
    const parentId = shellParentThreadId(shell);
    if (parentId === null || parentId === shell.id) continue;
    const existing = childSubagentsByParentId.get(parentId);
    if (existing) existing.push(shell);
    else childSubagentsByParentId.set(parentId, [shell]);
  }

  const mergeTargetThreadId = resolveMergeBackTargetThreadId(input.projection);
  const isHiddenUnloadedRelation = (row: { threadId: ThreadId; edge: ThreadRelationshipEdge }) =>
    hidingAnywhere &&
    graph.nodes.get(row.threadId)?.missing === true &&
    (row.edge.kind !== "subagent" || isParentThreadRelationship(row.edge, input.currentThreadId));

  const immediateRows = orderWebThreadLineageRows({
    graph,
    rows: immediateThreadRelationships(graph, input.currentThreadId),
    currentThreadId: input.currentThreadId,
    mergeTargetThreadId,
  }).filter((row) => !isHidden(row.threadId) && !isHiddenUnloadedRelation(row));

  const parentItems: SubagentPanelParentItem[] = [];
  if (input.currentThread?.delegatedFrom !== undefined) {
    parentItems.push({
      kind: "delegated-from",
      key: `delegated-from:${input.currentThread.delegatedFrom.environmentId}:${input.currentThread.delegatedFrom.threadId}`,
      delegatedFrom: input.currentThread.delegatedFrom,
    });
  }

  const sideChats: RelatedThreadPanelItem[] = [];
  const relatedThreads: RelatedThreadPanelItem[] = [];
  const directSubagentRows: ThreadRelationshipWalkRow[] = [];

  for (const row of immediateRows) {
    const node = graph.nodes.get(row.threadId);
    const shell = shellsById.get(row.threadId) ?? node?.thread ?? null;
    const isParent = isParentThreadRelationship(row.edge, input.currentThreadId);
    const isSideChat = !isParent && shell?.lineage.sideChat === true;
    const status = threadRelationshipRowStatus(graph, row);
    if (isParent) {
      parentItems.push({
        kind: "parent",
        key: `parent:${row.threadId}`,
        threadId: row.threadId,
        edge: row.edge,
        shell,
        status,
        isMergeTarget: row.threadId === mergeTargetThreadId,
      });
    } else if (isSideChat) {
      sideChats.push({
        key: `side-chat:${row.threadId}`,
        threadId: row.threadId,
        edge: row.edge,
        shell,
        status,
        isSideChat: true,
      });
    } else if (row.edge.kind === "subagent") {
      if (!workflowMemberThreadIds.has(row.threadId)) {
        directSubagentRows.push(row);
      }
    } else {
      relatedThreads.push({
        key: `related:${row.edge.kind}:${row.threadId}`,
        threadId: row.threadId,
        edge: row.edge,
        shell,
        status,
        isSideChat: false,
      });
    }
  }

  const visited = new Set<ThreadId>([input.currentThreadId, ...workflowMemberThreadIds]);

  const buildLocalNode = (params: {
    readonly threadId: ThreadId;
    readonly parentThreadId: ThreadId;
    readonly depth: number;
    readonly edgeStatus: string | null;
  }): SubagentTreeNode => {
    visited.add(params.threadId);
    const childShell =
      shellsById.get(params.threadId) ?? graph.nodes.get(params.threadId)?.thread ?? null;
    const projectedAgent = subagentsByChildThreadId.get(params.threadId) ?? null;
    const workflowGroup =
      projectedAgent === null ? null : (workflowGroupsById.get(projectedAgent.id) ?? null);
    const reconciled =
      workflowGroup !== null
        ? projectedAgent
        : reconcileProjectedSubagent(projectedAgent, childShell);

    const rawNestedShells = childSubagentsByParentId.get(params.threadId) ?? [];
    const childNodes: SubagentTreeNode[] = [];
    for (const nestedShell of rawNestedShells) {
      if (visited.has(nestedShell.id)) continue;
      childNodes.push(
        buildLocalNode({
          threadId: nestedShell.id,
          parentThreadId: params.threadId,
          depth: params.depth + 1,
          edgeStatus: nestedShell.activityRunStatus ?? nestedShell.status,
        }),
      );
    }
    childNodes.sort(compareTreeNodes);

    const status = workflowGroup
      ? normalizeSubagentStatus(workflowGroup.workflow.status)
      : normalizeSubagentStatus(
          reconciled?.status ??
            childShell?.activityRunStatus ??
            (childShell?.status === "queued" ? "pending" : childShell?.status) ??
            params.edgeStatus,
        );
    const active = isOrchestrationV2WorkActive(status);
    const subtreeActive = active || childNodes.some((child) => child.line.subtreeActive);
    const updatedAt =
      dateTimeIso(childShell?.updatedAt) ??
      reconciled?.completedAt ??
      reconciled?.updatedAt ??
      reconciled?.startedAt ??
      null;
    const sortTimeMs = Math.max(
      parseIsoMillis(reconciled?.startedAt),
      parseIsoMillis(updatedAt),
      dateTimeMillis(childShell?.createdAt),
    );

    const line: LocalSubagentPanelLine = {
      kind: "subagent",
      key: `thread:${params.threadId}`,
      depth: params.depth,
      parentThreadId: params.parentThreadId,
      childThreadId: params.threadId,
      subagent: reconciled,
      childShell,
      status,
      active,
      subtreeActive,
      childCount: childNodes.length,
      workflowGroup,
      updatedAt,
      sortTimeMs,
    };
    return { line, children: childNodes };
  };

  const rootNodes: SubagentTreeNode[] = [];
  for (const row of directSubagentRows) {
    if (visited.has(row.threadId)) continue;
    rootNodes.push(
      buildLocalNode({
        threadId: row.threadId,
        parentThreadId: input.currentThreadId,
        depth: 0,
        edgeStatus: row.edge.status,
      }),
    );
  }

  // Deduplicate follow-up remote tasks pointing at the same linked environment child thread.
  const latestRemoteByKey = new Map<string, RemoteSubagentEntry>();
  for (const subagent of projected) {
    const { remoteChild } = subagent;
    if (remoteChild === undefined) continue;
    const remote: RemoteSubagentEntry = input.reopenedRemoteTaskIds.has(subagent.id)
      ? { ...subagent, remoteChild, status: "running", startedAt: null }
      : { ...subagent, remoteChild };
    const remoteKey = `${remoteChild.environmentId}:${remoteChild.threadId}`;
    const existing = latestRemoteByKey.get(remoteKey);
    if (existing === undefined) {
      latestRemoteByKey.set(remoteKey, remote);
      continue;
    }
    const existingActive = isOrchestrationV2WorkActive(existing.status);
    const nextActive = isOrchestrationV2WorkActive(remote.status);
    if (existingActive && !nextActive) continue;
    if (
      (!existingActive && nextActive) ||
      dateTimeMillis(remote.startedAt ?? remote.updatedAt) >=
        dateTimeMillis(existing.startedAt ?? existing.updatedAt)
    ) {
      latestRemoteByKey.set(remoteKey, remote);
    }
  }
  for (const agent of latestRemoteByKey.values()) {
    const status = normalizeSubagentStatus(agent.status);
    const active = isOrchestrationV2WorkActive(status);
    const updatedAt =
      dateTimeIso(agent.completedAt) ??
      dateTimeIso(agent.updatedAt) ??
      dateTimeIso(agent.startedAt);
    const sortTimeMs = Math.max(dateTimeMillis(agent.startedAt), dateTimeMillis(agent.updatedAt));
    rootNodes.push({
      line: {
        kind: "remote-subagent",
        key: `remote:${agent.remoteChild.environmentId}:${agent.remoteChild.threadId}`,
        depth: 0,
        agent,
        status,
        active,
        subtreeActive: active,
        updatedAt,
        sortTimeMs,
      },
      children: [],
    });
  }

  // Also include subagents without a childThreadId yet (e.g. initializing or lightweight native calls).
  for (const subagent of projected) {
    if (subagent.childThreadId !== null || subagent.remoteChild !== undefined) continue;
    const record = toProjectedRecord(subagent);
    const workflowGroup = workflowGroupsById.get(record.id) ?? null;
    const status = normalizeSubagentStatus(workflowGroup?.workflow.status ?? record.status);
    const active = isOrchestrationV2WorkActive(status);
    const updatedAt = record.completedAt ?? record.updatedAt ?? record.startedAt;
    const sortTimeMs = Math.max(parseIsoMillis(record.startedAt), parseIsoMillis(updatedAt));
    rootNodes.push({
      line: {
        kind: "subagent",
        key: `subagent:${record.id}`,
        depth: 0,
        parentThreadId: input.currentThreadId,
        childThreadId: null,
        subagent: record,
        childShell: null,
        status,
        active,
        subtreeActive: active,
        childCount: 0,
        workflowGroup,
        updatedAt,
        sortTimeMs,
      },
      children: [],
    });
  }

  rootNodes.sort(compareTreeNodes);
  const subagentLines = flattenTreeNodes(rootNodes);

  const statuses: OrchestrationV2TurnItemStatus[] = [];
  let activeCount = 0;
  let attentionCount = 0;
  for (const line of subagentLines) {
    statuses.push(line.status);
    if (line.active) activeCount += 1;
    if (line.kind === "subagent" && threadNeedsAttention(line.childShell)) {
      attentionCount += 1;
    }
  }

  return {
    graph,
    parentItems,
    subagentLines,
    sideChats,
    relatedThreads,
    summary: {
      totalSubagents: subagentLines.length,
      statuses,
      activeCount,
      attentionCount,
      sideChatCount: sideChats.length,
      relatedCount: relatedThreads.length,
    },
  };
}

/**
 * Stable key representing the thread's subagents for proactive panel tracking.
 * Returns null when the thread has no subagents.
 */
export function deriveProactiveSubagentsKey(input: {
  readonly subagents: ReadonlyArray<Pick<OrchestrationV2Subagent, "id" | "childThreadId">>;
  readonly pendingSubagentTasks: ReadonlyArray<{
    readonly taskId: string;
    readonly childThreadId?: ThreadId | undefined;
  }>;
  readonly childSubagentThreadIds: ReadonlyArray<ThreadId>;
}): string | null {
  const keys = new Set<string>();
  for (const subagent of input.subagents) {
    keys.add(subagent.childThreadId ?? subagent.id);
  }
  for (const threadId of input.childSubagentThreadIds) {
    keys.add(threadId);
  }
  // Pending tasks only fill in before projection/shells catch up; avoids key churn on completion.
  for (const task of input.pendingSubagentTasks) {
    if (task.childThreadId !== undefined) {
      keys.add(task.childThreadId);
    } else if (keys.size === 0) {
      keys.add(`task:${task.taskId}`);
    }
  }
  if (keys.size === 0) return null;
  return [...keys].sort().join(",");
}
