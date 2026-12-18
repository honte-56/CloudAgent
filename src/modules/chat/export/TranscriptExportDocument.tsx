import { I18nextProvider } from 'react-i18next';

import { i18n } from '@/modules/i18n';
import type { DiffLine, LLMProvider, Project, TimelineItem } from '@/shared/types';
import { TranscriptRenderContext } from '@/modules/chat/context/TranscriptRenderContext';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import ToolGroupContainer from '@/modules/chat/transcript/ToolGroupContainer';
import { deriveTimelineRows, isTimelineToolGroupRow } from '@/modules/chat/utils/timelineRows';

type TranscriptExportDocumentProps = {
  items: TimelineItem[];
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  provider: LLMProvider | string;
  selectedProject?: Project | null;
};

/**
 * Used by `buildTranscriptHtml` to render the real `MessageComponent` /
 * `ToolGroupContainer` tree statically for self-contained HTML exports.
 */
export function TranscriptExportDocument({
  items,
  createDiff,
  provider,
  selectedProject,
}: TranscriptExportDocumentProps) {
  const rows = deriveTimelineRows(items, true);
  let previousItem: TimelineItem | null = null;

  return (
    <I18nextProvider i18n={i18n}>
      <TranscriptRenderContext.Provider value={{ isExporting: true }}>
        <div className="chat-export-transcript">
          {rows.map((row) => {
            if (isTimelineToolGroupRow(row)) {
              const groupPrev = previousItem;
              previousItem = row.items[row.items.length - 1] ?? previousItem;
              return (
                <ToolGroupContainer
                  key={row.id}
                  group={row}
                  prevItem={groupPrev}
                  createDiff={createDiff}
                  showRawParameters={false}
                  showThinking
                  selectedProject={selectedProject}
                  provider={provider}
                />
              );
            }

            const itemPrev = previousItem;
            previousItem = row;
            return (
              <MessageComponent
                key={row.id}
                item={row}
                prevItem={itemPrev}
                createDiff={createDiff}
                showRawParameters={false}
                showThinking
                selectedProject={selectedProject}
                provider={provider}
              />
            );
          })}
        </div>
      </TranscriptRenderContext.Provider>
    </I18nextProvider>
  );
}
