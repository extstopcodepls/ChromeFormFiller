import { parseBackup, parseSharedFillings, prepareSharedFilling, valueMatchesKind } from './backup';
import type { Message, Response } from './messages';
import { isMessage } from './messages';
import { createVault, decryptRecord, encryptRecord, fromSessionKey, toSessionKey, unlockVault, type Envelope, type VaultMeta } from './crypto';
import { addEntryEnvelopes, deleteDraftEnvelope, deleteEntryEnvelope, getConfig, getDraftEnvelope, getDraftIds, getEntryEnvelope, getEntryIds, getFillOnSelection, getIgnoredUrlPatterns, getSession, getSubmissionPromptSettings, getVaultAutoLockDisabled, getVaultLockMinutes, getVaultMeta, MINUTE_MS, removeLocal, setConfig, setDraftEnvelope, setDraftIds, setEntryEnvelope, setEntryIds, setIgnoredUrlPatterns, setSession, setVaultAutoLockDisabled, setVaultLockMinutes, setVaultMeta } from './storage';
import { exactUrlPattern, isUrlPattern, urlPatternSource } from './ignored-urls';
import { explainSnapshotMatch, fieldMatchKeys, matchesForForm, matchesForSnapshot, suggestedName, sameForm } from './matching';
import { normalizeWaitAfterFillMs, normalizeWaitAfterFillOverrideMs } from './delay';
import { captureFilePaths, replay, safeDebugReason } from './replay';
import type { FormSnapshot, PendingDraft, SavedFilling, SiteStatus } from './types';

const SESSION_KEY = 'sessionDataKey';
const ACTIVITY_KEY = 'activityAt';
const VAULT_LOCK_ALARM = 'form-filler-vault-lock';
const DRAFT_TTL = 15 * 60 * 1000;
const MAX_CAPTURE = 1024 * 1024;
const PENDING_ENABLE_KEY = 'pendingEnableOrigin';
let dataKey: Uint8Array | undefined;
let vaultStateQueue: Promise<unknown> = Promise.resolve();
let entryQueue: Promise<unknown> = Promise.resolve();
const cancelTabs = new Set<number>();
const queues = new Map<number, Promise<unknown>>();
const originRegistrations = new Map<string, Promise<void>>();

