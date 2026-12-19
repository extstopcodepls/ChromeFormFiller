import './ui.css';
import './library.css';
import { newRequestId, sendMessage } from './messages';
import { matchesForForm } from './matching';
import { MAX_WAIT_AFTER_FILL_MS } from './delay';
import { filePathStatus } from './replay';
import { DEFAULT_SUBMISSION_PROMPT_SECONDS, getFillOnSelection, getSubmissionPromptSettings, getVaultAutoLockDisabled, getVaultLockMinutes, MAX_SUBMISSION_PROMPT_SECONDS, setFillOnSelection, setSubmissionPromptSettings } from './storage';
import type { CapturedField, FieldValue, PendingDraft, SavedFilling } from './types';
import { createUnlockForm } from './unlock-form';

const app = document.querySelector('#app')!; let entries: SavedFilling[] = []; let draft: PendingDraft | undefined; let unlocked = false;
let libraryLoad = 0;
const libraryParams = new URLSearchParams(location.search);
let pendingEditId = libraryParams.get('edit') || undefined;
const selectedIds = new Set<string>();
function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] { const element = document.createElement(tag); if (className) element.className = className; if (text !== undefined) element.textContent = text; return element; }
function message(type: string, extra: Record<string, unknown> = {}): Promise<any> { return sendMessage<any>({ type, requestId: newRequestId(), ...extra } as any); }
function show(text: string, kind = 'status'): HTMLElement { const node = el('div', kind, text); return node; }
function waitInput(value: number | undefined = 0, perField = false): { node: HTMLElement; read: () => number | null } {
  const label = el('label', 'editor-field'); label.append(el('span', undefined, perField ? 'Wait after this field (milliseconds)' : 'Default wait after each field (milliseconds)'));
  const hasValue = value !== undefined && Number.isInteger(value) && value >= 0 && value <= MAX_WAIT_AFTER_FILL_MS;
  const input = document.createElement('input'); input.type = 'number'; input.min = '0'; input.max = String(MAX_WAIT_AFTER_FILL_MS); input.step = '1'; input.value = hasValue ? String(value) : ''; input.placeholder = perField ? 'Use default' : '0'; input.ariaLabel = perField ? 'Wait after this field in milliseconds, blank uses default' : 'Default wait after each field in milliseconds';
  label.append(input, el('small', undefined, perField ? 'Leave blank to use the filling default.' : 'Applied after each included field is set and verified.')); return { node: label, read: () => { if (perField && input.value.trim() === '') return null; const parsed = Number(input.value); return Number.isInteger(parsed) && parsed >= 0 && parsed <= MAX_WAIT_AFTER_FILL_MS ? parsed : 0; } };
}
const icons = {
  form: 'M6 3h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM8 8h8M8 12h8M8 16h4',
  vault: 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 14v3',
  backup: 'M3 4h18v5H3zM5 9v11h14V9M10 13h4',
  settings: 'M3 7h3m5 0h10M3 17h10m5 0h3M11 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0ZM18 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Z',
};

function icon(name: keyof typeof icons): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', icons[name]);
  svg.append(path);
  return svg;
}

function heading(name: keyof typeof icons, title: string): HTMLElement {
  const node = el('h2');
  node.append(icon(name), title);
  return node;
}

