import { EditorView } from '@codemirror/view';
import { unifiedMergeView } from '@codemirror/merge';
import type { Extension } from '@codemirror/state';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { usePaletteOps } from '@/modules/command-palette';
import { useTheme } from '@/shared/context/ThemeContext';
import { useCodeEditorDocument } from '@/modules/code-editor/hooks/useCodeEditorDocument';
import { useCodeEditorSettings } from '@/modules/code-editor/hooks/useCodeEditorSettings';
import { useEditorKeyboardShortcuts } from '@/modules/code-editor/hooks/useEditorKeyboardShortcuts';
import type { CodeEditorFile, CodeEditorGotoTarget } from '@/shared/types';
import { createMinimapExtension, createScrollToFirstChunkExtension, getLanguageExtensions } from '@/modules/code-editor/utils/editorExtensions';
import { getEditorStyles } from '@/modules/code-editor/utils/editorStyles';
import { createEditorToolbarPanelExtension } from '@/modules/code-editor/utils/editorToolbarPanel';
import CodeEditorFooter from '@/modules/code-editor/CodeEditorFooter';
import CodeEditorHeader from '@/modules/code-editor/CodeEditorHeader';
import { useFileActions } from '@/modules/code-editor/hooks/useFileActions';
import CodeEditorSurface from '@/modules/code-editor/CodeEditorSurface';
import CodeEditorBinaryFile from '@/modules/code-editor/CodeEditorBinaryFile';
import CodeEditorMediaPreview from '@/modules/code-editor/CodeEditorMediaPreview';
import { CsvEditor } from '@/modules/code-editor/CsvEditor';

type CodeEditorProps = {
  file: CodeEditorFile;
  onClose: () => void;
  // Reports whether the buffer differs from the file on disk, so the owner can
  // guard replacing this editor with another file the same way closing is.
  onUnsavedChangesChange?: (hasUnsavedChanges: boolean) => void;
  projectPath?: string;
  isSidebar?: boolean;
  isExpanded?: boolean;
  onToggleExpand?: (() => void) | null;
  onPopOut?: (() => void) | null;
  // Standalone file links can open directly in preview mode.
  initialPreview?: boolean;
  // The standalone viewer has no workspace settings panel.
  showSettings?: boolean;
};

