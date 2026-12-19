import type { FillingsBackup, SharedFillings } from './backup';
import type { FieldValue, FillResult, FormIdentity, FormSnapshot, MatchField, MatchSummary, PendingDraft, SavedFilling, SiteStatus } from './types';

export type Message =
  | { type: 'GET_SITE_STATUS'; requestId: string; tabUrl?: string }
  | { type: 'SET_DEBUG'; requestId: string; enabled: boolean }
  | { type: 'ENABLE_SITE_INTENT'; requestId: string; tabUrl?: string }
  | { type: 'CANCEL_ENABLE_SITE_INTENT'; requestId: string }
  | { type: 'ENABLE_SITE'; requestId: string; tabUrl?: string; permissionGranted?: boolean }
  | { type: 'DISABLE_SITE'; requestId: string; tabUrl?: string }
  | { type: 'UNLOCK_VAULT'; requestId: string; passphrase: string }
  | { type: 'LOCK_VAULT'; requestId: string }
  | { type: 'SET_VAULT_LOCK_MINUTES'; requestId: string; minutes: number }
  | { type: 'SET_VAULT_AUTO_LOCK_DISABLED'; requestId: string; disabled: boolean }
  | { type: 'GET_FILL_ON_SELECTION'; requestId: string }
  | { type: 'LIST_MATCHES'; requestId: string; form: FormIdentity; fields?: MatchField[] }
  | { type: 'CAPTURE_FORM'; requestId: string; form: FormSnapshot; saveDraft?: boolean }
  | { type: 'SUBMISSION_OBSERVED'; requestId: string; form: FormSnapshot }
  | { type: 'GET_PENDING_SUBMISSION'; requestId: string; origin?: string }
  | { type: 'SAVE_FILLING'; requestId: string; draftId?: string; filling?: SavedFilling; name?: string; excludedKeys?: string[]; waitAfterFillMs?: number; fieldWaitAfterFillMs?: Record<string, number | null> }
  | { type: 'UPDATE_FILLING'; requestId: string; id: string; name?: string; url?: string; excludedKeys?: string[]; fieldValues?: Record<string, FieldValue>; fieldOrder?: string[]; waitAfterFillMs?: number; fieldWaitAfterFillMs?: Record<string, number | null> }
  | { type: 'DELETE_FILLING'; requestId: string; id: string }
  | { type: 'DELETE_SITE_FILLINGS'; requestId: string; origin: string }
  | { type: 'CLEAR_VAULT'; requestId: string }
  | { type: 'LIST_LIBRARY'; requestId: string }
  | { type: 'EXPORT_BACKUP'; requestId: string }
  | { type: 'IMPORT_BACKUP'; requestId: string; json: string }
  | { type: 'EXPORT_FILLINGS'; requestId: string; ids: string[] }
  | { type: 'IMPORT_FILLINGS'; requestId: string; json: string }
  | { type: 'GET_DRAFT'; requestId: string; id: string }
  | { type: 'DISMISS_DRAFT'; requestId: string; id: string }
  | { type: 'IGNORE_FORM'; requestId: string; form: FormIdentity }
  | { type: 'IGNORE_CURRENT_URL'; requestId: string }
  | { type: 'LIST_IGNORED_URLS'; requestId: string }
  | { type: 'SET_IGNORED_URLS'; requestId: string; patterns: string[]; previousPatterns: string[] }
  | { type: 'START_FILL'; requestId: string; id: string; form: FormIdentity; fields?: MatchField[] }
  | { type: 'CANCEL_FILL'; requestId: string; tabId?: number }
  | { type: 'OPEN_LIBRARY'; requestId: string; draftId?: string; fillingId?: string };

export type Response = {
  ok: true;
  requestId?: string;
  status?: SiteStatus;
  matches?: MatchSummary[];
  filling?: SavedFilling;
  fillings?: SavedFilling[];
  backup?: FillingsBackup;
  sharedFillings?: SharedFillings;
  importedCount?: number;
  skippedCount?: number;
  draft?: PendingDraft;
  drafts?: PendingDraft[];
  draftId?: string;
  pendingForm?: FormIdentity;
  ignoredUrlPatterns?: string[];
  ignoredUrlSources?: string[];
  submissionPromptSeconds?: number;
  fillOnSelection?: boolean;
  fill?: FillResult;
  message?: string;
} | { ok: false; requestId?: string; error: string };

export function newRequestId(): string {
  return crypto.randomUUID();
}

export function isMessage(value: unknown): value is Message {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.type === 'string' && typeof candidate.requestId === 'string';
}

export function sendMessage<T extends Response>(message: Message): Promise<T> {
  return new Promise((resolve) => {
    const timeout = message.type === 'UNLOCK_VAULT' ? setTimeout(() => resolve({ ok: false, requestId: message.requestId, error: 'Unlock timed out. Try again to reconnect.' } as T), 10_000) : undefined;
    try {
      chrome.runtime.sendMessage(message, (response: T) => {
        clearTimeout(timeout);
        if (chrome.runtime.lastError) resolve({ ok: false, requestId: message.requestId, error: chrome.runtime.lastError.message ?? 'Extension unavailable' } as T);
        else resolve(response ?? ({ ok: false, requestId: message.requestId, error: 'Empty response' } as T));
      });
    } catch (error) {
      clearTimeout(timeout);
      resolve({ ok: false, requestId: message.requestId, error: error instanceof Error ? error.message : 'Extension unavailable' } as T);
    }
  });
}

export function responseError(error: unknown): Response {
  return { ok: false, error: error instanceof Error ? error.message : String(error) };
}