function renderShell(): void {
  const availableIds = new Set(entries.map((entry) => entry.id));
  for (const id of selectedIds) if (!availableIds.has(id)) selectedIds.delete(id);
  app.replaceChildren();
  const page = el('main', 'page');
  backup.updateControls();
  sharing.updateControls();
  const editId = unlocked ? pendingEditId : undefined;
  const header = el('header');
  header.append(icon('form'), el('h1', 'title', 'Saved fillings'), el('p', 'muted', 'Values and reusable file paths are encrypted locally. The vault has no passphrase recovery.'));
  const overview = el('div', 'overview');
  const sidebar = el('div', 'sidebar');
  sidebar.append(renderUnlock(), backup.card);
  overview.append(sidebar, settings);
  page.append(header, overview, renderDraft(), renderLibrary(editId));
  app.append(page);
  if (editId) {
    pendingEditId = undefined;
    page.querySelector('.editor')?.closest('.entry-card')?.scrollIntoView();
  }
}
function createTransferControls(kind: 'backup' | 'sharing'): { card: HTMLElement; updateControls: () => void } {
  const shared = kind === 'sharing';
  const card = el('section', 'card');
  const help = el('p', 'muted', shared
    ? 'Select the fillings you want to share. Review their saved values before sharing the unencrypted JSON file.'
    : 'The JSON file is unencrypted and may contain sensitive values and local file paths. Store it where you control access.');
  const lockedHelp = el('p', 'muted', shared ? 'Unlock the vault to share or import fillings.' : 'Unlock the vault to export or import a backup.');
  const actions = el('div', 'row');
  const exportButton = el('button', 'button', shared ? 'Export selected' : 'Export JSON');
  const importButton = el('button', 'button', shared ? 'Import shared fillings' : 'Import JSON');
  const clearButton = shared ? el('button', 'button', 'Clear selection') : undefined;
  const picker = el('input');
  picker.type = 'file';
  picker.accept = '.json,application/json';
  picker.hidden = true;
  const feedback = el('div', 'small');
  feedback.setAttribute('role', 'status');
  actions.append(exportButton);
  if (clearButton) actions.append(clearButton);
  actions.append(importButton, picker);
  card.append(shared ? el('h3', undefined, 'Share fillings') : heading('backup', 'Backup'), help, lockedHelp, actions, feedback);

  let busy = false;
  const updateControls = (): void => {
    lockedHelp.hidden = unlocked;
    importButton.disabled = !unlocked || busy;
    exportButton.disabled = importButton.disabled || (shared && !selectedIds.size);
    if (clearButton) {
      exportButton.textContent = selectedIds.size ? `Export selected (${selectedIds.size})` : 'Export selected';
      clearButton.disabled = !unlocked || !selectedIds.size;
    }
  };
  clearButton?.addEventListener('click', () => {
    selectedIds.clear();
    app.querySelectorAll<HTMLInputElement>('.share-selection').forEach((checkbox) => { checkbox.checked = false; });
    updateControls();
  });
  const run = async (label: string, operation: () => Promise<string>): Promise<void> => {
    busy = true;
    updateControls();
    feedback.textContent = label;
    try {
      feedback.textContent = await operation();
    } catch (error) {
      feedback.textContent = error instanceof Error ? error.message : 'Could not complete the operation.';
    } finally {
      busy = false;
      updateControls();
    }
  };
  exportButton.addEventListener('click', () => void run(shared ? 'Preparing selected fillings…' : 'Preparing backup…', async () => {
    const requestId = newRequestId();
    const response = await sendMessage(shared
      ? { type: 'EXPORT_FILLINGS', requestId, ids: [...selectedIds] }
      : { type: 'EXPORT_BACKUP', requestId });
    if (!response.ok) throw new Error(response.error);
    const file = shared ? response.sharedFillings : response.backup;
    if (!file) throw new Error('Could not export the fillings.');
    const blob = new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = el('a');
    link.href = url;
    link.download = `${file.format}-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return shared ? 'Download started.' : 'Backup download started.';
  }));
  importButton.addEventListener('click', () => picker.click());
  picker.addEventListener('change', () => {
    const file = picker.files?.[0];
    picker.value = '';
    if (!file || busy || !unlocked) return;
    void run(shared ? 'Importing shared fillings…' : 'Importing backup…', async () => {
      const response = await sendMessage({ type: shared ? 'IMPORT_FILLINGS' : 'IMPORT_BACKUP', requestId: newRequestId(), json: await file.text() });
      if (!response.ok) throw new Error(response.error);
      await loadData();
      return `Imported ${response.importedCount ?? 0}. Skipped ${response.skippedCount ?? 0} already present.`;
    });
  });
  return { card, updateControls };
}
const backup = createTransferControls('backup');
const sharing = createTransferControls('sharing');
function createSubmissionPromptForm(): HTMLFormElement {
  const form = el('form', 'preference');
  const showPrompt = el('input');
  showPrompt.type = 'checkbox';
  const toggle = el('label', 'check-row');
  toggle.append(showPrompt, document.createTextNode('Show save prompt after submitting a form'));

  const seconds = el('input');
  seconds.type = 'number';
  seconds.min = '1';
  seconds.max = String(MAX_SUBMISSION_PROMPT_SECONDS);
  seconds.step = '1';
  seconds.required = true;
  const duration = el('label', 'editor-field', 'Dismiss prompt after (seconds)');
  duration.append(seconds);
  const help = el('small', 'muted', `Default duration is ${DEFAULT_SUBMISSION_PROMPT_SECONDS} seconds.`);
  help.id = 'prompt-duration-help';
  seconds.setAttribute('aria-describedby', help.id);

  const save = el('button', 'button', 'Save prompt settings');
  save.type = 'submit';
  const actions = el('div', 'row');
  actions.append(duration, save);
  const feedback = el('div', 'small');
  feedback.setAttribute('role', 'status');
  form.append(toggle, actions, help, feedback);

  showPrompt.disabled = seconds.disabled = save.disabled = true;
  void getSubmissionPromptSettings().then((settings) => {
    showPrompt.checked = settings.enabled;
    seconds.value = String(settings.seconds);
    showPrompt.disabled = seconds.disabled = save.disabled = false;
  }).catch(() => { feedback.textContent = 'Could not load the save prompt settings.'; });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    showPrompt.disabled = seconds.disabled = save.disabled = true;
    feedback.textContent = '';
    try {
      await setSubmissionPromptSettings({ enabled: showPrompt.checked, seconds: seconds.valueAsNumber });
      feedback.textContent = 'Save prompt settings saved.';
    } catch (error) {
      feedback.textContent = error instanceof Error ? error.message : 'Could not save the prompt settings.';
    } finally {
      showPrompt.disabled = seconds.disabled = save.disabled = false;
    }
  });
  return form;
}
function createFillOnSelectionSetting(): HTMLElement {
  const setting = el('div', 'preference');
  const checkbox = el('input');
  checkbox.type = 'checkbox';
  checkbox.disabled = true;
  const label = el('label', 'check-row');
  label.append(checkbox, document.createTextNode('Fill immediately when selecting a saved filling in the floating panel'));
  const feedback = el('div', 'small');
  feedback.setAttribute('role', 'status');
  setting.append(label, feedback);

  void getFillOnSelection().then((enabled) => {
    checkbox.checked = enabled;
    checkbox.disabled = false;
  }).catch(() => { feedback.textContent = 'Could not load the fill-on-selection setting.'; });

  checkbox.addEventListener('change', async () => {
    const enabled = checkbox.checked;
    checkbox.disabled = true;
    feedback.textContent = '';
    try {
      await setFillOnSelection(enabled);
      feedback.textContent = 'Fill-on-selection setting saved.';
    } catch {
      checkbox.checked = !enabled;
      feedback.textContent = 'Could not save the fill-on-selection setting.';
    } finally {
      checkbox.disabled = false;
    }
  });
  return setting;
}

function createSettings(): HTMLElement {
  const card = el('section', 'card settings');
  const disableAutoLock = el('input');
  disableAutoLock.type = 'checkbox';
  disableAutoLock.disabled = true;
  const toggle = el('label', 'check-row');
  toggle.append(disableAutoLock, document.createTextNode('Disable automatic vault locking'));
  const form = el('form', 'row');
  const label = el('label', 'editor-field', 'Lock vault after this many minutes of inactivity');
  const minutes = el('input');
  minutes.type = 'number';
  minutes.min = '1';
  minutes.step = '1';
  minutes.required = true;
  minutes.disabled = true;
  minutes.setAttribute('aria-describedby', 'vault-timeout-help');
  label.append(minutes);
  const save = el('button', 'button', 'Save timeout');
  save.type = 'submit';
  save.disabled = true;
  const help = el('p', 'muted small', 'Default: 480 minutes (8 hours).');
  help.id = 'vault-timeout-help';
  const feedback = el('div', 'small');
  feedback.setAttribute('role', 'status');
  form.append(label, save);
  const locking = el('div', 'preference');
  locking.append(toggle, form, help, feedback);
  card.append(heading('settings', 'Settings'), locking, createFillOnSelectionSetting(), createSubmissionPromptForm());
  void Promise.all([getVaultLockMinutes(), getVaultAutoLockDisabled()]).then(([value, disabled]) => {
    minutes.value = String(value);
    disableAutoLock.checked = disabled;
    disableAutoLock.disabled = false;
    minutes.disabled = save.disabled = disabled;
  }).catch(() => { feedback.textContent = 'Could not load the vault lock settings.'; });
  disableAutoLock.addEventListener('change', async () => {
    const disabled = disableAutoLock.checked;
    disableAutoLock.disabled = minutes.disabled = save.disabled = true;
    feedback.textContent = '';
    const response = await sendMessage({ type: 'SET_VAULT_AUTO_LOCK_DISABLED', requestId: newRequestId(), disabled });
    if (!response.ok) disableAutoLock.checked = !disabled;
    feedback.textContent = response.ok ? (disabled ? 'Automatic vault locking disabled.' : 'Automatic vault locking enabled.') : response.error;
    disableAutoLock.disabled = false;
    minutes.disabled = save.disabled = disableAutoLock.checked;
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (save.disabled) return;
    const value = minutes.valueAsNumber;
    disableAutoLock.disabled = minutes.disabled = save.disabled = true;
    feedback.textContent = '';
    const response = await sendMessage({ type: 'SET_VAULT_LOCK_MINUTES', requestId: newRequestId(), minutes: value });
    feedback.textContent = response.ok ? 'Vault timeout saved.' : response.error;
    disableAutoLock.disabled = minutes.disabled = save.disabled = false;
  });
  return card;
}
const settings = createSettings();
function renderUnlock(): HTMLElement {
  const card = el('section', 'card');
  card.append(heading('vault', 'Vault'));
  if (unlocked) {
    card.append(el('div', 'muted', 'Vault is unlocked.'));
    const lock = el('button', 'button', 'Lock vault');
    lock.addEventListener('click', () => void message('LOCK_VAULT').then(() => { unlocked = false; entries = []; draft = undefined; renderShell(); }));
    card.append(lock);
  } else card.append(createUnlockForm(() => void loadData()));
  return card;
}
function renderDraft(): HTMLElement { const card = el('section', `card draft${draft ? '' : ''}`); if (!draft) { card.hidden = true; return card; } card.append(el('h2', undefined, draft.submissionObserved ? 'Save this filling?' : 'Review captured filling'), el('p', 'muted', draft.basedOnEarlierSnapshot ? `This snapshot was captured at ${new Date(draft.capturedAt).toLocaleString()}; recent changes may be missing.` : 'This is a submission attempt, not proof that the server accepted it.'));
  const name = document.createElement('input'); name.value = `${draft.form.origin.replace(/^https?:\/\//, '')}${draft.form.pathname === '/' ? '' : draft.form.pathname}`; name.ariaLabel = 'Filling name'; const nameLabel = el('label', 'field'); nameLabel.append(el('span', undefined, 'Name')); nameLabel.append(name); const delay = waitInput(); card.append(nameLabel, delay.node);
  const fields = fieldChecklist(draft.fields); card.append(fields.node); const row = el('div', 'row'); const save = el('button', 'button primary', 'Save new'); save.addEventListener('click', () => void saveDraft(name.value, fields.excluded(), delay.read() ?? 0, fields.waits())); const update = el('button', 'button', 'Update an existing match'); update.addEventListener('click', () => { const current = draft!; const matching = entries.find((entry) => entry.urlPattern === undefined && entry.form.origin === current.form.origin && entry.form.pathname === current.form.pathname && entry.form.fingerprint === current.form.fingerprint) ?? matchesForForm(entries, current.form, current.pageUrl)[0]; if (!matching) { card.append(show('No existing matching filling is available.')); return; } void message('UPDATE_FILLING', { id: matching.id, name: name.value, excludedKeys: fields.excluded(), waitAfterFillMs: delay.read() ?? 0, fieldWaitAfterFillMs: fields.waits() }).then((response) => { if (response.ok) { draft = undefined; void loadData(); } else card.append(show(response.error)); }); }); const dismiss = el('button', 'button danger', 'Dismiss'); dismiss.addEventListener('click', () => void message('DISMISS_DRAFT', { id: draft!.id }).then(() => { draft = undefined; renderShell(); })); const never = el('button', 'button danger', 'Never offer for this form'); never.addEventListener('click', () => void message('IGNORE_FORM', { form: draft!.form }).then((response) => { if (response.ok) { draft = undefined; void loadData(); } else card.append(show(response.error)); })); row.append(save, update, dismiss, never); card.append(row); return card; }
function fieldChecklist(fields: CapturedField[]): { node: HTMLElement; excluded: () => string[]; waits: () => Record<string, number | null> } {
  const node = el('div', 'fields');
  const checks: { key: string; check: HTMLInputElement }[] = [];
  const waits = new Map<string, () => number | null>();
  const controls = el('div', 'row');
  const setAll = (checked: boolean): void => checks.forEach(({ check }) => { if (!check.disabled) check.checked = checked; });
  const checkAll = el('button', 'button', 'Check all');
  checkAll.type = 'button';
  checkAll.addEventListener('click', () => setAll(true));
  const uncheckAll = el('button', 'button', 'Uncheck all');
  uncheckAll.type = 'button';
  uncheckAll.addEventListener('click', () => setAll(false));
  controls.append(checkAll, uncheckAll);
  node.append(controls);
  fields.forEach((field) => {
    const label = el('label', 'check');
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = field.included;
    check.disabled = !!field.unavailableReason;
    const text = el('span');
    text.append(document.createTextNode(`${field.descriptor.label || field.descriptor.name || field.descriptor.kind}: `));
    const value = field.value.tag === 'file' ? (field.value.files.map((file) => file.name).join(', ') || 'no file') : field.value.tag === 'options' ? field.value.values.join(', ') : field.value.tag === 'boolean' ? String(field.value.value) : field.value.tag === 'radio' ? (field.value.value ?? 'none selected') : field.value.value;
    text.append(el('code', undefined, value || '(empty)'));
    if (field.unavailableReason) text.append(el('small', 'muted', ` — ${field.unavailableReason}`));
    label.append(check, text);
    const row = el('div', 'field-check-row'); const wait = waitInput(field.waitAfterFillMs, true); row.append(label, wait.node); node.append(row); waits.set(field.descriptor.key, wait.read);
    checks.push({ key: field.descriptor.key, check });
  });
  return { node, excluded: () => checks.filter((item) => !item.check.checked).map((item) => item.key), waits: () => Object.fromEntries([...waits.entries()].map(([key, read]) => [key, read()])) };
}
async function saveDraft(name: string, excludedKeys: string[], waitAfterFillMs: number, fieldWaitAfterFillMs: Record<string, number | null>): Promise<void> { if (!draft) return; const response = await message('SAVE_FILLING', { draftId: draft.id, name, excludedKeys, waitAfterFillMs, fieldWaitAfterFillMs }); if (!response.ok) { app.querySelector('.draft')?.append(show(response.error)); return; } draft = undefined; await loadData(); }
function fieldLabel(field: CapturedField): string { return field.descriptor.label || field.descriptor.name || field.descriptor.kind; }
function editorTextValue(field: CapturedField): string { if (field.value.tag === 'text') return field.value.value; if (field.value.tag === 'boolean') return String(field.value.value); if (field.value.tag === 'radio') return field.value.value ?? ''; if (field.value.tag === 'options') return field.value.values.join(', '); return field.value.files.map((file) => file.name).join(', '); }
function renderValueEditor(field: CapturedField, showLabel = true): { node: HTMLElement; read: () => FieldValue } {
  const label = el('label', 'editor-field'); if (showLabel) label.append(el('span', undefined, fieldLabel(field)));
  if (field.value.tag === 'file') {
    if (field.value.files.length) {
      const files = el('ul', 'saved-file-paths');
      for (const file of field.value.files) {
        const item = el('li');
        if (filePathStatus(file.path) === 'usable') item.append(el('code', undefined, file.path));
        else item.append(el('span', undefined, file.name), el('small', undefined, ' — no reusable local path'));
        files.append(item);
      }
      label.append(files);
      if (field.unavailableReason) label.append(el('small', undefined, field.unavailableReason));
    } else {
      label.append(el('small', undefined, 'No file selected. File selections must be captured again from the form.'));
    }
    return { node: label, read: () => field.value };
  }
  if (field.value.tag === 'boolean') { const input = document.createElement('input'); input.type = 'checkbox'; input.checked = field.value.value; const toggle = el('span', 'editor-toggle'); toggle.append(input, document.createTextNode('Enabled')); label.replaceChildren(toggle); return { node: label, read: () => ({ tag: 'boolean', value: input.checked }) }; }
  const input = field.descriptor.kind === 'textarea' ? document.createElement('textarea') : document.createElement('input');
  if (input instanceof HTMLInputElement) { input.type = ['text', 'search', 'email', 'url', 'tel', 'number', 'range', 'date', 'time', 'month', 'week', 'datetime-local', 'color'].includes(field.descriptor.kind) ? field.descriptor.kind : 'text'; }
  input.value = editorTextValue(field); input.ariaLabel = fieldLabel(field); label.append(input);
  if (field.value.tag === 'options') label.append(el('small', undefined, 'For multiple selections, separate option values with commas.'));
  if (field.value.tag === 'radio') label.append(el('small', undefined, 'Enter the saved option value, or leave blank for no selection.'));
  return { node: label, read: () => field.value.tag === 'options' ? { tag: 'options', values: input.value.split(',').map((value) => value.trim()).filter(Boolean) } : field.value.tag === 'radio' ? { tag: 'radio', value: input.value || null } : { tag: 'text', value: input.value } };
}
function renderEntryEditor(entry: SavedFilling, onCancel: () => void): HTMLElement {
  const editor = el('div', 'editor');
  const name = el('input');
  name.value = entry.name;
  name.ariaLabel = 'Filling name';
  const nameLabel = el('label', 'editor-field');
  nameLabel.append(el('span', undefined, 'Name'), name);
  const savedUrl = fillingUrl(entry);
  const url = el('input');
  url.inputMode = 'url';
  url.spellcheck = false;
  url.value = savedUrl;
  const urlLabel = el('label', 'editor-field');
  const urlHelp = el('small', undefined, 'Use * for any sequence of characters or \\* for a literal asterisk. Patterns match the full URL. Plain URLs match the site and path.');
  urlHelp.id = 'filling-url-help';
  url.setAttribute('aria-describedby', urlHelp.id);
  urlLabel.append(el('span', undefined, 'URL'), url);
  const delay = waitInput(entry.waitAfterFillMs);
  const urlField = el('div', 'editor-field');
  urlField.append(urlLabel, urlHelp);
  editor.append(nameLabel, urlField, delay.node);
  editor.append(el('p', 'muted small', 'Arrange fields in the order they should be filled.'));
  const fields = el('div', 'editor-fields'); const values = new Map<string, () => FieldValue>(); const included = new Map<string, HTMLInputElement>();
  const fieldOrder = [...entry.fields]; const rows = new Map<string, HTMLElement>(); const moveButtons = new Map<string, { up: HTMLButtonElement; down: HTMLButtonElement }>();
  const updateMoveButtons = (): void => fieldOrder.forEach((field, index) => { const buttons = moveButtons.get(field.descriptor.key)!; buttons.up.disabled = index === 0; buttons.down.disabled = index === fieldOrder.length - 1; });
  const moveField = (key: string, direction: -1 | 1): void => { const index = fieldOrder.findIndex((field) => field.descriptor.key === key); const nextIndex = index + direction; if (index < 0 || nextIndex < 0 || nextIndex >= fieldOrder.length) return; const [field] = fieldOrder.splice(index, 1); fieldOrder.splice(nextIndex, 0, field); const row = rows.get(key)!; const nextRow = fields.children[nextIndex]; if (direction < 0) fields.insertBefore(row, nextRow); else fields.insertBefore(row, nextRow?.nextSibling ?? null); updateMoveButtons(); };
  const fieldWaits = new Map<string, () => number | null>();
  for (const field of fieldOrder) { const row = el('div', 'editor-field-row'); const header = el('div', 'editor-field-header'); header.append(el('strong', 'editor-field-name', fieldLabel(field))); const toggle = el('label', 'editor-toggle'); const check = document.createElement('input'); check.type = 'checkbox'; check.checked = field.included; toggle.append(check, document.createTextNode('Use in filling')); const valueEditor = renderValueEditor(field, false); const fieldDelay = waitInput(field.waitAfterFillMs, true); const controls = el('div', 'editor-reorder'); const up = el('button', 'button reorder-button', '↑'); up.type = 'button'; up.ariaLabel = `Move ${fieldLabel(field)} up`; up.title = up.ariaLabel; const down = el('button', 'button reorder-button', '↓'); down.type = 'button'; down.ariaLabel = `Move ${fieldLabel(field)} down`; down.title = down.ariaLabel; up.addEventListener('click', () => moveField(field.descriptor.key, -1)); down.addEventListener('click', () => moveField(field.descriptor.key, 1)); controls.append(up, down); header.append(toggle, controls); row.append(header, valueEditor.node, fieldDelay.node); fields.append(row); rows.set(field.descriptor.key, row); moveButtons.set(field.descriptor.key, { up, down }); values.set(field.descriptor.key, valueEditor.read); included.set(field.descriptor.key, check); fieldWaits.set(field.descriptor.key, fieldDelay.read); }
  updateMoveButtons();
  const actions = el('div', 'row');
  const save = el('button', 'button primary', 'Save changes');
  const feedback = show('');
  feedback.setAttribute('role', 'status');
  feedback.hidden = true;
  save.addEventListener('click', async () => {
    const fieldValues: Record<string, FieldValue> = {};
    const fieldWaitAfterFillMs: Record<string, number | null> = {};
    const excludedKeys: string[] = [];
    for (const field of fieldOrder) {
      const key = field.descriptor.key;
      fieldValues[key] = values.get(key)!();
      fieldWaitAfterFillMs[key] = fieldWaits.get(key)!();
      if (!included.get(key)!.checked) excludedKeys.push(key);
    }
    save.disabled = true;
    feedback.hidden = true;
    const response = await message('UPDATE_FILLING', {
      id: entry.id,
      name: name.value,
      url: url.value === savedUrl ? undefined : url.value,
      fieldValues,
      excludedKeys,
      fieldOrder: fieldOrder.map((field) => field.descriptor.key),
      waitAfterFillMs: delay.read() ?? 0,
      fieldWaitAfterFillMs,
    });
    if (response.ok) void loadData();
    else {
      save.disabled = false;
      feedback.hidden = false;
      feedback.textContent = response.error;
    }
  });
  const cancel = el('button', 'button', 'Cancel');
  cancel.addEventListener('click', onCancel);
  actions.append(save, cancel);
  editor.append(fields, actions, feedback);
  return editor;
}
function fillingUrl(entry: SavedFilling): string {
  return entry.urlPattern ?? `${entry.form.origin}${entry.form.pathname}`;
}

function renderLibrary(initialEditId?: string): HTMLElement {
  const wrap = el('section');
  let editingId = initialEditId;
  const header = el('div', 'row');
  header.append(heading('form', 'Your fillings'));
  const search = el('input');
  search.placeholder = 'Search by name, site, or path';
  const render = (): void => renderEntries(wrap, search.value, editingId, (id) => {
    editingId = id;
    render();
  });
  search.addEventListener('input', () => { editingId = undefined; render(); });
  header.append(search);
  const clear = el('button', 'button danger', 'Clear vault');
  clear.addEventListener('click', () => {
    if (confirm('Delete every saved filling and lock the vault?')) void message('CLEAR_VAULT').then(() => {
      unlocked = false;
      entries = [];
      draft = undefined;
      renderShell();
    });
  });
  header.append(clear);
  wrap.append(header, sharing.card);
  if (initialEditId && !entries.some((entry) => entry.id === initialEditId)) {
    wrap.append(show('This saved filling is no longer available.'));
  }
  render();
  return wrap;
}

function renderEntries(wrap: HTMLElement, query: string, editingId: string | undefined, setEditing: (id?: string) => void): void {
  wrap.querySelectorAll('.entry-card').forEach((node) => node.remove());
  const normalized = query.toLowerCase();
  const visible = entries.filter((entry) => `${entry.name} ${fillingUrl(entry)}`.toLowerCase().includes(normalized));
  if (!visible.length) {
    wrap.append(el('div', 'card entry-card muted', entries.length ? 'No fillings match your search.' : 'No saved fillings yet.'));
    return;
  }
  for (const entry of visible) {
    const card = el('article', 'card entry-card');
    const layout = el('div', 'entry');
    const copy = el('div');
    const title = el('h3');
    const label = el('label', 'row');
    const select = el('input', 'share-selection');
    select.type = 'checkbox';
    select.checked = selectedIds.has(entry.id);
    select.ariaLabel = `Select ${entry.name} for export`;
    select.addEventListener('change', () => {
      if (select.checked) selectedIds.add(entry.id);
      else selectedIds.delete(entry.id);
      sharing.updateControls();
    });
    label.append(select, entry.name);
    title.append(label);
    copy.append(title, el('small', undefined, `${fillingUrl(entry)} · ${entry.fields.filter((field) => field.included).length} included fields · updated ${new Date(entry.updatedAt).toLocaleDateString()}`));
    const actions = el('div', 'row');
    const edit = el('button', 'button', editingId === entry.id ? 'Editing…' : 'Edit');
    edit.disabled = editingId === entry.id;
    edit.addEventListener('click', () => setEditing(entry.id));
    const rename = el('button', 'button', 'Rename');
    rename.addEventListener('click', () => {
      const name = prompt('New filling name', entry.name);
      if (name?.trim()) void message('UPDATE_FILLING', { id: entry.id, name: name.trim() }).then((response) => {
        if (response.ok) void loadData();
      });
    });
    const remove = el('button', 'button danger', 'Delete');
    remove.addEventListener('click', () => {
      if (confirm(`Delete “${entry.name}”?`)) void message('DELETE_FILLING', { id: entry.id }).then((response) => {
        if (response.ok) void loadData();
      });
    });
    actions.append(edit, rename, remove);
    layout.append(copy, actions);
    card.append(layout);
    if (editingId === entry.id) card.append(renderEntryEditor(entry, () => setEditing()));
    wrap.append(card);
  }
}
async function loadData(): Promise<void> {
  const load = ++libraryLoad;
  const response = await message('LIST_LIBRARY');
  if (load !== libraryLoad) return;
  if (!response.ok) {
    unlocked = false;
    entries = [];
    draft = undefined;
    renderShell();
    return;
  }
  const draftId = libraryParams.get('draft');
  const draftResponse = draftId ? await message('GET_DRAFT', { id: draftId }) : undefined;
  if (load !== libraryLoad) return;
  unlocked = true;
  entries = response.fillings ?? [];
  draft = draftResponse ? draftResponse.ok ? draftResponse.draft : undefined : pendingEditId ? undefined : response.drafts?.[0];
  renderShell();
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session' || !changes.sessionDataKey || changes.sessionDataKey.newValue !== undefined) return;
  libraryLoad++;
  unlocked = false;
  entries = [];
  draft = undefined;
  renderShell();
});
void loadData();
