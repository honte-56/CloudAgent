import { useEffect, useMemo } from 'react';

import { collectExpandedDirectoryPaths, filterFileTree } from '@/modules/file-tree/utils/fileTreeUtils';
import type { FileTreeNode } from '@/shared/types';

type UseFileTreeSearchArgs = {
  files: FileTreeNode[];
  searchQuery: string;
  expandDirectories: (paths: string[]) => void;
};

/** Filters the preloaded tree and expands matching ancestors for FileTree. */
export function useFileTreeSearch({
  files,
  searchQuery,
  expandDirectories,
}: UseFileTreeSearchArgs) {
  // Derived, not stored: mirroring the filter into state made every keystroke
  // (and every tree refresh) cost an extra render, and left `filteredFiles` one
  // render behind `files`.
  const filteredFiles = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return query ? filterFileTree(files, query) : files;
  }, [files, searchQuery]);

  useEffect(() => {
    if (!searchQuery.trim()) {
      return;
    }
    // Keep search results visible by opening every matching ancestor directory once per query update.
    expandDirectories(collectExpandedDirectoryPaths(filteredFiles));
  }, [expandDirectories, filteredFiles, searchQuery]);

  return filteredFiles;
}
