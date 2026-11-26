import { useCallback, useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { FileTreeNode } from '@/shared/types';

type DirectoryPage = { files: FileTreeNode[]; nextOffset: number | null };

/** Loads the Files tab's searchable tree, switching oversized projects to directory pages. */
export function useFileTreeData(projectId: string | undefined) {
  // Null selects the recursive tree. An empty path selects the paged project root.
  const [directory, setDirectory] = useState<string | null>(null);
  // Keep previous offsets so the browser can return to an earlier page.
  const [offsets, setOffsets] = useState([0]);
  // Use the same input for recursive filtering and server-side directory searches.
  const [searchQuery, setQuery] = useState('');
  // Store the rows and continuation from the same response together.
  const [page, setPage] = useState<DirectoryPage>({ files: [], nextOffset: null });
  // Hide the previous listing while its replacement is pending.
  const [loading, setLoading] = useState(true);
  // Surface failures while keeping directory navigation available for recovery.
  const [error, setError] = useState<string | null>(null);
  // Re-read the active directory after mutations or a manual refresh.
  const [refreshKey, setRefreshKey] = useState(0);
  const offset = offsets[offsets.length - 1];
  const directoryQuery = directory === null ? '' : searchQuery.trim();

  const openDirectory = useCallback((path: string) => {
    setDirectory(path);
    setOffsets([0]);
    setQuery('');
  }, []);

  const setSearchQuery = (value: string) => {
    setQuery(value);
    if (offset > 0) setOffsets([0]);
  };

  const refreshFiles = useCallback(() => {
    setOffsets([0]);
    setRefreshKey(key => key + 1);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const load = async () => {
      setLoading(true);
      setError(null);
      try {
        if (!projectId) {
          setPage({ files: [], nextOffset: null });
          return;
        }

        if (directory === null) {
          const response = await api.getFiles(projectId, { signal });
          if (signal.aborted) return;
          if (response.status === 413) {
            openDirectory('');
            return;
          }
          const files = await readApiJson<FileTreeNode[]>(response);
          if (!signal.aborted) setPage({ files, nextOffset: null });
        } else {
          const response = await api.getDirectoryPage(projectId, directory, offset, directoryQuery, { signal });
          const result = await readApiJson<DirectoryPage>(response);
          if (!signal.aborted) setPage(result);
        }
      } catch (cause) {
        if (!signal.aborted) {
          setPage({ files: [], nextOffset: null });
          setError(cause instanceof Error ? cause.message : 'Unable to load files');
        }
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    };

    void load();
    return () => controller.abort();
  }, [projectId, directory, offset, directoryQuery, refreshKey, openDirectory]);

  return {
    files: page.files, error, loading, refreshFiles, directory, openDirectory, searchQuery, setSearchQuery,
    pageNumber: offsets.length,
    hasNextPage: page.nextOffset !== null,
    previousPage: () => setOffsets(previous => previous.length > 1 ? previous.slice(0, -1) : previous),
    nextPage: () => {
      const next = page.nextOffset;
      if (next !== null) setOffsets(previous => [...previous, next]);
    },
  };
}
