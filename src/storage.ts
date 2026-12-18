import type { Envelope, VaultMeta } from './crypto';

export interface Config { enabledOrigins: string[]; ignoredForms: string[]; debug: boolean; }
const defaultConfig: Config = { enabledOrigins: [], ignoredForms: [], debug: false };
const VAULT_LOCK_MINUTES_KEY = 'vaultLockMinutes';
const VAULT_AUTO_LOCK_DISABLED_KEY = 'vaultAutoLockDisabled';
const SUBMISSION_PROMPT_KEY = 'submissionPrompt';
const FILL_ON_SELECTION_KEY = 'fillOnSelection';
const IGNORED_URL_PATTERNS_KEY = 'ignoredUrlPatterns';
export const MINUTE_MS = 60_000;
export const DEFAULT_VAULT_LOCK_MINUTES = 8 * 60;
export const DEFAULT_SUBMISSION_PROMPT_SECONDS = 3;
export const MAX_SUBMISSION_PROMPT_SECONDS = Math.floor(2_147_483_647 / 1000);

interface SubmissionPromptSettings { enabled: boolean; seconds: number; }

export async function getFillOnSelection(): Promise<boolean> {
  return (await getLocal<boolean>(FILL_ON_SELECTION_KEY)) === true;
}

export async function setFillOnSelection(enabled: boolean): Promise<void> {
  await setLocal({ [FILL_ON_SELECTION_KEY]: enabled });
}

function isSubmissionPromptSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_SUBMISSION_PROMPT_SECONDS;
}

export async function getSubmissionPromptSettings(): Promise<SubmissionPromptSettings> {
  const stored = await getLocal<Partial<SubmissionPromptSettings>>(SUBMISSION_PROMPT_KEY);
  return {
    enabled: stored?.enabled === true,
    seconds: isSubmissionPromptSeconds(stored?.seconds) ? stored.seconds : DEFAULT_SUBMISSION_PROMPT_SECONDS,
  };
}

export async function setSubmissionPromptSettings(settings: SubmissionPromptSettings): Promise<void> {
  if (!isSubmissionPromptSeconds(settings.seconds)) throw new Error('Enter a valid duration in whole seconds (at least 1).');
  await setLocal({ [SUBMISSION_PROMPT_KEY]: settings });
}

export function isVaultLockMinutes(value: unknown): value is number {
  return typeof value === 'number' && value >= 1 && Number.isSafeInteger(value) && Number.isSafeInteger(Date.now() + value * MINUTE_MS);
}

export async function getVaultLockMinutes(): Promise<number> {
  const value = await getLocal<unknown>(VAULT_LOCK_MINUTES_KEY);
  return isVaultLockMinutes(value) ? value : DEFAULT_VAULT_LOCK_MINUTES;
}

export async function setVaultLockMinutes(minutes: number): Promise<void> {
  if (!isVaultLockMinutes(minutes)) throw new Error('Enter a valid timeout in whole minutes (at least 1).');
  await setLocal({ [VAULT_LOCK_MINUTES_KEY]: minutes });
}

export async function getVaultAutoLockDisabled(): Promise<boolean> {
  return (await getLocal<boolean>(VAULT_AUTO_LOCK_DISABLED_KEY)) === true;
}

export async function setVaultAutoLockDisabled(disabled: boolean): Promise<void> {
  if (typeof disabled !== 'boolean') throw new Error('Choose whether to disable automatic vault locking.');
  await setLocal({ [VAULT_AUTO_LOCK_DISABLED_KEY]: disabled });
}

export async function getLocal<T>(key: string): Promise<T | undefined> {
  const result = await chrome.storage.local.get(key);
  return result[key] as T | undefined;
}
export async function setLocal(values: Record<string, unknown>): Promise<void> { await chrome.storage.local.set(values); }
export async function removeLocal(keys: string | string[]): Promise<void> { await chrome.storage.local.remove(keys); }
export async function getSession<T>(key: string): Promise<T | undefined> {
  const result = await chrome.storage.session.get(key);
  return result[key] as T | undefined;
}
export async function setSession(values: Record<string, unknown>): Promise<void> { await chrome.storage.session.set(values); }
export async function clearSession(keys: string | string[]): Promise<void> { await chrome.storage.session.remove(keys); }

export async function getConfig(): Promise<Config> { return { ...defaultConfig, ...(await getLocal<Config>('config')) }; }
export async function setConfig(config: Config): Promise<void> { await setLocal({ config }); }
export async function getIgnoredUrlPatterns(): Promise<string[]> { return (await getLocal<string[]>(IGNORED_URL_PATTERNS_KEY)) ?? []; }
export async function setIgnoredUrlPatterns(patterns: string[]): Promise<void> { await setLocal({ [IGNORED_URL_PATTERNS_KEY]: patterns }); }
export async function getVaultMeta(): Promise<VaultMeta | undefined> { return getLocal<VaultMeta>('vaultMeta'); }
export async function setVaultMeta(meta: VaultMeta): Promise<void> { await setLocal({ vaultMeta: meta }); }

export async function getEntryIds(): Promise<string[]> { return (await getLocal<string[]>('entryIds')) ?? []; }
export async function setEntryIds(ids: string[]): Promise<void> { await setLocal({ entryIds: ids }); }
export async function getEntryEnvelope(id: string): Promise<Envelope | undefined> { return getLocal<Envelope>(`entry:${id}`); }
export async function setEntryEnvelope(id: string, envelope: Envelope): Promise<void> { await setLocal({ [`entry:${id}`]: envelope }); }
export async function deleteEntryEnvelope(id: string): Promise<void> { await removeLocal(`entry:${id}`); }
export async function addEntryEnvelopes(entries: Envelope[], existingIds: string[]): Promise<void> {
  const values: Record<string, unknown> = {
    entryIds: [...entries.map((entry) => entry.recordId), ...existingIds],
  };
  for (const entry of entries) values[`entry:${entry.recordId}`] = entry;
  await setLocal(values);
}

export async function getDraftIds(): Promise<string[]> { return (await getSession<string[]>('draftIds')) ?? []; }
export async function setDraftIds(ids: string[]): Promise<void> { await setSession({ draftIds: ids }); }
export async function getDraftEnvelope(id: string): Promise<Envelope | undefined> { return getSession<Envelope>(`draft:${id}`); }
export async function setDraftEnvelope(id: string, envelope: Envelope): Promise<void> { await setSession({ [`draft:${id}`]: envelope }); }
export async function deleteDraftEnvelope(id: string): Promise<void> { await clearSession(`draft:${id}`); }
