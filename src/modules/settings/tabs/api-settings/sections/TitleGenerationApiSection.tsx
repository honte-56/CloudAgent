import { useEffect, useState } from 'react';
import { CheckCircle2, Eye, EyeOff, Loader2, Sparkles, XCircle } from 'lucide-react';

import SettingsToggle from '@/modules/settings/SettingsToggle';
import { api } from '@/shared/api';
import type { TitleGenerationSettingsView } from '@/shared/types';
import { Button, Input } from '@/shared/ui';

type FeedbackState = {
  kind: 'success' | 'error';
  message: string;
} | null;

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = await response.json() as { error?: string; message?: string };
    return body.error || body.message || fallback;
  } catch {
    return fallback;
  }
}

/** Rendered by CredentialsSettingsTab to configure the lightweight fallback API for automatic session titles. */
export default function TitleGenerationApiSection() {
  // Tracks whether initial title-generation settings are still loading from the server.
  const [loading, setLoading] = useState(true);
  // Controls whether lightweight-API fallback title generation is enabled for new sessions.
  const [enabled, setEnabled] = useState(false);
  // Stores the editable OpenAI-compatible base URL input.
  const [baseUrl, setBaseUrl] = useState('');
  // Stores the editable model identifier used for concise title summarization.
  const [model, setModel] = useState('');
  // Stores a newly entered API key; left empty when preserving the previously saved key.
  const [apiKeyInput, setApiKeyInput] = useState('');
  // Reflects whether the server currently holds a saved API key.
  const [hasSavedApiKey, setHasSavedApiKey] = useState(false);
  // Displays a masked preview of the saved API key so users can verify which key is active.
  const [apiKeyPreview, setApiKeyPreview] = useState('');
  // Toggles plaintext visibility for the API key input field.
  const [showApiKey, setShowApiKey] = useState(false);
  // Tracks whether a save request is currently in flight.
  const [saving, setSaving] = useState(false);
  // Tracks whether a connection test request is currently in flight.
  const [testing, setTesting] = useState(false);
  // Holds the latest save or test feedback banner for the user.
  const [feedback, setFeedback] = useState<FeedbackState>(null);

  const applyServerSettings = (settings: TitleGenerationSettingsView) => {
    setEnabled(settings.enabled);
    setBaseUrl(settings.baseUrl);
    setModel(settings.model);
    setHasSavedApiKey(settings.hasApiKey);
    setApiKeyPreview(settings.apiKeyPreview);
    setApiKeyInput('');
  };

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const response = await api.settings.titleGeneration();
        if (!response.ok) {
          throw new Error(await readErrorMessage(response, '加载自动标题配置失败'));
        }
        const data = await response.json() as { settings?: TitleGenerationSettingsView };
        if (!cancelled && data.settings) {
          applyServerSettings(data.settings);
        }
      } catch (error) {
        if (!cancelled) {
          setFeedback({
            kind: 'error',
            message: error instanceof Error ? error.message : '加载自动标题配置失败',
          });
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleSave = async () => {
    setSaving(true);
    setFeedback(null);
    try {
      const response = await api.settings.updateTitleGeneration({
        enabled,
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
      });
      if (!response.ok) {
        throw new Error(await readErrorMessage(response, '保存配置失败'));
      }
      const data = await response.json() as { settings?: TitleGenerationSettingsView };
      if (data.settings) {
        applyServerSettings(data.settings);
      }
      setFeedback({ kind: 'success', message: '自动标题 API 配置已保存' });
    } catch (error) {
      setFeedback({
        kind: 'error',
        message: error instanceof Error ? error.message : '保存配置失败',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleClearKey = async () => {
    setSaving(true);
    setFeedback(null);
    try {
      const response = await api.settings.updateTitleGeneration({
        enabled: false,
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        clearApiKey: true,
      });
      if (!response.ok) {
        throw new Error(await readErrorMessage(response, '清除 API Key 失败'));
      }
      const data = await response.json() as { settings?: TitleGenerationSettingsView };
      if (data.settings) {
        applyServerSettings(data.settings);
      }
      setFeedback({ kind: 'success', message: '已清除保存的 API Key 并暂停自动兜底' });
    } catch (error) {
      setFeedback({
        kind: 'error',
        message: error instanceof Error ? error.message : '清除 API Key 失败',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setFeedback(null);
    try {
      const response = await api.settings.testTitleGeneration({
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
      });
      if (!response.ok) {
        throw new Error(await readErrorMessage(response, '连通性测试失败'));
      }
      const data = await response.json() as { title?: string };
      setFeedback({
        kind: 'success',
        message: data.title ? `连接成功，示例标题：「${data.title}」` : '连接成功',
      });
    } catch (error) {
      setFeedback({
        kind: 'error',
        message: error instanceof Error ? error.message : '连通性测试失败',
      });
    } finally {
      setTesting(false);
    }
  };

  if (loading) {
    return (
      <div className="rounded-lg border bg-card p-4 text-sm text-muted-foreground">
        正在加载自动标题 API 配置…
      </div>
    );
  }

  return (
    <div>
      <div className="mb-3 flex items-center justify-between gap-4">
        <div className="flex items-center gap-2">
          <Sparkles className="h-5 w-5" />
          <h3 className="text-lg font-semibold">自动生成会话标题（轻量 API）</h3>
        </div>
        <SettingsToggle
          checked={enabled}
          onChange={setEnabled}
          ariaLabel="启用轻量 API 自动生成会话标题"
        />
      </div>

      <p className="mb-4 text-sm text-muted-foreground">
        优先使用 Claude、Antigravity、OpenCode 原生标题；当新会话未获得原生标题时（例如 Codex、Cursor），
        首轮对话结束后由 OpenAI 兼容轻量 API 异步总结短标题。不影响历史会话，也不会覆盖手动重命名。
      </p>

      <div className="space-y-3 rounded-lg border bg-card p-4">
        <div>
          <label htmlFor="title-gen-base-url" className="mb-1 block text-xs font-medium text-muted-foreground">
            Base URL（OpenAI 兼容）
          </label>
          <Input
            id="title-gen-base-url"
            placeholder="https://api.openai.com/v1"
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
            autoComplete="off"
          />
        </div>

        <div>
          <label htmlFor="title-gen-model" className="mb-1 block text-xs font-medium text-muted-foreground">
            模型名称
          </label>
          <Input
            id="title-gen-model"
            placeholder="例如 gpt-4o-mini / gemini-2.5-flash / deepseek-chat"
            value={model}
            onChange={(event) => setModel(event.target.value)}
            autoComplete="off"
          />
        </div>

        <div>
          <div className="mb-1 flex items-center justify-between">
            <label htmlFor="title-gen-api-key" className="block text-xs font-medium text-muted-foreground">
              API Key
            </label>
            {hasSavedApiKey && (
              <span className="text-xs text-muted-foreground">
                已保存：{apiKeyPreview}
              </span>
            )}
          </div>
          <div className="flex gap-2">
            <div className="relative flex-1">
              <Input
                id="title-gen-api-key"
                type={showApiKey ? 'text' : 'password'}
                placeholder={hasSavedApiKey ? '留空则沿用已保存的 API Key' : '输入 API Key'}
                value={apiKeyInput}
                onChange={(event) => setApiKeyInput(event.target.value)}
                autoComplete="new-password"
                className="pr-9"
              />
              <button
                type="button"
                aria-label={showApiKey ? '隐藏 API Key' : '显示 API Key'}
                onClick={() => setShowApiKey((prev) => !prev)}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                {showApiKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
            {hasSavedApiKey && (
              <Button variant="outline" size="sm" onClick={handleClearKey} disabled={saving || testing}>
                清除 Key
              </Button>
            )}
          </div>
        </div>

        {feedback && (
          <div
            role="status"
            className={
              feedback.kind === 'success'
                ? 'flex items-center gap-2 rounded-md bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300'
                : 'flex items-center gap-2 rounded-md bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300'
            }
          >
            {feedback.kind === 'success'
              ? <CheckCircle2 className="h-4 w-4 flex-shrink-0" />
              : <XCircle className="h-4 w-4 flex-shrink-0" />}
            <span>{feedback.message}</span>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button size="sm" onClick={handleSave} disabled={saving || testing}>
            {saving && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
            保存配置
          </Button>
          <Button variant="outline" size="sm" onClick={handleTest} disabled={saving || testing}>
            {testing && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
            测试连接
          </Button>
        </div>
      </div>
    </div>
  );
}