/** Rendered by the code-editor module's own EditorSidebar, and re-exported on the module barrel, as the full CodeMirror editor for one open file. */
export default function CodeEditor({
  file,
  onClose,
  onUnsavedChangesChange,
  projectPath,
  isSidebar = false,
  isExpanded = false,
  onToggleExpand = null,
  onPopOut = null,
  initialPreview = false,
  showSettings = true,
}: CodeEditorProps) {
  const { t } = useTranslation('codeEditor');
  const paletteOps = usePaletteOps();
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showDiff, setShowDiff] = useState(Boolean(file.diffInfo));
  const isCsvFile = file.name.toLowerCase().endsWith('.csv');
  // CSV opens as a table; diff and line references still open at their source.
  const defaultPreview = initialPreview || (isCsvFile && !file.diffInfo && !file.line);
  // Preview and source editing share the same buffer, including pending edits.
  const [markdownPreview, setMarkdownPreview] = useState(defaultPreview);
  useEffect(() => setMarkdownPreview(defaultPreview), [file.path, defaultPreview]);

  // The code editor follows the app-wide theme; it has no theme of its own.
  const { isDarkMode } = useTheme();

  const {
    wordWrap,
    minimapEnabled,
    showLineNumbers,
    fontSize,
  } = useCodeEditorSettings();

  const {
    content,
    setContent,
    loading,
    saving,
    saveSuccess,
    saveError,
    isBinary,
    previewKind,
    fileProjectId,
    hasUnsavedChanges,
    handleSave,
    loadError,
  } = useCodeEditorDocument({
    file,
    projectPath,
  });

  const { download, downloading, downloadError, metadata } = useFileActions(file, fileProjectId);

  // Every way of closing (Escape, the header X, the binary and media views)
  // goes through here: a dirty buffer asks first, a clean one closes at once.
  const requestClose = useCallback(() => {
    if (
      hasUnsavedChanges
      && !window.confirm(t('unsavedChanges.confirmClose', 'You have unsaved changes. Close this file and discard them?'))
    ) {
      return;
    }
    onClose();
  }, [hasUnsavedChanges, onClose, t]);

  // Cleared on unmount so a closed editor can never block the next open.
  useEffect(() => {
    onUnsavedChangesChange?.(hasUnsavedChanges);
    return () => onUnsavedChangesChange?.(false);
  }, [hasUnsavedChanges, onUnsavedChangesChange]);

  // The browser only shows its leave-page prompt while a listener is attached,
  // so one is registered for exactly as long as there is something to lose.
  useEffect(() => {
    if (!hasUnsavedChanges) return undefined;
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Legacy trigger for browsers that ignore preventDefault() here (Chrome/Edge < 119).
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', warnBeforeUnload);
    return () => window.removeEventListener('beforeunload', warnBeforeUnload);
  }, [hasUnsavedChanges]);

  // Keyed on the file object rather than on the line number: `useEditorSidebar`
  // builds a new one per open, so clicking the same `path:line` reference again
  // jumps again, while editing the open file never re-triggers the jump.
  const gotoTarget = useMemo<CodeEditorGotoTarget | null>(
    () => (file.line ? { line: file.line } : null),
    [file],
  );

  const isMarkdownFile = useMemo(() => {
    const extension = file.name.split('.').pop()?.toLowerCase();
    return extension === 'md' || extension === 'markdown';
  }, [file.name]);

  const isHtmlPreviewFile = useMemo(() => {
    const extension = file.name.split('.').pop()?.toLowerCase();
    return extension === 'html' || extension === 'htm';
  }, [file.name]);

  const openHtmlPreview = useCallback(() => {
    const previewWindow = window.open('', '_blank');
    if (!previewWindow) return;

    previewWindow.opener = null;
    previewWindow.document.title = file.name;
    previewWindow.document.body.style.margin = '0';

    const iframe = previewWindow.document.createElement('iframe');
    iframe.title = file.name;
    iframe.setAttribute('sandbox', 'allow-forms allow-modals allow-popups allow-scripts');
    iframe.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0;background:white';

    iframe.srcdoc = content;

    previewWindow.document.body.appendChild(iframe);
  }, [content, file.name]);

  const minimapExtension = useMemo(
    () => (
      createMinimapExtension({
        file,
        showDiff,
        minimapEnabled,
        isDarkMode,
      })
    ),
    [file, isDarkMode, minimapEnabled, showDiff],
  );

  const scrollToFirstChunkExtension = useMemo(
    () => createScrollToFirstChunkExtension({ file, showDiff }),
    [file, showDiff],
  );

  const toolbarPanelExtension = useMemo(
    () => (
      createEditorToolbarPanelExtension({
        file,
        showDiff,
        isSidebar,
        isExpanded,
        onToggleDiff: () => setShowDiff((previous) => !previous),
        onPopOut,
        onToggleExpand,
        labels: {
          changes: t('toolbar.changes'),
          previousChange: t('toolbar.previousChange'),
          nextChange: t('toolbar.nextChange'),
          hideDiff: t('toolbar.hideDiff'),
          showDiff: t('toolbar.showDiff'),
          collapse: t('toolbar.collapse'),
          expand: t('toolbar.expand'),
        },
      })
    ),
    [file, isExpanded, isSidebar, onPopOut, onToggleExpand, showDiff, t],
  );

  const extensions = useMemo(() => {
    const allExtensions: Extension[] = [
      ...getLanguageExtensions(file.name),
      ...toolbarPanelExtension,
    ];

    if (file.diffInfo && showDiff && file.diffInfo.old_string !== undefined) {
      allExtensions.push(
        unifiedMergeView({
          original: file.diffInfo.old_string,
          mergeControls: false,
          highlightChanges: true,
          syntaxHighlightDeletions: false,
          gutter: true,
        }),
      );
      allExtensions.push(...minimapExtension);
      allExtensions.push(...scrollToFirstChunkExtension);
    }

    if (wordWrap) {
      allExtensions.push(EditorView.lineWrapping);
    }

    return allExtensions;
  }, [
    file.diffInfo,
    file.name,
    minimapExtension,
    scrollToFirstChunkExtension,
    showDiff,
    toolbarPanelExtension,
    wordWrap,
  ]);

  useEditorKeyboardShortcuts({
    onSave: handleSave,
    onClose: requestClose,
    dependency: content,
  });

  const outerContainerClassName = isSidebar
    ? 'w-full h-full flex flex-col'
    : `animate-fade-in fixed inset-0 z-[9999] md:bg-[hsl(var(--scrim))] md:flex md:items-center md:justify-center md:p-4 ${isFullscreen ? 'md:p-0' : ''}`;

  const innerContainerClassName = isSidebar
    ? 'bg-background flex flex-col w-full h-full'
    : `bg-background shadow-2xl flex flex-col w-full h-full md:rounded-lg md:shadow-2xl${
      isFullscreen ? ' md:w-full md:h-full md:rounded-none' : ' md:w-full md:max-w-6xl md:h-[80vh] md:max-h-[80vh]'
    }`;

  return (
    <>
      <style>{getEditorStyles(isDarkMode)}</style>
      <div className={outerContainerClassName}>
        <div className={innerContainerClassName}>
          <CodeEditorHeader
            file={file}
            isSidebar={isSidebar}
            isFullscreen={isFullscreen}
            projectId={fileProjectId}
            canEdit={!isBinary && !previewKind && !loadError}
            canPreview={(isMarkdownFile || isHtmlPreviewFile || isCsvFile) && !loadError}
            preview={markdownPreview}
            loading={loading}
            saving={saving}
            saveSuccess={saveSuccess}
            hasUnsavedChanges={hasUnsavedChanges}
            downloading={downloading}
            onTogglePreview={() => setMarkdownPreview((previous) => !previous)}
            onOpenHtmlPreview={isHtmlPreviewFile && !loadError ? openHtmlPreview : undefined}
            onOpenSettings={showSettings ? () => paletteOps.openSettings('appearance') : undefined}
            onDownload={download}
            onSave={handleSave}
            onToggleFullscreen={() => setIsFullscreen((previous) => !previous)}
            onClose={requestClose}
          />

          {(saveError || downloadError) && (
            <div className="mx-2 mb-1 rounded-xl bg-red-500/10 px-3 py-1.5 text-xs text-red-700 dark:text-red-300">
              {saveError || downloadError}
            </div>
          )}

          <div className="min-h-0 flex-1 overflow-hidden">
            {loading ? <div className="flex h-full items-center justify-center text-sm text-muted-foreground">{t('loading', { fileName: file.name })}</div>
              : loadError ? <div role="alert" className="p-6 text-sm text-red-600">{loadError}</div>
              : previewKind ? <CodeEditorMediaPreview file={file} kind={previewKind} projectId={fileProjectId}
                labels={{ loading: t('filePreview.loading', 'Loading preview...'), error: t('filePreview.error', 'Unable to display this file.'),
                  retry: t('filePreview.retry', 'Retry'), openInNewTab: t('filePreview.openInNewTab', 'Open in new tab'),
                  fullscreen: t('actions.fullscreen'), exitFullscreen: t('actions.exitFullscreen'), close: t('actions.close') }} />
              : isBinary ? <CodeEditorBinaryFile file={file} size={metadata?.size} downloading={downloading} onDownload={download} />
              : isCsvFile && markdownPreview ? <CsvEditor
                key={`${fileProjectId}:${file.path}`}
                content={content}
                onChange={setContent}
                onEditSource={() => setMarkdownPreview(false)}
                isExpanded={isExpanded}
                onToggleExpand={isSidebar ? onToggleExpand : null}
                onPopOut={isSidebar ? onPopOut : null}
              />
              : isHtmlPreviewFile && markdownPreview ? <iframe title={file.name} srcDoc={content}
                sandbox="allow-forms allow-modals allow-popups allow-scripts" className="h-full w-full border-0 bg-white" />
              : <CodeEditorSurface
                content={content}
                onChange={setContent}
                markdownPreview={markdownPreview}
                isMarkdownFile={isMarkdownFile}
                isDarkMode={isDarkMode}
                fontSize={fontSize}
                showLineNumbers={showLineNumbers}
                extensions={extensions}
                gotoTarget={gotoTarget}
              />}
          </div>

          {!loading && !loadError && !previewKind && !isBinary && <CodeEditorFooter
            content={content}
            linesLabel={t('footer.lines')}
            charactersLabel={t('footer.characters')}
            shortcutsLabel={t('footer.shortcuts')}
          />}
        </div>
      </div>
    </>
  );
}