function originFromUrl(url?: string): string | undefined {
  if (!url) return undefined;
  try { const parsed = new URL(url); return ['http:', 'https:'].includes(parsed.protocol) ? parsed.origin : undefined; } catch { return undefined; }
}
function parseFillingUrl(value: string): { origin: string; pathname: string } {
  try {
    const url = /^https?:\/\//i.test(value.trim()) ? new URL(value.trim()) : undefined;
    if (url && !url.username && !url.password) return { origin: url.origin, pathname: url.pathname };
  } catch {
    // Report invalid URLs through the same editor error.
  }
  throw new Error('Enter a full HTTP or HTTPS URL without credentials.');
}
function permissionPattern(origin: string): string { const parsed = new URL(origin); return `${parsed.protocol}//${parsed.hostname}/*`; }
function formKey(form: FormSnapshot['form']): string { return `${form.origin}|${form.pathname}|${form.formId}|${form.formName}|${form.formIndex ?? ''}|${form.fingerprint}`; }
function fieldSummary(field: SavedFilling['fields'][number]): string { const value = field.value; if (value.tag === 'file') return value.files.map((file) => file.name).join(', ') || '(empty file selection)'; if (value.tag === 'options') return value.values.join(', ') || '(empty selection)'; if (value.tag === 'boolean') return String(value.value); if (value.tag === 'radio') return value.value ?? '(none selected)'; return value.value || '(empty)'; }
function fieldWithWait(field: SavedFilling['fields'][number], waits: Record<string, number | null> | undefined): SavedFilling['fields'][number] {
  if (!waits || !Object.prototype.hasOwnProperty.call(waits, field.descriptor.key)) return field;
  const waitAfterFillMs = normalizeWaitAfterFillOverrideMs(waits[field.descriptor.key]);
  return waitAfterFillMs === undefined ? { ...field, waitAfterFillMs: undefined } : { ...field, waitAfterFillMs };
}
function serializedFieldSummary(field: SavedFilling['fields'][number], fieldIndex: number): Record<string, unknown> { return { fieldIndex, resultKey: field.descriptor.key, kind: field.descriptor.kind, included: field.included, matchKeys: fieldMatchKeys(field.descriptor) }; }
async function enabled(origin: string): Promise<boolean> { return (await getConfig()).enabledOrigins.includes(origin); }
// Key, activity, and lock broadcasts must change together. A status check must
// not expire a key while its unlock is still being written to session storage.
function withVaultState<T>(operation: () => Promise<T>): Promise<T> {
  const current = vaultStateQueue.then(operation);
  vaultStateQueue = current.catch(() => undefined);
  return current;
}
function withEntries<T>(operation: () => Promise<T>): Promise<T> {
  const current = entryQueue.then(operation);
  entryQueue = current.catch(() => undefined);
  return current;
}
async function prepareUnlock(passphrase: string, timeoutMs: number): Promise<{ raw: Uint8Array; meta?: VaultMeta }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const existing = await getVaultMeta();
        if (existing) return { raw: await unlockVault(passphrase, existing) };
        const created = await createVault(passphrase);
        return { raw: created.dataKey, meta: created.meta };
      })(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Unlock timed out. Try again.')), timeoutMs); }),
    ]);
  } finally { clearTimeout(timer); }
}
async function unlockedNow(scheduleLock = false): Promise<boolean> {
  if (!dataKey) return false;
  const [disabled, last, minutes] = await Promise.all([getVaultAutoLockDisabled(), getSession<number>(ACTIVITY_KEY), getVaultLockMinutes()]);
  if (disabled) return true;
  const deadline = (last ?? 0) + minutes * MINUTE_MS;
  if (last !== undefined && Date.now() < deadline) {
    if (scheduleLock) await updateVaultLockAlarm(deadline);
    return true;
  }
  await lockVaultNow();
  return false;
}
async function updateVaultLockAlarm(deadline?: number): Promise<void> {
  try {
    if (deadline === undefined) await chrome.alarms.clear(VAULT_LOCK_ALARM);
    else await chrome.alarms.create(VAULT_LOCK_ALARM, { when: deadline });
  } catch (error) {
    console.warn('[Form Filler][worker]', 'Could not update the vault lock alarm.', error);
  }
}
async function unlocked(): Promise<boolean> { return withVaultState(unlockedNow); }
async function requireKey(): Promise<Uint8Array> { return withVaultState(requireKeyNow); }
async function requireKeyNow(): Promise<Uint8Array> {
  if (!(await unlockedNow()) || !dataKey) throw new Error('Unlock the vault to save or fill.');
  await setSession({ [ACTIVITY_KEY]: Date.now() });
  return dataKey;
}
async function allEntries(key: Uint8Array): Promise<SavedFilling[]> {
  return readEntries(key, await getEntryIds());
}
async function readEntries(key: Uint8Array, ids: string[], exportLabel?: string): Promise<SavedFilling[]> {
  const entries: SavedFilling[] = [];
  for (const id of ids) {
    const envelope = await getEntryEnvelope(id);
    if (!envelope) {
      if (exportLabel) throw new Error(`Could not export the ${exportLabel} because a saved filling could not be read.`);
      continue;
    }
    try {
      entries.push(await decryptRecord<SavedFilling>(key, envelope));
    } catch {
      if (exportLabel) throw new Error(`Could not export the ${exportLabel} because a saved filling could not be read.`);
    }
  }
  return entries;
}
async function pendingDrafts(key: Uint8Array): Promise<PendingDraft[]> {
  const ids = await getDraftIds(); const keep: string[] = []; const drafts: PendingDraft[] = [];
  for (const id of ids) { const envelope = await getDraftEnvelope(id); if (!envelope) continue; try { const draft = await decryptRecord<PendingDraft>(key, envelope); if (draft.expiresAt > Date.now()) { keep.push(id); drafts.push(draft); } else await deleteDraftEnvelope(id); } catch { await deleteDraftEnvelope(id); } }
  if (keep.length !== ids.length) await setDraftIds(keep); return drafts;
}
async function pendingSubmissionForTab(key: Uint8Array, tabId: number | undefined, origin: string | undefined): Promise<PendingDraft | undefined> {
  if (tabId === undefined) return undefined;
  const drafts = await pendingDrafts(key);
  return drafts.find((draft) => draft.submissionObserved && draft.sourceTabId === tabId && (!origin || draft.form.origin === origin));
}
async function saveDraft(snapshot: FormSnapshot, tabId: number | undefined, submissionObserved: boolean, pageUrl?: string): Promise<string> {
  const key = await requireKey();
  const encoded = new TextEncoder().encode(JSON.stringify(snapshot));
  if (encoded.byteLength > MAX_CAPTURE) throw new Error('This form snapshot is larger than the 1 MiB limit.');
  const now = Date.now(); const draft: PendingDraft = { ...snapshot, id: crypto.randomUUID(), sourceTabId: tabId, pageUrl, submissionObserved, expiresAt: now + DRAFT_TTL };
  const ids = await getDraftIds(); const old = await pendingDrafts(key);
  const nextIds = [draft.id, ...ids.filter((id) => old.some((item) => item.id === id))].slice(0, 20);
  for (const id of ids.slice(19)) await deleteDraftEnvelope(id);
  await setDraftEnvelope(draft.id, await encryptRecord(key, draft)); await setDraftIds(nextIds); return draft.id;
}
async function deleteDraftsForOrigin(key: Uint8Array, origin: string): Promise<void> { const drafts = await pendingDrafts(key); const remove = drafts.filter((draft) => draft.form.origin === origin); for (const draft of remove) await deleteDraftEnvelope(draft.id); await setDraftIds((await getDraftIds()).filter((id) => !remove.some((draft) => draft.id === id))); }
async function getSiteStatus(tabId?: number, url?: string): Promise<SiteStatus> {
  const origin = originFromUrl(url) ?? '';
  const config = await getConfig();
  const permission = origin ? await chrome.permissions.contains({ origins: [permissionPattern(origin)] }) : false;
  const isUnlocked = await unlocked();
  return { origin, enabled: origin ? config.enabledOrigins.includes(origin) : false, permission, unlocked: isUnlocked, pendingCount: isUnlocked && dataKey ? (await pendingDrafts(dataKey)).length : 0, debug: config.debug };
}
async function debugLog(event: string, details: Record<string, unknown> = {}): Promise<void> { if ((await getConfig()).debug) console.info('[Form Filler][worker]', event, details); }
// Page listeners can leave their response channels open indefinitely. Dispatch
// notifications in order, but never hold the vault state queue on their replies.
async function broadcast(message: unknown): Promise<void> { const tabs = await chrome.tabs.query({}); for (const tab of tabs) if (tab.id !== undefined) void chrome.tabs.sendMessage(tab.id, message).catch(() => undefined); }

