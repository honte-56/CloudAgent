import { useEffect, useState } from 'react';
import { FileIcon, XIcon } from 'lucide-react';

import type { AttachmentUploadState } from '@/shared/types';
import { ImageLightbox } from '@/modules/chat/transcript/ChatMessageImages';

type ComposerAttachmentProps = {
  file: File;
  onRemove: () => void;
  error?: string;
  onRetry?: () => void;
  uploadState?: AttachmentUploadState;
};

const formatFileSize = (size: number) => {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
};

/**
 * Rendered by chat's ChatComposer for each pending attachment, showing its
 * thumbnail or file chip, upload progress and remove control.
 */
const ComposerAttachment = ({ file, onRemove, error, uploadState, onRetry }: ComposerAttachmentProps) => {
  const [preview, setPreview] = useState<string | undefined>(undefined);
  const [expanded, setExpanded] = useState(false);
  const isImage = file.type.startsWith('image/');

  useEffect(() => {
    if (!isImage) {
      setPreview(undefined);
      return;
    }
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file, isImage]);

  return (
    <div className="group relative max-w-full">
      {isImage ? (
        <button
          type="button"
          onClick={() => preview && setExpanded(true)}
          aria-label={`Expand ${file.name}`}
          className="block overflow-hidden rounded-xl border border-border/50 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary/60"
        >
          {preview
            ? <img src={preview} alt={file.name} className="h-20 w-20 cursor-zoom-in object-cover" />
            : <div className="h-20 w-20 animate-pulse bg-muted" />}
        </button>
      ) : (
        <div className="flex h-20 w-56 max-w-full items-center gap-3 rounded-xl border border-border/50 bg-background/80 px-3 shadow-sm">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <FileIcon className="h-5 w-5" aria-hidden />
          </div>
          <div className="min-w-0">
            <p className="truncate text-sm font-medium text-foreground" title={file.name}>{file.name}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">{formatFileSize(uploadState?.storedSize ?? file.size)}</p>
          </div>
        </div>
      )}
      {uploadState && ['compressing', 'uploading'].includes(uploadState.status) && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-xl bg-black/55" role="progressbar"
          aria-label={`Uploading ${file.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(uploadState.progress)}>
          <svg className="h-9 w-9 -rotate-90 text-white" viewBox="0 0 36 36" aria-hidden>
            <circle cx="18" cy="18" r="14" fill="none" stroke="currentColor" strokeWidth="3" opacity="0.25" />
            <circle cx="18" cy="18" r="14" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"
              strokeDasharray="87.96" strokeDashoffset={87.96 * (1 - Math.max(3, uploadState.progress) / 100)} />
          </svg>
          <span className="absolute text-[9px] font-medium text-white">{Math.round(uploadState.progress)}%</span>
        </div>
      )}
      {error && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-xl bg-red-500/50">
          <svg className="h-6 w-6 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
          </svg>
        </div>
      )}
      {uploadState?.status === 'error' && onRetry && <button type="button" onClick={onRetry}
        className="absolute inset-x-1 bottom-1 rounded bg-background px-2 py-1 text-xs text-foreground" aria-label={`Retry ${file.name}`}>重试上传</button>}
      <button
        type="button"
        onClick={onRemove}
        className="absolute z-10 -right-1.5 -top-1.5 rounded-full border border-border/40 bg-background/90 p-1 text-foreground shadow-sm backdrop-blur transition-opacity hover:bg-background focus:opacity-100"
        aria-label={`Remove ${file.name}`}
      >
        <XIcon className="h-3 w-3" aria-hidden />
      </button>
      {expanded && preview && (
        <ImageLightbox src={preview} alt={file.name} onClose={() => setExpanded(false)} />
      )}
    </div>
  );
};

export default ComposerAttachment;
