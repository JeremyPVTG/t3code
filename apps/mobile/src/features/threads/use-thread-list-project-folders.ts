import {
  buildBoringProjectFolderScopes,
  shouldKeepEmptyProjectFolder,
  type HomeProjectScope,
} from "@t3tools/client-runtime/state/home-project-scopes";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useMemo, useState } from "react";

import type { ThreadListV2ProjectFolders } from "./threadListV2";

/**
 * The boring thread list's project folders, or null while it is off. Folders follow the
 * project filter's order with archived projects last; a project filter leaves only its folder.
 */
export function useThreadListProjectFolders(input: {
  readonly enabled: boolean;
  readonly projectScopes: ReadonlyArray<HomeProjectScope>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly filterScope: HomeProjectScope | null;
  readonly collapsedKeys: ReadonlySet<string>;
}) {
  const { enabled, projectScopes, threads, filterScope, collapsedKeys } = input;
  const [showAllKeys, setShowAllKeys] = useState<ReadonlySet<string>>(() => new Set());
  const scopes = useMemo(
    () =>
      enabled ? buildBoringProjectFolderScopes({ projectScopes, threads, filterScope }) : null,
    [enabled, filterScope, projectScopes, threads],
  );
  const scopeByKey = useMemo(
    () => new Map((scopes ?? []).map((scope) => [scope.key, scope] as const)),
    [scopes],
  );
  const projectFolders = useMemo(
    (): ThreadListV2ProjectFolders | null =>
      scopes === null
        ? null
        : {
            groups: scopes.map((scope) => ({
              key: scope.key,
              memberProjectRefs: scope.projectRefs,
              // A filtered or pinned project keeps its folder, so a thread can start in it.
              keepEmpty: shouldKeepEmptyProjectFolder(scope, filterScope),
            })),
            collapsedKeys,
            showAllKeys,
          },
    [scopes, filterScope, collapsedKeys, showAllKeys],
  );
  const toggleShowAll = (folderKey: string) =>
    setShowAllKeys((current) => {
      const next = new Set(current);
      if (!next.delete(folderKey)) next.add(folderKey);
      return next;
    });
  return { projectFolders, scopeByKey, toggleShowAll };
}
