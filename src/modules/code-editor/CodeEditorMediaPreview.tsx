import { RotateCw } from 'lucide-react';
import { useEffect, useState } from 'react';

import { api } from '@/shared/api';
import type { CodeEditorFile, PreviewKind } from '@/shared/types';
import { getPreviewMimeType } from '@/modules/code-editor/utils/previewableFile';

type CodeEditorMediaPreviewProps = {
  file: CodeEditorFile;
  kind: PreviewKind;
  // DB projectId used to build the raw-content URL; falls back to projectPath
  // for older callers, mirroring useCodeEditorDocument.
  projectId?: string;
  labels: {
    loading: string;
    error: string;
    retry?: string;
    openInNewTab: string;
    fullscreen: string;
    exitFullscreen: string;
    close: string;
  };
};

// Reject a "PDF" whose bytes aren't actually a PDF before handing it to the
// same-origin iframe, so a mislabeled HTML/SVG file can't run in the app origin.
const PDF_HEADER_SCAN_BYTES = 1024;

const looksLikePdf = async (blob: Blob): Promise<boolean> => {
  const header = await blob.slice(0, PDF_HEADER_SCAN_BYTES).arrayBuffer();
  // PDFs must contain the "%PDF-" marker at the very start of the file.
  return new TextDecoder('latin1').decode(header).includes('%PDF-');
};

async function readPreviewErrorDetail(response: Response): Promise<string | null> {
  try {
    const data = await response.json() as { error?: unknown };
    if (typeof data?.error === 'string' && data.error.trim()) {
      return data.error.trim();
    }
    if (typeof data?.error === 'object' && data.error !== null && 'message' in data.error) {
      const message = (data.error as { message?: unknown }).message;
      if (typeof message === 'string' && message.trim()) {
        return message.trim();
      }
    }
  } catch {
    // Non-JSON responses fall back to the HTTP status below.
  }
  return response.status ? `HTTP ${response.status}` : null;
}