async function isIgnoredUrl(url?: string): Promise<boolean> {
  return !!url && (await getIgnoredUrlPatterns()).some((pattern) => new RegExp(urlPatternSource(pattern)).test(url));
}

async function updateIgnoredUrls(patterns: string[]): Promise<string[]> {
  const sources = patterns.map(urlPatternSource);
  await setIgnoredUrlPatterns(patterns);
  await broadcast({ type: 'IGNORED_URLS_STATE', sources }).catch(() => undefined);
  return sources;
}

async function registerOrigin(origin: string): Promise<void> {
  const pending = originRegistrations.get(origin);
  if (pending) return pending;
  const registration = registerOriginOnce(origin);
  originRegistrations.set(origin, registration);
  try { await registration; } finally { if (originRegistrations.get(origin) === registration) originRegistrations.delete(origin); }
}
async function registerOriginOnce(origin: string): Promise<void> {
  const id = `form-filler-${btoa(origin).replaceAll('=', '').replaceAll('/', '_').replaceAll('+', '-')}`;
  const scripts = await chrome.scripting.getRegisteredContentScripts({ ids: [id] });
  if (scripts.length) return;
  try {
    await chrome.scripting.registerContentScripts([{ id, matches: [permissionPattern(origin)], js: ['content.js'], runAt: 'document_start', allFrames: false, persistAcrossSessions: true }]);
  } catch (error) {
    // Another registration (for example an onInstalled reconciliation) may
    // have won the race. Only ignore a failure when the script now exists.
    if ((await chrome.scripting.getRegisteredContentScripts({ ids: [id] })).length) return;
    throw error;
  }
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) if (tab.id !== undefined && originFromUrl(tab.url) === origin) await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] }).catch(() => undefined);
}
async function unregisterOrigin(origin: string): Promise<void> { const id = `form-filler-${btoa(origin).replaceAll('=', '').replaceAll('/', '_').replaceAll('+', '-')}`; await chrome.scripting.unregisterContentScripts({ ids: [id] }).catch(() => undefined); }
async function reconcile(): Promise<void> { for (const origin of (await getConfig()).enabledOrigins) if (await chrome.permissions.contains({ origins: [permissionPattern(origin)] })) await registerOrigin(origin); }
async function activateOrigin(origin: string): Promise<void> { const config = await getConfig(); if (!config.enabledOrigins.includes(origin)) { config.enabledOrigins.push(origin); await setConfig(config); } await registerOrigin(origin); await chrome.storage.session.remove(PENDING_ENABLE_KEY).catch(() => undefined); }
async function finishPendingEnable(addedPatterns: string[] = []): Promise<void> { const pending = await getSession<string>(PENDING_ENABLE_KEY); if (!pending || (addedPatterns.length && !addedPatterns.includes(permissionPattern(pending)))) return; if (await chrome.permissions.contains({ origins: [permissionPattern(pending)] })) await activateOrigin(pending); }

