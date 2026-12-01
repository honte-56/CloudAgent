import { useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';

import type { Project, SidebarProjectListProps } from '@/shared/types';
import { cn, getPageTitle } from '@/shared/utils';
import SidebarProjectItem from '@/modules/sidebar/SidebarProjectItem';
import SidebarProjectsState from '@/modules/sidebar/SidebarProjectsState';


/** Rendered by SidebarContent to list the filtered projects, delegating each row to SidebarProjectItem. */
export default function SidebarProjectList({
  projects,
  filteredProjects,
  selectedProject,
  selectedSession,
  isLoading,
  loadingProgress,
  isProjectExpanded,
  activeRename,
  initialSessionsLoaded,
  currentTime,

  deletingProjects,
  tasksEnabled,
  mcpServerStatus,
  getProjectSessions,
  onLoadMoreSessions,
  loadingMoreProjects,
  activeSessions,
  backgroundSessionIds,
  attentionSessionIds,
  isProjectStarred,
  onRenameDraftChange,
  onToggleProject,
  onProjectSelect,
  onToggleStarProject,
  onStartEditingProject,
  onCancelEditingProject,
  onSaveProjectName,
  onDeleteProject,
  onSessionSelect,
  onDeleteSession,
  onForkSession,
  onNewSession,
  onStartEditingSession,
  onCancelEditingSession,
  onSaveEditingSession,
  sessionSelection,
  onSetSessionSelection,
  onToggleSessionSelected,
  onCancelSessionSelection,
  onDeleteSelectedSessions,
  t,
}: SidebarProjectListProps) {
  const pageTitle = getPageTitle(selectedProject, selectedSession);
  const state = (
    <SidebarProjectsState
      isLoading={isLoading}
      loadingProgress={loadingProgress}
      projectsCount={projects.length}
      filteredProjectsCount={filteredProjects.length}
      t={t}
    />
  );

  useEffect(() => {
    document.title = pageTitle;
  }, [pageTitle]);

  // Scratch workspaces from quick chat pile up quickly, so their group starts collapsed.
  const [isScratchGroupOpen, setIsScratchGroupOpen] = useState(false);
  // The scratch selection last seen, so the group is revealed once per newly selected scratch project
  // (e.g. right after a quick chat starts) and the user can still collapse it afterwards.
  const [lastSelectedScratchId, setLastSelectedScratchId] = useState<string | null>(null);
  const selectedScratchId = selectedProject?.isScratch ? selectedProject.projectId : null;
  if (selectedScratchId !== lastSelectedScratchId) {
    setLastSelectedScratchId(selectedScratchId);
    if (selectedScratchId) {
      setIsScratchGroupOpen(true);
    }
  }

  const showProjects = !isLoading && projects.length > 0 && filteredProjects.length > 0;
  const regularProjects = filteredProjects.filter((project) => !project.isScratch);
  const scratchProjects = filteredProjects.filter((project) => project.isScratch);
  // A search or the running view narrows the list; keep matches visible instead of hiding them in a collapsed group.
  const isListNarrowed = filteredProjects.length !== projects.length;
  const showScratchProjects = isScratchGroupOpen || isListNarrowed;

  const renderProject = (project: Project) => {
              // Both renames are resolved here rather than inside the row, so
              // every other row is handed the same scalars on each keystroke and
              // its memo boundary holds.
              const renamingProject =
                activeRename?.target === 'project' && activeRename.id === project.projectId
                  ? activeRename
                  : null;
              const renamingSession =
                activeRename?.target === 'session' && activeRename.projectId === project.projectId
                  ? activeRename
                  : null;
              // Resolved here for the same reason as the renames: only the
              // project in selection mode sees a set, every other row keeps
              // being handed the same `null` and its memo holds.
              const selectedSessionIds =
                sessionSelection?.projectId === project.projectId ? sessionSelection.sessionIds : null;

              // React key + per-project state lookups all use the DB `projectId`
              // so they remain stable across renames and session changes.
              return (
              <SidebarProjectItem
                key={project.projectId}
                project={project}
                selectedProject={selectedProject}
                selectedSession={selectedSession}
                isExpanded={isProjectExpanded(project.projectId)}
                isDeleting={deletingProjects.has(project.projectId)}
                isStarred={isProjectStarred(project.projectId)}
                isEditing={renamingProject !== null}
                renameDraft={renamingProject?.draft ?? ''}
                sessions={getProjectSessions(project)}
                initialSessionsLoaded={initialSessionsLoaded.has(project.projectId)}
                isLoadingMoreSessions={loadingMoreProjects.has(project.projectId)}
                currentTime={currentTime}
                sessionRenameId={renamingSession?.id ?? null}
                sessionRenameDraft={renamingSession?.draft ?? ''}
                tasksEnabled={tasksEnabled}
                mcpServerStatus={mcpServerStatus}
                onRenameDraftChange={onRenameDraftChange}
                onToggleProject={onToggleProject}
                onProjectSelect={onProjectSelect}
                onToggleStarProject={onToggleStarProject}
                onStartEditingProject={onStartEditingProject}
                onCancelEditingProject={onCancelEditingProject}
                onSaveProjectName={onSaveProjectName}
                onDeleteProject={onDeleteProject}
                onSessionSelect={onSessionSelect}
                onDeleteSession={onDeleteSession}
                onForkSession={onForkSession}
                onLoadMoreSessions={onLoadMoreSessions}
                activeSessions={activeSessions}
                backgroundSessionIds={backgroundSessionIds}
                attentionSessionIds={attentionSessionIds}
                onNewSession={onNewSession}
                onStartEditingSession={onStartEditingSession}
                onCancelEditingSession={onCancelEditingSession}
                onSaveEditingSession={onSaveEditingSession}
                selectedSessionIds={selectedSessionIds}
                onSetSessionSelection={onSetSessionSelection}
                onToggleSessionSelected={onToggleSessionSelected}
                onCancelSessionSelection={onCancelSessionSelection}
                onDeleteSelectedSessions={onDeleteSelectedSessions}
                t={t}
              />
            );
  };

  return (
      <div className="pb-safe-area-inset-bottom md:space-y-1">
        {!showProjects ? state : (
          <>
            {regularProjects.map(renderProject)}
            {scratchProjects.length > 0 && (
              <>
                <button
                  type="button"
                  className="press-soft mx-2 mb-0.5 mt-2 flex w-[calc(100%-1rem)] items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
                  onClick={() => setIsScratchGroupOpen((open) => !open)}
                  aria-expanded={showScratchProjects}
                >
                  <ChevronRight
                    className={cn(
                      'h-3.5 w-3.5 transition-transform duration-spring-snappy ease-spring-snappy',
                      showScratchProjects && 'rotate-90',
                    )}
                  />
                  <span>{t('quickChat.groupLabel')}</span>
                  <span className="ml-auto tabular-nums">{scratchProjects.length}</span>
                </button>
                {showScratchProjects && scratchProjects.map(renderProject)}
              </>
            )}
          </>
        )}
    </div>
  );
}
