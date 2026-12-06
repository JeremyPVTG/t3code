import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useMemo } from "react";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";

export function useThreadListV2ShelfPreferences() {
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const loaded = AsyncResult.isSuccess(preferencesResult);
  const snoozedShelfExpanded =
    loaded && preferencesResult.value.threadListSnoozedShelfExpanded === true;
  const settledShelfExpanded =
    loaded && preferencesResult.value.threadListSettledShelfExpanded === true;
  const boringSidebarEnabled = loaded && preferencesResult.value.boringSidebarEnabled === true;
  // Folders already separate the work, so the boring thread list has no Working shelf.
  const workingShelfEnabled =
    loaded && preferencesResult.value.workingShelfEnabled !== false && !boringSidebarEnabled;
  const collapsedProjectFolders = loaded
    ? preferencesResult.value.threadListCollapsedProjectFolders
    : undefined;
  const collapsedProjectFolderKeys = useMemo(
    () => new Set(collapsedProjectFolders),
    [collapsedProjectFolders],
  );
  const workingShelfExpanded =
    loaded && preferencesResult.value.threadListWorkingShelfExpanded === true;

  // Transforms read optimistic state so same-frame presses toggle twice.
  const toggleSnoozedShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListSnoozedShelfExpanded: current.threadListSnoozedShelfExpanded !== true,
      }),
    });
  };
  const toggleSettledShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListSettledShelfExpanded: current.threadListSettledShelfExpanded !== true,
      }),
    });
  };
  const toggleWorkingShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListWorkingShelfExpanded: current.threadListWorkingShelfExpanded !== true,
      }),
    });
  };
  const toggleProjectFolder = (folderKey: string) => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => {
        const collapsed = current.threadListCollapsedProjectFolders ?? [];
        return {
          threadListCollapsedProjectFolders: collapsed.includes(folderKey)
            ? collapsed.filter((key) => key !== folderKey)
            : [...collapsed, folderKey],
        };
      },
    });
  };

  return {
    loaded,
    boringSidebarEnabled,
    collapsedProjectFolderKeys,
    toggleProjectFolder,
    settledShelfExpanded,
    snoozedShelfExpanded,
    workingShelfEnabled,
    workingShelfExpanded,
    toggleSettledShelf,
    toggleSnoozedShelf,
    toggleWorkingShelf,
  } as const;
}