async function withTabQueue<T>(tabId: number, operation: () => Promise<T>): Promise<T> {
  const previous = queues.get(tabId) ?? Promise.resolve();
  const current = previous.then(operation);
  const tail = current.catch(() => undefined).finally(() => {
    if (queues.get(tabId) === tail) queues.delete(tabId);
  });
  queues.set(tabId, tail);
  return current;
}
async function enableDomReplay(cdp: (method: string, params?: Record<string, unknown>) => Promise<any>): Promise<void> {
  await cdp('DOM.enable');
  await cdp('Runtime.enable');
  // DOM.enable turns on the agent, but does not necessarily populate the
  // frontend node-id space. Without a document request, DOM.requestNode can
  // return the sentinel nodeId 0 for an otherwise valid Runtime object.
  await cdp('DOM.getDocument', { depth: 0 });
}
async function fileAccessState(log?: (event: string, details?: Record<string, unknown>) => void): Promise<boolean | undefined> {
  try {
    // Chromium gates DOM.getFileInfo and DOM.setFileInputFiles on this same
    // user-controlled setting, including when the target page is HTTPS.
    const fileAccessAllowed = await chrome.extension.isAllowedFileSchemeAccess();
    log?.('file.environment', { fileAccessAllowed, userAgent: navigator.userAgent, extensionVersion: chrome.runtime.getManifest().version });
    return fileAccessAllowed;
  } catch (error) {
    log?.('file.environment.error', { message: safeDebugReason(error instanceof Error ? error.message : 'Could not check extension file access.') });
    return undefined;
  }
}
async function cdpReplay(tabId: number, filling: SavedFilling, currentForm: SavedFilling['form']): Promise<ReturnType<typeof replay>> {
  const debug = (await getConfig()).debug; const log = debug ? (event: string, details: Record<string, unknown> = {}) => { console.info('[Form Filler][replay]', event, details); } : undefined;
  const fileAccessAllowed = filling.fields.some((field) => field.included && field.descriptor.kind === 'file') ? await fileAccessState(log) : undefined;
  cancelTabs.delete(tabId); log?.('debugger.attach', { tabId }); await chrome.debugger.attach({ tabId }, '1.3');
  const cdp = (method: string, params?: Record<string, unknown>) => chrome.debugger.sendCommand({ tabId }, method, params);
  try { await enableDomReplay(cdp); const result = await replay(cdp, { ...filling, form: currentForm }, () => cancelTabs.has(tabId), log, debug, fileAccessAllowed); log?.('replay.complete', { status: result.status, fieldCount: result.fields.length, failedCount: result.fields.filter((field) => ['missing', 'manual', 'failed'].includes(field.status)).length }); return result; }
  catch (error) { log?.('replay.error', { message: safeDebugReason(error instanceof Error ? error.message : 'Unknown debugger error') }); throw error; }
  finally { await chrome.debugger.detach({ tabId }).catch(() => undefined); log?.('debugger.detach', { tabId }); }
}
async function captureSnapshot(tabId: number | undefined, snapshot: FormSnapshot): Promise<FormSnapshot> {
  if (tabId === undefined || !snapshot.fields.some((field) => field.descriptor.kind === 'file' && field.value.tag === 'file' && field.value.files.length)) return snapshot;
  const debug = (await getConfig()).debug;
  const log = debug ? (event: string, details: Record<string, unknown> = {}) => { console.info('[Form Filler][capture]', event, { tabId, ...details }); } : undefined;
  await fileAccessState(log);
  const cdp = (method: string, params?: Record<string, unknown>) => chrome.debugger.sendCommand({ tabId }, method, params);
  let attached = false;
  let stage = 'debugger.attach';
  try {
    log?.('debugger.attach', { protocolVersion: '1.3' });
    await chrome.debugger.attach({ tabId }, '1.3'); attached = true;
    stage = 'debugger.initialize'; await enableDomReplay(cdp);
    stage = 'file.capture'; return await captureFilePaths(cdp, snapshot, log);
  } catch (error) {
    log?.('capture.error', { stage, message: safeDebugReason(error instanceof Error ? error.message : 'Unknown debugger error') }); throw error;
  } finally {
    if (attached) { await chrome.debugger.detach({ tabId }).catch(() => undefined); log?.('debugger.detach'); }
  }
}

const workerReady = (async () => {
  const stored = await getSession<string>(SESSION_KEY);
  if (stored) dataKey = fromSessionKey(stored);
})();
// Script registration must not block status/unlock messages, including when a
// persisted script is duplicated or Chrome is slow to inject an existing tab.
void workerReady.then(async () => { await reconcile(); await finishPendingEnable(); }).catch((error) => console.warn('[Form Filler][worker]', 'Site initialization failed.', error));