/** Used by CodeEditor to render image, PDF, audio and streaming video previews. */
export default function CodeEditorMediaPreview({
  file,
  kind,
  projectId,
  labels,
}: CodeEditorMediaPreviewProps) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Carries the server or decoder reason (such as "File not found") so users
  // can tell a not-yet-written file apart from a permission failure.
  const [errorDetail, setErrorDetail] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // Incremented by the Retry button to re-run the fetch for the same file once
  // a background command finishes writing it.
  const [retryCount, setRetryCount] = useState(0);
  // Identifies which file the current `url` was loaded for. Rendering is gated on
  // this so a blob from a previously-opened file can never show under the new
  // file (the editor reuses this component instance across files).
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const sourceKey = `${projectId ?? ''}:${file.path}:${kind}`;

  useEffect(() => {
    if (!projectId) {
      setUrl(null);
      setLoadedKey(null);
      setError(labels.error);
      setErrorDetail(null);
      setLoading(false);
      return;
    }

    let objectUrl: string | null = null;
    const controller = new AbortController();

    const loadMedia = async () => {
      try {
        setLoading(true);
        setError(null);
        setErrorDetail(null);
        setUrl(null);

        if (kind === 'video') {
          const streamUrl = await api.getVideoPreviewUrl(projectId, file.path, controller.signal);
          if (!controller.signal.aborted) {
            setUrl(streamUrl);
            setLoadedKey(sourceKey);
          }
          return;
        }

        // The content endpoint requires the auth header, so we fetch the bytes
        // ourselves and hand the media element a blob URL instead of a bare src.
        const response = await api.readFileBlob(projectId, file.path, { signal: controller.signal });

        if (!response.ok) {
          const detail = await readPreviewErrorDetail(response);
          throw new Error(detail || `Request failed with status ${response.status}`);
        }

        const blob = await response.blob();

        // Pick the MIME type to expose to the browser. Preserve a valid
        // Content-Type from the server, but supply an extension-specific
        // default when it is missing or generic (application/octet-stream),
        // otherwise formats like webm/ogg/flac/svg won't render.
        const fallbackMime = getPreviewMimeType(file.name);
        const isGenericType = !blob.type || blob.type === 'application/octet-stream';
        let outType = isGenericType ? (fallbackMime ?? blob.type) : blob.type;

        if (kind === 'pdf') {
          // The PDF renders in a same-origin <iframe>, so verify the bytes are
          // really a PDF and pin the type to application/pdf. That forces the
          // browser's PDF handler and prevents a mislabeled HTML/SVG file from
          // executing scripts in the app's origin.
          if (!(await looksLikePdf(blob))) {
            throw new Error('File is not a valid PDF');
          }
          outType = 'application/pdf';
        }

        const typed = outType && outType !== blob.type ? new Blob([blob], { type: outType }) : blob;
        objectUrl = URL.createObjectURL(typed);

        // The cleanup may have already run (deps changed during an await), in
        // which case it revoked nothing because objectUrl was still null. Don't
        // publish a URL the cleanup will never revoke — drop it ourselves.
        if (controller.signal.aborted) {
          URL.revokeObjectURL(objectUrl);
          objectUrl = null;
          return;
        }

        setUrl(objectUrl);
        setLoadedKey(sourceKey);
      } catch (loadError: unknown) {
        if (controller.signal.aborted) {
          return;
        }
        console.error('Error loading preview:', loadError);
        setError(labels.error);
        setErrorDetail(loadError instanceof Error && loadError.message ? loadError.message : null);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };

    loadMedia();

    return () => {
      controller.abort();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  // Depend on `file` (useEditorSidebar allocates a fresh object per click) and
  // `retryCount` so re-clicking the same link or clicking Retry re-fetches.
  }, [file, file.path, file.name, projectId, kind, sourceKey, labels.error, retryCount]);

  // Only expose the source once it matches the file currently being shown, so a
  // stale URL from the previous file is never rendered during a switch.
  const currentUrl = url && loadedKey === sourceKey ? url : null;

  // SVGs render safely inline via <img> (scripts don't execute there), but the
  // open-in-new-tab link is a top-level navigation. A blob URL inherits the
  // app's origin, so a user-controlled SVG with an embedded <script> would run
  // as same-origin script. Withhold the new-tab action for SVGs.
  const isSvg = getPreviewMimeType(file.name) === 'image/svg+xml';
  const canOpenInNewTab = Boolean(currentUrl) && !isSvg;

  const renderMedia = () => {
    if (!currentUrl) return null;
    switch (kind) {
      case 'image':
        return (
          <img
            src={currentUrl}
            alt={file.name}
            onError={() => { setUrl(null); setError(labels.error); }}
            className="max-h-full max-w-full object-contain"
          />
        );
      case 'pdf':
        // Not sandboxed on purpose: the browser's built-in PDF viewer refuses to
        // load inside a sandboxed frame (any `sandbox` value yields a broken
        // viewer). Script execution is instead prevented upstream by validating
        // the PDF magic bytes and pinning the blob's MIME type to application/pdf.
        return <iframe src={currentUrl} title={file.name} className="h-full w-full border-0 bg-white" />;
      case 'video':
        return (
          <video key={currentUrl} src={currentUrl} preload="metadata" controls className="max-h-full max-w-full" autoPlay={false} onError={() => { setUrl(null); setError(labels.error); }}>
            {labels.error}
          </video>
        );
      case 'audio':
        return (
          <div className="flex w-full max-w-xl flex-col items-center gap-4 px-6">
            <p className="max-w-full truncate text-sm text-muted-foreground">{file.name}</p>
            <audio src={currentUrl} controls className="w-full" onError={() => { setUrl(null); setError(labels.error); }}>
              {labels.error}
            </audio>
          </div>
        );
      default:
        return null;
    }
  };

  const previewBody = (
    <div className="relative flex h-full w-full flex-col items-center justify-center bg-muted/30 p-2">
      {loading && (
        <div className="text-sm text-muted-foreground">{labels.loading}</div>
      )}

      {!loading && currentUrl && renderMedia()}

      {!loading && !currentUrl && (
        <div className="flex flex-col items-center gap-3 p-8 text-center text-muted-foreground">
          <p className="text-sm">{error || labels.error}</p>
          {errorDetail && <p className="text-xs text-red-600 dark:text-red-400">{errorDetail}</p>}
          <p className="break-all text-xs">{file.path}</p>
          {projectId && (
            <button
              type="button"
              onClick={() => setRetryCount((count) => count + 1)}
              className="press mt-1 inline-flex items-center gap-1.5 rounded-full bg-card px-3.5 py-1.5 text-xs font-medium text-foreground shadow-raised hover:bg-accent"
            >
              <RotateCw className="h-3.5 w-3.5" />
              {labels.retry || 'Retry'}
            </button>
          )}
        </div>
      )}
    </div>
  );

  return (
    <div className="relative h-full min-h-0">
      {canOpenInNewTab && currentUrl && (
        <a href={currentUrl} target="_blank" rel="noopener noreferrer"
          className="press absolute right-3 top-3 z-10 rounded-full bg-card/90 px-3 py-2 text-xs shadow-raised backdrop-blur"
          aria-label={labels.openInNewTab}>{labels.openInNewTab}</a>
      )}
      {previewBody}
    </div>
  );
}
