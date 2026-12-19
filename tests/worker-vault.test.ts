import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message, Response } from '../src/messages';
import { createVault } from '../src/crypto';

vi.mock('../src/crypto', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/crypto')>(),
  createVault: vi.fn(async () => ({ meta: { version: 1, salt: 'salt', wrappedKey: 'key', wrapIv: 'iv' }, dataKey: new Uint8Array(32).fill(7) })),
  unlockVault: vi.fn(async (passphrase: string) => {
    if (passphrase !== 'correct passphrase') throw new Error('Wrong passphrase');
    return new Uint8Array(32).fill(7);
  }),
}));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('worker vault state', () => {
  let session: Record<string, unknown>;
  let local: Record<string, unknown>;
  let dispatch: (message: Message, sender?: chrome.runtime.MessageSender) => Promise<Response>;
  let sessionSet: ReturnType<typeof vi.fn>;
  let sessionClear: ReturnType<typeof vi.fn>;
  let sendToTab: ReturnType<typeof vi.fn>;
  let getTab: ReturnType<typeof vi.fn>;
  let startup: () => void;
  let getScripts: ReturnType<typeof vi.fn>;
  let registerScripts: ReturnType<typeof vi.fn>;
  let createAlarm: ReturnType<typeof vi.fn>;
  let clearAlarm: ReturnType<typeof vi.fn>;
  let onAlarm: (alarm: { name: string }) => void;
  const optionsPage = { url: 'chrome-extension://test/library.html' };

  beforeEach(async () => {
    vi.resetModules();
    session = {};
    local = {};
    const event = () => ({ addListener: vi.fn() });
    sessionSet = vi.fn(async (values) => { Object.assign(session, values); });
    sessionClear = vi.fn(async () => { for (const key of Object.keys(session)) delete session[key]; });
    sendToTab = vi.fn(async () => undefined);
    getTab = vi.fn();
    getScripts = vi.fn(async () => []);
    registerScripts = vi.fn(async () => undefined);
    createAlarm = vi.fn();
    clearAlarm = vi.fn(async () => true);
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async (key) => ({ [key]: local[key] })),
          set: vi.fn(async (values) => { Object.assign(local, values); }),
          remove: vi.fn(async (key: string) => { delete local[key]; }),
        },
        session: { get: vi.fn(async (key) => ({ [key]: session[key] })), set: sessionSet, clear: sessionClear, remove: vi.fn() },
      },
      runtime: {
        onMessage: { addListener: (listener: (message: Message, sender: object, respond: (response: Response) => void) => boolean) => {
          dispatch = (message, sender = {}) => new Promise((resolve) => { listener(message, sender, resolve); });
        } },
        getURL: (path: string) => `chrome-extension://test/${path}`,
        onStartup: { addListener: (listener: () => void) => { startup = listener; } }, onInstalled: event(),
      },
      tabs: { get: getTab, query: vi.fn(async () => [{ id: 1 }]), sendMessage: sendToTab, onRemoved: event() },
      action: { setBadgeText: vi.fn(async () => undefined), setBadgeBackgroundColor: vi.fn(async () => undefined) },
      permissions: { contains: vi.fn(async () => true), onAdded: event(), onRemoved: event() },
      scripting: { getRegisteredContentScripts: getScripts, registerContentScripts: registerScripts, executeScript: vi.fn(async () => undefined) },
      debugger: { onDetach: event(), attach: vi.fn(async () => {}), detach: vi.fn(async () => {}), sendCommand: vi.fn(async () => ({})) },
      alarms: { create: createAlarm, clear: clearAlarm, onAlarm: { addListener: (listener: typeof onAlarm) => { onAlarm = listener; } } },
    });
    await import('../src/worker');
    await dispatch({ type: 'GET_SITE_STATUS', requestId: 'ready' });
  });

  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  const unlockMessage: Message = { type: 'UNLOCK_VAULT', requestId: 'unlock', passphrase: 'correct passphrase' };

  it('exports saved fillings and merges a backup into the vault without overwriting existing IDs', async () => {
    const exportBackup = { type: 'EXPORT_BACKUP', requestId: 'export' } as const;
    expect(await dispatch(exportBackup, optionsPage)).toMatchObject({ ok: false });
    await dispatch(unlockMessage);
    expect(await dispatch(exportBackup, { url: 'https://example.test' })).toMatchObject({ ok: false });

    const form = { origin: 'https://example.test', pathname: '/form', formId: '', formName: '', actionOrigin: 'https://example.test', actionPath: '/submit', method: 'POST', fingerprint: 'form' };
    const field = {
      descriptor: { key: 'name', kind: 'text', name: 'name', id: '', label: 'Name', index: 0 },
      value: { tag: 'text', value: 'sample value' },
      included: true,
      waitAfterFillMs: 100,
    } as const;
    const capture: Message = { type: 'CAPTURE_FORM', requestId: 'capture', form: { form, fields: [field], capturedAt: Date.now(), revision: 1, completeness: 'complete' } };
    const draft = await dispatch(capture);
    if (!draft.ok) throw new Error(draft.error);
    const saved = await dispatch({ type: 'SAVE_FILLING', requestId: 'save', draftId: draft.draftId, name: 'Original', waitAfterFillMs: 500 });
    if (!saved.ok || !saved.filling) throw new Error('Could not save the test filling.');
    await dispatch(capture);

    const exported = await dispatch(exportBackup, optionsPage);
    expect(exported).toEqual({ ok: true, requestId: 'export', backup: { format: 'form-filler-backup', version: 1, fillings: [saved.filling] } });
    if (!exported.ok || !exported.backup) throw new Error('Could not export the test backup.');
    const imported = { type: 'IMPORT_BACKUP', requestId: 'import', json: JSON.stringify(exported.backup) } as const;

    await dispatch({ type: 'UPDATE_FILLING', requestId: 'rename', id: saved.filling.id, name: 'Renamed' });
    expect(await dispatch(imported, optionsPage)).toMatchObject({ ok: true, importedCount: 0, skippedCount: 1 });
    expect(await dispatch(exportBackup, optionsPage)).toMatchObject({ backup: { fillings: [{ name: 'Renamed' }] } });

    await dispatch({ type: 'DELETE_FILLING', requestId: 'delete', id: saved.filling.id });
    const results = await Promise.all([dispatch(imported, optionsPage), dispatch(imported, optionsPage)]);
    expect(results).toEqual([
      { ok: true, requestId: 'import', importedCount: 1, skippedCount: 0 },
      { ok: true, requestId: 'import', importedCount: 0, skippedCount: 1 },
    ]);
    expect(await dispatch(exportBackup, optionsPage)).toEqual(exported);
    expect(JSON.stringify(local)).not.toContain('sample value');
  });

  it('rejects a malformed backup before storing any fillings', async () => {
    await dispatch(unlockMessage);
    const validFilling = {
      id: 'first', name: 'First filling', schemaVersion: 1, fields: [], createdAt: 0, updatedAt: 0,
      form: { origin: 'https://example.test', pathname: '/', formId: '', formName: '', actionOrigin: 'https://example.test', actionPath: '/', method: 'POST', fingerprint: 'form' },
    };
    const json = JSON.stringify({ format: 'form-filler-backup', version: 1, fillings: [validFilling, { ...validFilling, id: 'second', fields: [{ value: null }] }] });
    expect(await dispatch({ type: 'IMPORT_BACKUP', requestId: 'invalid-import', json }, optionsPage)).toMatchObject({ ok: false, error: 'Invalid filling at position 2 in the backup.' });
    expect(local.entryIds).toBeUndefined();
    expect(local['entry:first']).toBeUndefined();
  });

  it('moves a saved filling to the edited URL and rejects invalid or unauthorized edits', async () => {
    const form = {
      origin: 'https://example.test', pathname: '/form', formId: 'checkout', formName: '',
      actionOrigin: 'https://example.test', actionPath: '/submit', method: 'POST', fingerprint: 'form',
    };
    const movedForm = { ...form, origin: 'https://shop.example.test:8443', pathname: '/checkout/form' };
    local.config = { enabledOrigins: [form.origin, movedForm.origin] };
    await dispatch(unlockMessage);
    const original = { id: 'checkout', name: 'Checkout', schemaVersion: 1, form, fields: [], createdAt: 1, updatedAt: 2 };
    const backup = { format: 'form-filler-backup', version: 1, fillings: [original] };
    expect(await dispatch({ type: 'IMPORT_BACKUP', requestId: 'seed', json: JSON.stringify(backup) }, optionsPage)).toMatchObject({ ok: true, importedCount: 1 });
    const update = { type: 'UPDATE_FILLING', requestId: 'move', id: original.id, name: 'New checkout' } as const;
    const sender = { url: `${form.origin}${form.pathname}`, tab: { id: 1, url: `${form.origin}${form.pathname}` } as chrome.tabs.Tab };
    const movedUrl = `${movedForm.origin}${movedForm.pathname}?step=1#details`;

    expect(await dispatch({ ...update, url: movedUrl }, sender)).toMatchObject({ ok: false });
    for (const url of ['', '/checkout', 'https://[invalid', 'ftp://example.test/form', 'https://user:pass@example.test/form']) {
      expect(await dispatch({ ...update, url }, optionsPage)).toMatchObject({ ok: false, error: 'Enter a full HTTP or HTTPS URL without credentials.' });
    }
    const list = { type: 'LIST_LIBRARY', requestId: 'library' } as const;
    expect(await dispatch(list, optionsPage)).toMatchObject({ ok: true, fillings: [original] });

    const moved = { ...original, name: 'New checkout', form: movedForm, updatedAt: expect.any(Number) };
    expect(await dispatch({ ...update, url: movedUrl }, optionsPage)).toMatchObject({ ok: true, filling: moved });
    expect(await dispatch(list, optionsPage)).toMatchObject({ ok: true, fillings: [moved] });
    const matches: Message = { type: 'LIST_MATCHES', requestId: 'matches', form, fields: [] };
    expect(await dispatch(matches, sender)).toMatchObject({ ok: true, matches: [] });
    expect(await dispatch({ ...matches, form: movedForm }, { tab: { id: 2, url: movedUrl } as chrome.tabs.Tab }))
      .toMatchObject({ ok: true, matches: [{ id: original.id, name: moved.name }] });
  });

  it('uses the saved URL pattern for listing, replay and export', async () => {
    const origin = 'https://shop.example.test';
    const form = {
      origin, pathname: '/checkout/original', formId: 'checkout', formName: '',
      actionOrigin: origin, actionPath: '/submit', method: 'POST', fingerprint: 'form',
    };
    const original = { id: 'checkout', name: 'Checkout', schemaVersion: 1, form, fields: [], createdAt: 1, updatedAt: 2 };
    const backup = { format: 'form-filler-backup', version: 1, fillings: [original] };
    local.config = { enabledOrigins: [origin] };
    await dispatch(unlockMessage);
    await dispatch({ type: 'IMPORT_BACKUP', requestId: 'seed', json: JSON.stringify(backup) }, optionsPage);
    const pattern = `${origin}/checkout/*?step=\\*#summary`;
    const edit = { type: 'UPDATE_FILLING', requestId: 'edit', id: original.id } as const;
    expect(await dispatch({ ...edit, url: pattern }, optionsPage)).toMatchObject({ ok: true, filling: { urlPattern: pattern } });

    const current = { ...form, pathname: '/checkout/' };
    const url = `${origin}${current.pathname}?step=*#summary`;
    const senderAt = (url: string) => ({ url, tab: { id: 1, url } as chrome.tabs.Tab });
    const list: Message = { type: 'LIST_MATCHES', requestId: 'list', form: current, fields: [] };
    const start: Message = { type: 'START_FILL', requestId: 'start', id: original.id, form: current, fields: [] };
    expect(await dispatch(list, senderAt(url))).toMatchObject({ ok: true, matches: [{ id: original.id }] });
    expect(await dispatch({ ...list, fields: undefined }, senderAt(url))).toMatchObject({ ok: true, matches: [{ id: original.id }] });
    expect(await dispatch({ ...list, form: { ...current, formId: 'unrelated' } }, senderAt(url))).toMatchObject({ ok: true, matches: [] });
    expect(await dispatch(list, senderAt(url.replace('step=*', 'step=1')))).toMatchObject({ ok: true, matches: [] });
    expect(await dispatch(start, senderAt(url.replace('#summary', '#other')))).toMatchObject({ ok: false, error: 'Saved filling does not match this form.' });
    getTab.mockResolvedValueOnce({ url: url.replace('#summary', '#other') });
    expect(await dispatch(start, senderAt(url))).toMatchObject({ ok: false, error: 'The page changed before filling started.' });
    getTab.mockResolvedValueOnce({ url });
    expect(await dispatch(start, senderAt(url))).toMatchObject({ ok: true, fill: { status: 'completed' } });

    const exported = await dispatch({ type: 'EXPORT_BACKUP', requestId: 'backup' }, optionsPage);
    if (!exported.ok || !exported.backup) throw new Error('Could not export the filling pattern.');
    expect(exported.backup.fillings[0].urlPattern).toBe(pattern);
    await dispatch({ ...edit, url: '*' }, optionsPage);
    const otherOrigin = 'https://other.example.test';
    const otherList = { ...list, form: { ...current, origin: otherOrigin } };
    const otherSender = senderAt(`${otherOrigin}${current.pathname}`);
    expect(await dispatch(otherList, otherSender)).toMatchObject({ ok: false, error: 'This site is not authorized.' });
    local.config = { enabledOrigins: [origin, otherOrigin] };
    expect(await dispatch(otherList, otherSender)).toMatchObject({ ok: true, matches: [{ id: original.id }] });
    expect(await dispatch({ ...edit, url: `${origin}${form.pathname}` }, optionsPage)).toMatchObject({ ok: true, filling: { urlPattern: undefined } });
    expect(await dispatch(list, senderAt(url))).toMatchObject({ ok: true, matches: [] });
    await dispatch({ type: 'DELETE_FILLING', requestId: 'delete', id: original.id });
    expect(await dispatch({ type: 'IMPORT_BACKUP', requestId: 'restore', json: JSON.stringify(exported.backup) }, optionsPage)).toMatchObject({ ok: true, importedCount: 1 });
    expect(await dispatch(list, senderAt(url))).toMatchObject({ ok: true, matches: [{ id: original.id }] });
  });

  it('shares only selected fillings and imports them without restoring local file paths', async () => {
    const form = { origin: 'https://example.test', pathname: '/form', formId: '', formName: '', actionOrigin: 'https://example.test', actionPath: '/submit', method: 'POST', fingerprint: 'form' };
    const file = {
      descriptor: { key: 'file', kind: 'file', name: 'file', id: '', label: 'Attachment', index: 0 },
      value: { tag: 'file', files: [{ name: 'example.pdf', path: 'C:\\private\\example.pdf' }] },
      included: true,
    } as const;
    const excluded = {
      descriptor: { key: 'private', kind: 'text', name: 'private', id: '', label: 'Private', index: 1 },
      value: { tag: 'text', value: 'excluded value' },
      included: false,
    } as const;
    const text = {
      descriptor: { key: 'name', kind: 'text', name: 'name', id: '', label: 'Name', index: 2 },
      value: { tag: 'text', value: 'shared value' },
      included: true,
      waitAfterFillMs: 200,
    } as const;
    const selected = { id: 'selected', name: 'Selected', schemaVersion: 1, form, fields: [file, excluded, text], createdAt: 1, updatedAt: 2, lastUsedAt: 3, waitAfterFillMs: 500 };
    const other = { ...selected, id: 'other', name: 'Other filling', fields: [] };
    const backup = { format: 'form-filler-backup', version: 1, fillings: [selected, other] };
    const exportSelected: Message = { type: 'EXPORT_FILLINGS', requestId: 'share', ids: [selected.id] };
    expect(await dispatch(exportSelected, optionsPage)).toMatchObject({ ok: false });

    await dispatch(unlockMessage);
    await dispatch({ type: 'IMPORT_BACKUP', requestId: 'seed', json: JSON.stringify(backup) }, optionsPage);
    expect(await dispatch(exportSelected, { url: 'https://example.test' })).toMatchObject({ ok: false });
    expect(await dispatch({ ...exportSelected, ids: [] }, optionsPage)).toMatchObject({ ok: false });
    expect(await dispatch({ ...exportSelected, ids: [selected.id, 'missing'] }, optionsPage)).toMatchObject({ ok: false });

    const shared = await dispatch(exportSelected, optionsPage);
    if (!shared.ok || !shared.sharedFillings) throw new Error('Could not export the selected filling.');
    const sharedJson = JSON.stringify(shared.sharedFillings);
    const { lastUsedAt, ...portable } = selected;
    expect(JSON.parse(sharedJson)).toEqual({
      format: 'form-filler-shared-fillings',
      version: 1,
      fillings: [{ ...portable, fields: [{ ...file, value: { tag: 'file', files: [{ name: 'example.pdf' }] } }, text] }],
    });
    expect(await dispatch({ type: 'EXPORT_BACKUP', requestId: 'backup' }, optionsPage)).toMatchObject({ backup });

    await dispatch({ type: 'DELETE_FILLING', requestId: 'remove', id: selected.id });
    const modifiedShare = { ...shared.sharedFillings, fillings: [selected] };
    const importShared: Message = { type: 'IMPORT_FILLINGS', requestId: 'import', json: JSON.stringify(modifiedShare) };
    expect(await dispatch(importShared, { url: 'https://example.test' })).toMatchObject({ ok: false });
    expect(await dispatch({ ...importShared, json: JSON.stringify(backup) }, optionsPage)).toMatchObject({ ok: false });
    expect(await dispatch(importShared, optionsPage)).toMatchObject({ ok: true, importedCount: 1, skippedCount: 0 });
    expect(await dispatch(importShared, optionsPage)).toMatchObject({ ok: true, importedCount: 0, skippedCount: 1 });
    expect(await dispatch(exportSelected, optionsPage)).toEqual(shared);
    const library = await dispatch({ type: 'LIST_LIBRARY', requestId: 'library' }, optionsPage);
    if (!library.ok) throw new Error(library.error);
    expect(library.fillings).toEqual([...shared.sharedFillings.fillings, other]);
    expect(JSON.stringify(local)).not.toContain('shared value');
  });

  it('keeps drafts reviewable with prompts off and uses the saved duration when enabled', async () => {
    const origin = 'https://example.test';
    const sender = { tab: { id: 1, url: origin } } as chrome.runtime.MessageSender;
    local.config = { enabledOrigins: [origin] };
    await dispatch(unlockMessage);
    const form = { origin, pathname: '/', formId: '', formName: '', actionOrigin: origin, actionPath: '/', method: 'post', formIndex: 0, fingerprint: 'form' };
    const submission: Message = { type: 'SUBMISSION_OBSERVED', requestId: 'submit', form: { form, fields: [], capturedAt: Date.now(), revision: 1, completeness: 'complete' } };
    const pending = { type: 'GET_PENDING_SUBMISSION', requestId: 'pending', origin } as const;

    const captured = await dispatch(submission, sender);
    expect(captured).toMatchObject({ ok: true, draftId: expect.any(String), submissionPromptSeconds: undefined });
    expect(sendToTab).not.toHaveBeenCalledWith(1, { type: 'SUBMISSION_DRAFT_READY' });
    expect(await dispatch(pending, sender)).toEqual({ ok: true, requestId: 'pending' });
    expect(await dispatch({ type: 'LIST_LIBRARY', requestId: 'library' })).toMatchObject({ ok: true, drafts: [{ form }] });

    local.submissionPrompt = { enabled: true };
    expect(await dispatch(pending, sender)).toMatchObject({ draftId: expect.any(String), pendingForm: form, submissionPromptSeconds: 3 });
    const { setSubmissionPromptSettings } = await import('../src/storage');
    await setSubmissionPromptSettings({ enabled: true, seconds: 7 });
    let draftIdsAtNotification: unknown;
    sendToTab.mockImplementationOnce(async () => { draftIdsAtNotification = session.draftIds; });
    const latest = await dispatch(submission, sender);
    expect(latest).toMatchObject({ ok: true, draftId: expect.any(String), submissionPromptSeconds: 7 });
    expect(sendToTab).toHaveBeenCalledWith(1, { type: 'SUBMISSION_DRAFT_READY' });
    expect(draftIdsAtNotification).toContain(latest.ok && latest.draftId);
  });

  it('uses the full document URL for ignore rules and restores capture when they are removed', async () => {
    const origin = 'http://example.test';
    const sender = { url: `${origin}/form?name=a+b#section`, tab: { id: 1, url: `${origin}/other` } as chrome.tabs.Tab };
    const popup = { url: 'chrome-extension://test/popup.html' };
    local.config = { enabledOrigins: [origin] };
    local.submissionPrompt = { enabled: true };
    const form = { origin, pathname: '/form', formId: '', formName: '', actionOrigin: origin, actionPath: '/submit', method: 'post', fingerprint: 'form' };
    const capture: Message = { type: 'CAPTURE_FORM', requestId: 'capture', form: { form, fields: [], capturedAt: 1, revision: 1, completeness: 'complete' } };
    const submit = { ...capture, type: 'SUBMISSION_OBSERVED' } as const;

    const patterns = ['http://*/form?name=+*', 'http://*/form?name=*+b*#section'];
    const update: Message = { type: 'SET_IGNORED_URLS', requestId: 'update', patterns, previousPatterns: [] };
    expect(await dispatch(update, popup)).toMatchObject({ ok: true, ignoredUrlPatterns: patterns });
    await dispatch(unlockMessage);
    expect(await dispatch(capture, sender)).toMatchObject({ ok: false, error: 'Saving is disabled for this URL.' });
    expect(await dispatch(submit, sender)).toEqual({ ok: true, requestId: 'capture', message: 'This URL is ignored.' });
    expect(session.draftIds).toBeUndefined();
    expect(sendToTab).not.toHaveBeenCalledWith(1, { type: 'SUBMISSION_DRAFT_READY' });
    expect(await dispatch(capture, { ...sender, url: sender.url.replace('#section', '#other') })).toMatchObject({ ok: true, draftId: expect.any(String) });

    const literalUrl = `${origin}/form?name=*`;
    await dispatch({ type: 'IGNORE_CURRENT_URL', requestId: 'ignore' }, { ...sender, url: literalUrl });
    const edited = [...patterns, `${origin}/form?name=\\*`];
    expect(await dispatch({ type: 'LIST_IGNORED_URLS', requestId: 'list' }, popup)).toMatchObject({ ok: true, ignoredUrlPatterns: edited });
    expect(await dispatch(capture, { ...sender, url: literalUrl })).toMatchObject({ ok: false });
    expect(await dispatch(capture, { ...sender, url: literalUrl.replace('*', 'literal') })).toMatchObject({ ok: true });
    expect(await dispatch({ ...update, patterns: [], previousPatterns: edited }, popup)).toMatchObject({ ok: true });
    expect(await dispatch(submit, sender)).toMatchObject({ ok: true, draftId: expect.any(String) });
  });

  it('keeps the first unlock when a status request overlaps its session write', async () => {
    const gate = deferred();
    sessionSet.mockImplementationOnce(async (values) => { await gate.promise; Object.assign(session, values); });
    const unlock = dispatch(unlockMessage);
    await vi.waitFor(() => expect(sessionSet).toHaveBeenCalled());
    const status = dispatch({ type: 'GET_SITE_STATUS', requestId: 'during-unlock' });
    // Let the concurrent request reach the vault state check before committing.
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    gate.resolve();
    expect(await unlock).toMatchObject({ ok: true });
    expect(await status).toMatchObject({ ok: true, status: { unlocked: true } });
    expect(await dispatch({ type: 'LIST_LIBRARY', requestId: 'library' })).toMatchObject({ ok: true });
    expect(sessionClear).not.toHaveBeenCalled();
    expect(sendToTab).toHaveBeenCalledWith(1, { type: 'VAULT_STATE', unlocked: true });
  });

  it('finishes an in-flight lock before committing a new unlock', async () => {
    await dispatch(unlockMessage);
    const gate = deferred();
    sessionClear.mockImplementationOnce(async () => { await gate.promise; for (const key of Object.keys(session)) delete session[key]; });
    const lock = dispatch({ type: 'LOCK_VAULT', requestId: 'lock' });
    await vi.waitFor(() => expect(sessionClear).toHaveBeenCalled());
    const unlock = dispatch(unlockMessage);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    gate.resolve();
    await lock;
    expect(await unlock).toMatchObject({ ok: true });
    expect(await dispatch({ type: 'GET_SITE_STATUS', requestId: 'after-lock' })).toMatchObject({ ok: true, status: { unlocked: true } });
    expect(sendToTab.mock.calls.slice(-2).map((call) => call[1].unlocked)).toEqual([false, true]);
  });

  it('allows a correct unlock after a failed passphrase attempt', async () => {
    await dispatch(unlockMessage);
    await dispatch({ type: 'LOCK_VAULT', requestId: 'lock' });
    expect(await dispatch({ ...unlockMessage, passphrase: 'wrong passphrase' })).toMatchObject({ ok: false });
    expect(await dispatch(unlockMessage)).toMatchObject({ ok: true });
    expect(await dispatch({ type: 'LIST_LIBRARY', requestId: 'library' })).toMatchObject({ ok: true });
  });

  it('defaults to locking after eight hours of inactivity', async () => {
    vi.useFakeTimers();
    await dispatch(unlockMessage);
    await vi.advanceTimersByTimeAsync(8 * 60 * 60 * 1000 - 1);
    expect(await dispatch({ type: 'GET_SITE_STATUS', requestId: 'before-expiry' })).toMatchObject({ status: { unlocked: true } });
    await vi.advanceTimersByTimeAsync(1);
    expect(await dispatch({ type: 'GET_SITE_STATUS', requestId: 'expired' })).toMatchObject({ ok: true, status: { unlocked: false } });
    expect(session.sessionDataKey).toBeUndefined();
    expect(await dispatch({ type: 'LIST_LIBRARY', requestId: 'locked' })).toMatchObject({ ok: false });
  });

  it('persists a custom timeout and locks from the alarm after the last vault use', async () => {
    vi.useFakeTimers();
    expect(await dispatch({ type: 'SET_VAULT_LOCK_MINUTES', requestId: 'settings', minutes: 1 }, optionsPage)).toMatchObject({ ok: true });
    await dispatch(unlockMessage);
    const alarm = { name: 'form-filler-vault-lock' };
    expect(createAlarm).toHaveBeenLastCalledWith(alarm.name, { when: Date.now() + 60_000 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await dispatch({ type: 'LIST_LIBRARY', requestId: 'use' })).toMatchObject({ ok: true });
    vi.resetModules();
    await import('../src/worker');
    await vi.advanceTimersByTimeAsync(30_000);
    onAlarm(alarm);
    await vi.advanceTimersByTimeAsync(0);
    expect(session.sessionDataKey).toBeDefined();
    expect(createAlarm).toHaveBeenLastCalledWith(alarm.name, { when: Date.now() + 30_000 });
    await vi.advanceTimersByTimeAsync(30_000);
    onAlarm(alarm);
    await vi.advanceTimersByTimeAsync(0);
    expect(session.sessionDataKey).toBeUndefined();
  });

  it('rejects invalid timeouts and applies a shorter saved timeout immediately', async () => {
    vi.useFakeTimers();
    await dispatch(unlockMessage);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    const setting = { type: 'SET_VAULT_LOCK_MINUTES', requestId: 'settings' } as const;
    expect(await dispatch({ ...setting, minutes: 0 }, optionsPage)).toMatchObject({ ok: false });
    expect(await dispatch({ ...setting, minutes: 1 }, { url: 'https://example.test' })).toMatchObject({ ok: false });
    expect(session.sessionDataKey).toBeDefined();
    expect(await dispatch({ ...setting, minutes: 1 }, optionsPage)).toMatchObject({ ok: true });
    expect(session.sessionDataKey).toBeUndefined();
  });

  it('keeps auto-lock disabled across worker restarts and starts a fresh timeout when re-enabled', async () => {
    vi.useFakeTimers();
    const setting = { type: 'SET_VAULT_AUTO_LOCK_DISABLED', requestId: 'auto-lock', disabled: true } as const;
    const alarm = { name: 'form-filler-vault-lock' };
    await dispatch({ type: 'SET_VAULT_LOCK_MINUTES', requestId: 'timeout', minutes: 1 }, optionsPage);
    await dispatch(unlockMessage);
    expect(await dispatch(setting, { url: 'https://example.test' })).toMatchObject({ ok: false });
    expect(await dispatch(setting, optionsPage)).toMatchObject({ ok: true });
    expect(clearAlarm).toHaveBeenCalledWith(alarm.name);

    vi.resetModules();
    await import('../src/worker');
    await vi.advanceTimersByTimeAsync(120_000);
    onAlarm(alarm);
    await vi.advanceTimersByTimeAsync(0);
    expect(await dispatch({ type: 'GET_SITE_STATUS', requestId: 'past-timeout' })).toMatchObject({ status: { unlocked: true } });

    expect(await dispatch({ ...setting, disabled: false }, optionsPage)).toMatchObject({ ok: true });
    expect(createAlarm).toHaveBeenLastCalledWith(alarm.name, { when: Date.now() + 60_000 });
    await vi.advanceTimersByTimeAsync(60_000);
    onAlarm(alarm);
    await vi.advanceTimersByTimeAsync(0);
    expect(session.sessionDataKey).toBeUndefined();
  });

  it('allows manual locking and keeps auto-lock disabled on the next unlock', async () => {
    const setting = { type: 'SET_VAULT_AUTO_LOCK_DISABLED', requestId: 'auto-lock', disabled: true } as const;
    expect(await dispatch(setting, optionsPage)).toMatchObject({ ok: true });
    createAlarm.mockClear();
    await dispatch(unlockMessage);
    await dispatch({ type: 'LOCK_VAULT', requestId: 'lock' });
    expect(await dispatch({ type: 'GET_SITE_STATUS', requestId: 'after-lock' })).toMatchObject({ status: { unlocked: false } });
    await dispatch(unlockMessage);
    expect(createAlarm).not.toHaveBeenCalled();
  });

  it('does not wait for a page notification response to unlock or expire the vault', async () => {
    sendToTab.mockReturnValue(new Promise(() => {}));
    expect(await dispatch(unlockMessage)).toMatchObject({ ok: true });
    session.activityAt = Date.now() - 8 * 60 * 60 * 1000;
    expect(await dispatch({ type: 'GET_SITE_STATUS', requestId: 'expired' })).toMatchObject({ ok: true, status: { unlocked: false } });
    expect(await dispatch(unlockMessage)).toMatchObject({ ok: true });
  });

  it('times out derivation, releases the queue, and ignores a late vault creation', async () => {
    vi.useFakeTimers();
    const gate = deferred();
    vi.mocked(createVault).mockImplementationOnce(async () => { await gate.promise; return { meta: { version: 1, salt: 'late', wrappedKey: 'late', wrapIv: 'late' }, dataKey: new Uint8Array(32).fill(9) }; });
    const first = dispatch(unlockMessage);
    const queued = dispatch({ ...unlockMessage, requestId: 'queued' });
    await vi.advanceTimersByTimeAsync(8000);
    expect(await first).toMatchObject({ ok: false, error: 'Unlock timed out. Try again.' });
    expect(await queued).toMatchObject({ ok: false, error: 'Unlock timed out. Try again.' });
    expect(await dispatch({ type: 'GET_SITE_STATUS', requestId: 'after-timeout' })).toMatchObject({ status: { unlocked: false } });
    expect(await dispatch(unlockMessage)).toMatchObject({ ok: true });
    gate.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(local.vaultMeta).toMatchObject({ salt: 'salt' });
    expect(session.sessionDataKey).toBe(btoa(String.fromCharCode(...new Uint8Array(32).fill(7))));
  });

  it('keeps the worker responsive while startup script registration is stalled', async () => {
    local.config = { enabledOrigins: ['https://example.test'] };
    getScripts.mockReturnValue(new Promise(() => {}));
    vi.resetModules(); await import('../src/worker');
    expect(await dispatch(unlockMessage)).toMatchObject({ ok: true });
    expect(await dispatch({ type: 'GET_SITE_STATUS', requestId: 'status' })).toMatchObject({ status: { unlocked: true } });
    expect(getScripts).toHaveBeenCalled();
  });

  it('accepts a duplicate registration only when Chrome confirms the script exists', async () => {
    local.config = { enabledOrigins: ['https://example.test'] };
    getScripts.mockResolvedValueOnce([]).mockResolvedValue([{ id: 'registered' }]);
    registerScripts.mockRejectedValueOnce(new Error('Duplicate script ID'));
    startup();
    await vi.waitFor(() => expect(getScripts).toHaveBeenCalledTimes(2));
    expect(await dispatch(unlockMessage)).toMatchObject({ ok: true });
    expect(registerScripts).toHaveBeenCalledOnce();
  });
});