async function handle(message: Message, sender: chrome.runtime.MessageSender): Promise<Response> {
  await workerReady;
  const tabId = sender.tab?.id; const tabUrl = sender.tab?.url ?? ('tabUrl' in message ? message.tabUrl : undefined); const senderOrigin = originFromUrl(tabUrl);
  const pageUrl = sender.url ?? sender.tab?.url;
  if (message.type === 'GET_SITE_STATUS') return { ok: true, requestId: message.requestId, status: await getSiteStatus(tabId, tabUrl ?? pageUrl), ignoredUrlSources: sender.tab ? (await getIgnoredUrlPatterns()).map(urlPatternSource) : undefined };
  if (message.type === 'LIST_IGNORED_URLS' || message.type === 'SET_IGNORED_URLS') {
    if (sender.url !== chrome.runtime.getURL('popup.html')) throw new Error('Manage ignored URLs from the extension popup.');
    const stored = await getIgnoredUrlPatterns();
    if (message.type === 'LIST_IGNORED_URLS') return { ok: true, ignoredUrlPatterns: stored };
    if (JSON.stringify(message.previousPatterns) !== JSON.stringify(stored)) throw new Error('The list changed. Reopen the editor and try again.');
    if (!Array.isArray(message.patterns) || message.patterns.some((pattern) => typeof pattern !== 'string')) throw new Error('Enter one URL pattern per line.');
    const patterns = [...new Set(message.patterns.map((pattern) => pattern.trim()).filter(Boolean))];
    await updateIgnoredUrls(patterns);
    return { ok: true, ignoredUrlPatterns: patterns };
  }
  if (message.type === 'IGNORE_CURRENT_URL') {
    const origin = originFromUrl(pageUrl);
    if (!sender.tab || !pageUrl || !origin || !(await enabled(origin))) throw new Error('This site is not authorized.');
    const patterns = await getIgnoredUrlPatterns();
    const pattern = exactUrlPattern(pageUrl);
    if (!patterns.includes(pattern)) patterns.push(pattern);
    return { ok: true, ignoredUrlSources: await updateIgnoredUrls(patterns) };
  }
  if (message.type === 'SET_DEBUG') { const config = await getConfig(); config.debug = message.enabled; await setConfig(config); await setSession({ debug: message.enabled }); await broadcast({ type: 'DEBUG_STATE', enabled: message.enabled }); console.info('[Form Filler][worker]', 'debug state changed', { enabled: message.enabled }); return { ok: true, requestId: message.requestId, status: await getSiteStatus(tabId, tabUrl) }; }
  if (message.type === 'ENABLE_SITE_INTENT') { if (!senderOrigin) throw new Error('Only ordinary HTTP and HTTPS pages can be enabled.'); await setSession({ [PENDING_ENABLE_KEY]: senderOrigin }); return { ok: true, requestId: message.requestId }; }
  if (message.type === 'CANCEL_ENABLE_SITE_INTENT') { await chrome.storage.session.remove(PENDING_ENABLE_KEY); return { ok: true, requestId: message.requestId }; }
  if (message.type === 'ENABLE_SITE') {
    if (!senderOrigin) throw new Error('Only ordinary HTTP and HTTPS pages can be enabled.');
    const granted = message.permissionGranted ? await chrome.permissions.contains({ origins: [permissionPattern(senderOrigin)] }) : await chrome.permissions.request({ origins: [permissionPattern(senderOrigin)] }); if (!granted) throw new Error('Site permission was not granted.');
    await activateOrigin(senderOrigin); return { ok: true, status: await getSiteStatus(tabId, tabUrl) };
  }
  if (message.type === 'DISABLE_SITE') {
    if (!senderOrigin) throw new Error('No enabled site is active.'); const config = await getConfig(); config.enabledOrigins = config.enabledOrigins.filter((item) => item !== senderOrigin); await setConfig(config); if (dataKey && await unlocked()) await deleteDraftsForOrigin(dataKey, senderOrigin); await unregisterOrigin(senderOrigin); return { ok: true, status: await getSiteStatus(tabId, tabUrl) };
  }
  if (message.type === 'GET_FILL_ON_SELECTION') return { ok: true, requestId: message.requestId, fillOnSelection: await getFillOnSelection() };
  if (message.type === 'SET_VAULT_LOCK_MINUTES' || message.type === 'SET_VAULT_AUTO_LOCK_DISABLED') {
    if (sender.url?.split(/[?#]/, 1)[0] !== chrome.runtime.getURL('library.html')) throw new Error('Change vault locking in the extension options.');
    return withVaultState(async () => {
      if (message.type === 'SET_VAULT_LOCK_MINUTES') {
        await setVaultLockMinutes(message.minutes);
        await unlockedNow(true);
      } else {
        if (message.disabled === false && dataKey) await setSession({ [ACTIVITY_KEY]: Date.now() });
        await setVaultAutoLockDisabled(message.disabled);
        if (message.disabled) await updateVaultLockAlarm();
        else await unlockedNow(true);
      }
      return { ok: true, requestId: message.requestId };
    });
  }
  if (message.type === 'UNLOCK_VAULT') {
    const deadline = Date.now() + 8000;
    return withVaultState(async () => {
      if (!message.passphrase || message.passphrase.length < 8) throw new Error('Use a passphrase of at least 8 characters.');
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('Unlock timed out. Try again.');
      // Derivation has no storage side effects: a result arriving after the
      // deadline cannot create a vault or unlock it behind the retry's back.
      const { raw, meta } = await prepareUnlock(message.passphrase, remaining);
      if (meta) await setVaultMeta(meta);
      const [disabled, minutes] = await Promise.all([getVaultAutoLockDisabled(), getVaultLockMinutes()]);
      const now = Date.now();
      await setSession({ [SESSION_KEY]: toSessionKey(raw), [ACTIVITY_KEY]: now });
      dataKey = raw;
      if (!disabled) await updateVaultLockAlarm(now + minutes * MINUTE_MS);
      await broadcast({ type: 'VAULT_STATE', unlocked: true });
      return { ok: true, message: 'Vault unlocked.' };
    });
  }
  if (message.type === 'LOCK_VAULT') { await lockVault(); return { ok: true, message: 'Vault locked.' }; }
  if (message.type === 'OPEN_LIBRARY') {
    const url = new URL(chrome.runtime.getURL('library.html'));
    if (message.draftId) url.searchParams.set('draft', message.draftId);
    else if (message.fillingId) url.searchParams.set('edit', message.fillingId);
    await chrome.tabs.create({ url: url.href });
    return { ok: true, requestId: message.requestId };
  }
  if (message.type === 'CANCEL_FILL') { if (message.tabId !== undefined) cancelTabs.add(message.tabId); return { ok: true, requestId: message.requestId }; }
  if (message.type === 'EXPORT_BACKUP' || message.type === 'IMPORT_BACKUP'
    || message.type === 'EXPORT_FILLINGS' || message.type === 'IMPORT_FILLINGS') {
    if (sender.url?.split(/[?#]/, 1)[0] !== chrome.runtime.getURL('library.html')) {
      throw new Error('Export and import from the saved fillings page.');
    }
    return withVaultState(async () => {
      const key = await requireKeyNow();
      if (message.type === 'EXPORT_BACKUP') {
        const fillings = await readEntries(key, await getEntryIds(), 'backup');
        return { ok: true, requestId: message.requestId, backup: { format: 'form-filler-backup', version: 1, fillings } };
      }
      if (message.type === 'EXPORT_FILLINGS') {
        if (!Array.isArray(message.ids) || !message.ids.length || message.ids.some((id) => typeof id !== 'string' || !id)) {
          throw new Error('Select at least one saved filling to export.');
        }
        const selected = new Set(message.ids);
        const ids = (await getEntryIds()).filter((id) => selected.has(id));
        if (ids.length !== selected.size) throw new Error('A selected filling is no longer available.');
        const fillings = (await readEntries(key, ids, 'selected fillings')).map(prepareSharedFilling);
        return { ok: true, requestId: message.requestId, sharedFillings: { format: 'form-filler-shared-fillings', version: 1, fillings } };
      }
      const fillings = message.type === 'IMPORT_BACKUP' ? parseBackup(message.json) : parseSharedFillings(message.json);
      const ids = await getEntryIds();
      const existing = new Set(ids);
      const additions = fillings.filter((filling) => !existing.has(filling.id));
      if (additions.length > 0) {
        const envelopes: Envelope[] = [];
        for (const filling of additions) envelopes.push(await encryptRecord(key, filling));
        await addEntryEnvelopes(envelopes, ids);
      }
      return { ok: true, requestId: message.requestId, importedCount: additions.length, skippedCount: fillings.length - additions.length };
    });
  }
  const key = await requireKey();
  if (message.type === 'GET_PENDING_SUBMISSION') {
    const prompt = await getSubmissionPromptSettings();
    if (!prompt.enabled) return { ok: true, requestId: message.requestId };
    return withEntries(async () => {
      if (await isIgnoredUrl(pageUrl)) return { ok: true, requestId: message.requestId };
      const draft = await pendingSubmissionForTab(key, tabId, message.origin ?? senderOrigin);
      return { ok: true, requestId: message.requestId, draftId: draft?.id, pendingForm: draft?.form, submissionPromptSeconds: prompt.seconds };
    });
  }
  if (message.type === 'LIST_MATCHES') { if (sender.tab && (senderOrigin !== message.form.origin || !(await enabled(message.form.origin)))) throw new Error('This site is not authorized.'); const candidates = await allEntries(key); const current = message.fields ? { form: message.form, fields: message.fields } : undefined; const matches = current ? matchesForSnapshot(candidates, current, pageUrl) : matchesForForm(candidates, message.form, pageUrl); if (current) { for (const candidate of candidates) await debugLog('match.candidate', { tabId, entryId: candidate.id, entryName: candidate.name, ...explainSnapshotMatch(candidate, current, pageUrl) }); } await debugLog('matches.listed', { tabId, formIndex: message.form.formIndex, fingerprint: message.form.fingerprint, candidateCount: candidates.length, count: matches.length, matchedEntryIds: matches.map((entry) => entry.id) }); return { ok: true, requestId: message.requestId, matches: matches.map((entry) => ({ id: entry.id, name: entry.name, lastUsedAt: entry.lastUsedAt, updatedAt: entry.updatedAt, fieldCount: entry.fields.filter((field) => field.included).length, preview: entry.fields.filter((field) => field.included).map((field) => ({ key: field.descriptor.key, label: field.descriptor.label || field.descriptor.name || field.descriptor.kind, kind: field.descriptor.kind, id: field.descriptor.id, name: field.descriptor.name, index: field.descriptor.index, matchKeys: fieldMatchKeys(field.descriptor), value: fieldSummary(field) })) })) }; }
  if (message.type === 'CAPTURE_FORM' || message.type === 'SUBMISSION_OBSERVED') {
    const submission = message.type === 'SUBMISSION_OBSERVED';
    if (sender.tab && (originFromUrl(pageUrl) !== message.form.form.origin || !(await enabled(message.form.form.origin)))) throw new Error('This site is not authorized.');
    const ignored: Response = submission
      ? { ok: true, requestId: message.requestId, message: 'This URL is ignored.' }
      : { ok: false, requestId: message.requestId, error: 'Saving is disabled for this URL.' };
    if (await isIgnoredUrl(pageUrl)) return ignored;
    await debugLog(submission ? 'submission.detected' : 'capture.requested', { tabId, formIndex: message.form.form.formIndex, fieldCount: message.form.fields.length, serializedFields: message.form.fields.map(serializedFieldSummary) });
    if (submission && (await getConfig()).ignoredForms.includes(formKey(message.form.form))) {
      await debugLog('submission.ignored', { tabId, formIndex: message.form.form.formIndex });
      return { ok: true, requestId: message.requestId, message: 'This form is ignored.' };
    }
    const captured = tabId === undefined ? message.form : await withTabQueue(tabId, async () => {
      if (await isIgnoredUrl(pageUrl)) return undefined;
      return captureSnapshot(tabId, message.form);
    });
    if (!captured) return ignored;
    const draftId = await withEntries(async () => {
      if (await isIgnoredUrl(pageUrl)) return undefined;
      return saveDraft(captured, tabId, submission, originFromUrl(pageUrl) ? pageUrl : undefined);
    });
    if (!draftId) return ignored;
    if (!submission) {
      await debugLog('capture.completed', { tabId, formIndex: captured.form.formIndex, fieldCount: captured.fields.length, serializedFields: captured.fields.map(serializedFieldSummary) });
      return { ok: true, requestId: message.requestId, draftId };
    }
    const prompt = await getSubmissionPromptSettings();
    if (tabId !== undefined) {
      // The submitting document may have navigated away before it gets the reply.
      if (prompt.enabled) void chrome.tabs.sendMessage(tabId, { type: 'SUBMISSION_DRAFT_READY' }).catch(() => undefined);
      await chrome.action.setBadgeText({ tabId, text: '?' }).catch(() => undefined);
    }
    await chrome.action.setBadgeBackgroundColor({ color: '#d97706' }).catch(() => undefined);
    await debugLog('submission.draft-created', { tabId, formIndex: captured.form.formIndex, serializedFields: captured.fields.map(serializedFieldSummary) });
    return { ok: true, requestId: message.requestId, draftId, submissionPromptSeconds: prompt.enabled ? prompt.seconds : undefined };
  }
  if (message.type === 'LIST_LIBRARY') return { ok: true, requestId: message.requestId, fillings: await allEntries(key), drafts: await pendingDrafts(key) };
  if (message.type === 'GET_DRAFT') { const envelope = await getDraftEnvelope(message.id); if (!envelope) throw new Error('Draft expired or is no longer available.'); return { ok: true, requestId: message.requestId, draft: await decryptRecord<PendingDraft>(key, envelope) }; }
  if (message.type === 'DISMISS_DRAFT') { const envelope = await getDraftEnvelope(message.id); const existing = envelope ? await decryptRecord<PendingDraft>(key, envelope).catch(() => undefined) : undefined; await deleteDraftEnvelope(message.id); await setDraftIds((await getDraftIds()).filter((id) => id !== message.id)); if (existing?.sourceTabId !== undefined) await chrome.action.setBadgeText({ tabId: existing.sourceTabId, text: '' }); return { ok: true, requestId: message.requestId }; }
  if (message.type === 'IGNORE_FORM') { const config = await getConfig(); const ignoredKey = formKey(message.form); if (!config.ignoredForms.includes(ignoredKey)) config.ignoredForms.push(ignoredKey); await setConfig(config); const drafts = await pendingDrafts(key); for (const item of drafts.filter((candidate) => formKey(candidate.form) === ignoredKey)) await deleteDraftEnvelope(item.id); await setDraftIds((await getDraftIds()).filter((id) => !drafts.some((item) => item.id === id && formKey(item.form) === ignoredKey))); return { ok: true, requestId: message.requestId }; }
  if (message.type === 'SAVE_FILLING') {
    let draft: PendingDraft | undefined; if (message.draftId) { const envelope = await getDraftEnvelope(message.draftId); if (!envelope) throw new Error('Draft expired.'); draft = await decryptRecord<PendingDraft>(key, envelope); }
    if (!draft && !message.filling) throw new Error('Nothing to save.');
    if (message.filling) throw new Error('Direct filling payloads are not accepted. Save a reviewed draft instead.');
    const now = Date.now(); const filling: SavedFilling = { id: crypto.randomUUID(), schemaVersion: 1, name: message.name?.trim() || suggestedName(draft!.form, draft!.fields.length), form: draft!.form, fields: draft!.fields.map((field) => fieldWithWait({ ...field, included: !(message.excludedKeys ?? []).includes(field.descriptor.key) && field.included }, message.fieldWaitAfterFillMs)), createdAt: now, updatedAt: now, waitAfterFillMs: normalizeWaitAfterFillMs(message.waitAfterFillMs) };
    if (!filling.name) throw new Error('Enter a name.');
    await addEntryEnvelopes([await encryptRecord(key, filling)], await getEntryIds());
    if (draft?.sourceTabId !== undefined) await chrome.action.setBadgeText({ tabId: draft.sourceTabId, text: '' });
    if (message.draftId) { await deleteDraftEnvelope(message.draftId); await setDraftIds((await getDraftIds()).filter((id) => id !== message.draftId)); }
    return { ok: true, requestId: message.requestId, filling };
  }
  if (message.type === 'UPDATE_FILLING') {
    if (message.url !== undefined && sender.url?.split(/[?#]/, 1)[0] !== chrome.runtime.getURL('library.html')) {
      throw new Error('Change the URL from the saved fillings page.');
    }
    const url = typeof message.url === 'string' ? message.url.trim() : message.url;
    const urlPattern = isUrlPattern(url) ? url : undefined;
    const address = url === undefined || urlPattern !== undefined ? undefined : parseFillingUrl(url);
    const envelope = await getEntryEnvelope(message.id);
    if (!envelope) throw new Error('Saved filling not found.');
    const old = await decryptRecord<SavedFilling>(key, envelope);
    const updatedFields = old.fields.map((field) => {
      const candidate = message.fieldValues?.[field.descriptor.key];
      return fieldWithWait({
        ...field,
        value: candidate && valueMatchesKind(field.descriptor.kind, candidate) ? candidate : field.value,
        included: message.excludedKeys ? !message.excludedKeys.includes(field.descriptor.key) : field.included,
      }, message.fieldWaitAfterFillMs);
    });
    const fieldsByKey = new Map(updatedFields.map((field) => [field.descriptor.key, field]));
    const reorderedFields = (message.fieldOrder ?? []).map((key) => fieldsByKey.get(key)).filter((field): field is SavedFilling['fields'][number] => !!field);
    const orderedKeys = new Set(message.fieldOrder ?? []);
    const updated: SavedFilling = {
      ...old,
      name: message.name?.trim() || old.name,
      form: address ? { ...old.form, ...address } : old.form,
      urlPattern: url === undefined ? old.urlPattern : urlPattern,
      fields: message.fieldOrder ? [...reorderedFields, ...updatedFields.filter((field) => !orderedKeys.has(field.descriptor.key))] : updatedFields,
      waitAfterFillMs: message.waitAfterFillMs === undefined ? old.waitAfterFillMs : normalizeWaitAfterFillMs(message.waitAfterFillMs),
      updatedAt: Date.now(),
    };
    await setEntryEnvelope(updated.id, await encryptRecord(key, updated));
    return { ok: true, requestId: message.requestId, filling: updated };
  }
  if (message.type === 'DELETE_FILLING') { const ids = await getEntryIds(); await deleteEntryEnvelope(message.id); await setEntryIds(ids.filter((id) => id !== message.id)); return { ok: true, requestId: message.requestId }; }
  if (message.type === 'DELETE_SITE_FILLINGS') { const entries = await allEntries(key); const remove = entries.filter((entry) => entry.form.origin === message.origin).map((entry) => entry.id); const ids = await getEntryIds(); for (const id of remove) await deleteEntryEnvelope(id); await setEntryIds(ids.filter((id) => !remove.includes(id))); return { ok: true, requestId: message.requestId }; }
  if (message.type === 'CLEAR_VAULT') { const ids = await getEntryIds(); for (const id of ids) await deleteEntryEnvelope(id); await setEntryIds([]); await lockVault(); await removeLocal('vaultMeta'); return { ok: true, requestId: message.requestId }; }
  if (message.type === 'START_FILL') {
    await debugLog('START_FILL requested', { tabId, entryId: message.id, origin: message.form.origin, pathname: message.form.pathname });
    if (tabId === undefined) throw new Error('Replay requires a browser tab.');
    if (senderOrigin !== message.form.origin || !(await enabled(message.form.origin))) throw new Error('This site is not authorized.');
    const candidates = await allEntries(key);
    const current = message.fields ? { form: message.form, fields: message.fields } : undefined;
    if (current) {
      for (const candidate of candidates) await debugLog('fill.match.candidate', { tabId, requestedEntryId: message.id, entryId: candidate.id, entryName: candidate.name, ...explainSnapshotMatch(candidate, current, pageUrl) });
    }
    const entry = (current ? matchesForSnapshot(candidates, current, pageUrl) : matchesForForm(candidates, message.form, pageUrl)).find((item) => item.id === message.id);
    if (!entry) throw new Error('Saved filling does not match this form.');
    const fill = await withTabQueue(tabId, async () => {
      if (entry.urlPattern !== undefined && (await chrome.tabs.get(tabId)).url !== pageUrl) {
        throw new Error('The page changed before filling started.');
      }
      return cdpReplay(tabId, entry, message.form);
    });
    await withEntries(async () => {
      if (dataKey !== key) return;
      const envelope = await getEntryEnvelope(entry.id);
      if (!envelope) return;
      const current = await decryptRecord<SavedFilling>(key, envelope);
      await setEntryEnvelope(entry.id, await encryptRecord(key, { ...current, lastUsedAt: Date.now() }));
    });
    return { ok: true, requestId: message.requestId, fill };
  }
  throw new Error('Unsupported operation.');
}

async function lockVault(): Promise<void> { return withVaultState(lockVaultNow); }
async function lockVaultNow(): Promise<void> { dataKey = undefined; await chrome.storage.session.clear(); await broadcast({ type: 'VAULT_STATE', unlocked: false }); }
function dispatch(message: Message, sender: chrome.runtime.MessageSender): Promise<Response> {
  switch (message.type) {
    case 'SET_IGNORED_URLS':
    case 'IGNORE_CURRENT_URL':
    case 'SAVE_FILLING':
    case 'UPDATE_FILLING':
    case 'DELETE_FILLING':
    case 'DELETE_SITE_FILLINGS':
    case 'CLEAR_VAULT':
    case 'EXPORT_BACKUP':
    case 'IMPORT_BACKUP':
    case 'EXPORT_FILLINGS':
    case 'IMPORT_FILLINGS':
      return withEntries(() => handle(message, sender));
    default:
      return handle(message, sender);
  }
}
function installListeners(): void {
  chrome.runtime.onMessage.addListener((raw, sender, sendResponse) => { if (!isMessage(raw)) { sendResponse({ ok: false, error: 'Invalid message.' }); return false; } void dispatch(raw, sender).then((response) => sendResponse(response)).catch((error) => sendResponse({ ok: false, requestId: raw.requestId, error: error instanceof Error ? error.message : 'Operation failed.' })); return true; });
  chrome.runtime.onStartup.addListener(() => { void reconcile(); }); chrome.runtime.onInstalled.addListener(() => { void reconcile(); });
  chrome.permissions.onAdded.addListener((permissions) => { void finishPendingEnable(permissions.origins ?? []); });
  chrome.permissions.onRemoved.addListener((permissions) => { for (const removedPattern of permissions.origins ?? []) { void (async () => { const config = await getConfig(); const removed = config.enabledOrigins.filter((item) => permissionPattern(item) === removedPattern); config.enabledOrigins = config.enabledOrigins.filter((item) => !removed.includes(item)); await setConfig(config); for (const origin of removed) await unregisterOrigin(origin); })(); } });
  chrome.tabs.onRemoved.addListener((tabId) => { cancelTabs.add(tabId); }); chrome.debugger.onDetach.addListener(({ tabId }) => { if (tabId !== undefined) cancelTabs.add(tabId); });
  chrome.alarms.create('form-filler-maintenance', { periodInMinutes: 5 });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === VAULT_LOCK_ALARM) {
      void workerReady.then(() => withVaultState(() => unlockedNow(true)));
    } else if (alarm.name === 'form-filler-maintenance') {
      void (async () => { await workerReady; if (await unlocked() && dataKey) await pendingDrafts(dataKey); })();
    }
  });
}
installListeners();
