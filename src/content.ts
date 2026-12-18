import type { CapturedField, ControlKind, FieldDescriptor, FieldMatchKey, FieldValue, FillResult, FormIdentity, FormSnapshot, FormStructure, MatchField, MatchSummary } from './types';
import { createSubmissionGate } from './submission';
import type { Response } from './messages';

declare global { interface Window { __formFillerLoaded?: boolean; } }

// Content scripts can be injected more than once while a dynamic registration
// is being reconciled. Keep all runtime bindings function-scoped so a duplicate
// evaluation cannot collide with top-level lexical declarations in the page's
// extension world.
(() => {
if (window.__formFillerLoaded) return;
window.__formFillerLoaded = true;

const sensitiveWords = /password|passwd|passcode|secret|token|otp|one.?time|verification|auth.?code|cvv|cvc|security.?code|card.?number|cc.?number|iban|ssn|social.?security/i;
const excludedTypes = new Set(['hidden', 'submit', 'reset', 'button', 'image', 'password']);
let vaultUnlocked = false;
let siteEnabled: boolean | undefined;
let debugEnabled = false;
let revision = 0;
let closeActiveSubmissionPrompt: (() => void) | undefined;
let ignoredUrlMatchers: RegExp[] | undefined;
const shownSubmissionDrafts = new Set<string>();
const controllers = new Map<HTMLFormElement, FormController>();
const delaySubmission = createSubmissionGate();

interface ControlPosition { left: number; top: number; }
interface FormController { form: HTMLFormElement; host: HTMLDivElement; button: HTMLButtonElement; menu: HTMLDivElement; status: HTMLDivElement; statusTimer?: number; matches: MatchSummary[]; savedPosition?: ControlPosition; draftId?: string; filledState?: string; filling?: boolean; fillFinished?: Promise<void>; editedDuringFill?: boolean; }

function newRequestId(): string { return crypto.randomUUID(); }
function sendMessage<T>(message: unknown): Promise<T> { return new Promise((resolve) => { chrome.runtime.sendMessage(message, (response: T) => { if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message ?? 'Extension unavailable' } as T); else resolve(response); }); }); }
function request<T extends { ok: boolean }>(message: unknown): Promise<T> { return sendMessage<T>(message); }
function labelFor(control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): string {
  if (control.labels?.length) return Array.from(control.labels).map((label) => label.textContent?.trim() ?? '').join(' ').slice(0, 160);
  const labelledBy = (control.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent?.trim() ?? '').filter(Boolean).join(' ');
  if (labelledBy) return labelledBy.slice(0, 160);
  const labelled = control.getAttribute('aria-label') || control.getAttribute('placeholder');
  return (labelled ?? '').trim().slice(0, 160);
}
function isSensitive(control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): boolean {
  const autocomplete = control.getAttribute('autocomplete') ?? '';
  return sensitiveWords.test(`${control.name} ${control.id} ${autocomplete} ${labelFor(control)}`) || /^(cc-|one-time-code|new-password|current-password)/i.test(autocomplete);
}
function visible(control: HTMLElement): boolean { const style = getComputedStyle(control); const rect = control.getBoundingClientRect(); return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0; }
function controlsFor(form: HTMLFormElement): Array<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement> {
  const controls = Array.from(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('input,textarea,select')).filter((control) => control.form === form);
  return Array.from(new Set(controls));
}
function kindFor(control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): ControlKind | undefined {
  if (control instanceof HTMLTextAreaElement) return 'textarea';
  if (control instanceof HTMLSelectElement) return control.multiple ? 'select-multiple' : 'select-one';
  const type = control.type.toLowerCase();
  if (excludedTypes.has(type)) return undefined;
  if (['text','search','email','url','tel','number','checkbox','radio','range','date','time','month','week','datetime-local','color','file'].includes(type)) return type as ControlKind;
  return 'text';
}
function eligible(control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): boolean {
  const kind = kindFor(control); return !!kind && !control.disabled && !(control instanceof HTMLInputElement && control.readOnly) && !isSensitive(control);
}
function eligibilityReason(control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): string {
  if (!kindFor(control)) return `excluded input type: ${control instanceof HTMLInputElement ? control.type.toLowerCase() : control.tagName.toLowerCase()}`;
  if (control.disabled) return 'disabled';
  if (control instanceof HTMLInputElement && control.readOnly) return 'read-only';
  if (isSensitive(control)) return 'sensitive field policy';
  return 'eligible';
}
function controlTrace(control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, index: number): Record<string, unknown> {
  return { index, tag: control.tagName.toLowerCase(), type: control instanceof HTMLInputElement ? control.type.toLowerCase() : undefined, kind: kindFor(control), id: control.id || '(none)', name: control.name || '(none)', label: labelFor(control) || '(none)', eligible: eligible(control), reason: eligibilityReason(control) };
}
function formTrace(form: FormIdentity): Record<string, unknown> {
  return { origin: form.origin, pathname: form.pathname, id: form.formId || '(none)', name: form.formName || '(none)', index: form.formIndex, actionOrigin: form.actionOrigin, actionPath: form.actionPath, method: form.method, fingerprint: form.fingerprint };
}
function fieldTrace(field: MatchField): Record<string, unknown> {
  const descriptor = field.descriptor;
  return { resultKey: descriptor.key, kind: descriptor.kind, matchKeys: descriptor.matchKeys ?? [], id: descriptor.id || '(none)', name: descriptor.name || '(none)', label: descriptor.label || '(none)', position: descriptor.index, included: field.included };
}
function optionSignature(control: HTMLSelectElement): string { return Array.from(control.options).map((option) => `${option.value}:${option.textContent?.trim() ?? ''}`).join('|').slice(0, 800); }
function stableFieldSignature(control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): string {
  const kind = kindFor(control)!;
  // IDs are frequently generated afresh on every render. Prefer the visible
  // label, then the submitted name, and finally the control kind/position.
  // The sequence itself remains part of the surrounding form signature.
  const stableName = labelFor(control).replace(/\s+/g, ' ').trim().toLowerCase() || control.name.trim().toLowerCase();
  return `${kind}:${stableName}:${control instanceof HTMLSelectElement ? optionSignature(control) : ''}`;
}
function formIdentity(form: HTMLFormElement, controls: Array<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>): FormIdentity {
  const current = new URL(location.href); const action = new URL(form.getAttribute('action') || location.href, location.href);
  // Non-editable controls are intentionally never saved, so they must not make an
  // otherwise identical form stop matching when a site rotates a hidden token or
  // changes its submit button markup.
  const signatures = controls.filter(eligible).map(stableFieldSignature).join('||');
  return { origin: current.origin, pathname: current.pathname, formId: form.id, formName: form.name, actionOrigin: action.origin, actionPath: action.pathname, method: (form.method || 'get').toUpperCase(), fingerprint: hash(signatures), formIndex: Array.from(document.forms).indexOf(form) };
}
function hash(value: string): string { let h = 2166136261; for (let i = 0; i < value.length; i += 1) { h ^= value.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(16); }
function descriptor(control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, kind: ControlKind, index: number, form: HTMLFormElement): FieldDescriptor {
  const label = labelFor(control);
  const matchKeys: FieldMatchKey[] = [
    ...(control.id ? [{ strategy: 'id' as const, value: control.id }] : []),
    ...(control.name ? [{ strategy: 'name' as const, value: control.name }] : []),
    ...(label ? [{ strategy: 'label' as const, value: label }] : []),
    { strategy: 'position', value: index },
  ];
  return { key: `field-${index}`, kind, name: control.name, id: control.id, label, index, matchKeys, optionSignature: control instanceof HTMLSelectElement ? optionSignature(control) : undefined, autocomplete: control.getAttribute('autocomplete') ?? undefined, formId: form.id || undefined, formName: form.name || undefined, constraints: control instanceof HTMLInputElement ? { min: control.min || undefined, max: control.max || undefined, step: control.step || undefined, pattern: control.pattern || undefined } : undefined };
}
function readValue(control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, kind: ControlKind): FieldValue {
  if (kind === 'checkbox') return { tag: 'boolean', value: (control as HTMLInputElement).checked };
  if (kind === 'radio') return { tag: 'radio', value: (control as HTMLInputElement).checked ? control.value : null };
  if (kind === 'select-one' || kind === 'select-multiple') return { tag: 'options', values: Array.from((control as HTMLSelectElement).selectedOptions).map((option) => option.value) };
  if (kind === 'file') return { tag: 'file', files: Array.from((control as HTMLInputElement).files ?? []).map((file) => ({ name: file.name, size: file.size, lastModified: file.lastModified })) };
  return { tag: 'text', value: control.value };
}
function readFormFields<T>(form: HTMLFormElement, readField: (control: ReturnType<typeof controlsFor>[number], field: MatchField) => T): { form: FormIdentity; fields: T[] } {
  const all = controlsFor(form);
  const identity = formIdentity(form, all);
  const fields = all.flatMap((control, index) => eligible(control)
    ? [readField(control, { descriptor: descriptor(control, kindFor(control)!, index, form), included: true })]
    : []);
  return { form: identity, fields };
}
function formStructure(form: HTMLFormElement): FormStructure {
  return readFormFields(form, (_control, field) => field);
}
function snapshot(form: HTMLFormElement): FormSnapshot {
  const captured = readFormFields(form, (control, field) => ({
    ...field,
    value: readValue(control, field.descriptor.kind),
    ...(field.descriptor.kind === 'file' ? { unavailableReason: 'A reusable local path was not exposed by Chrome during capture.' } : {}),
  }));
  return { ...captured, capturedAt: Date.now(), revision, completeness: 'complete' };
}
function fillingState(captured: FormSnapshot): string {
  // Compare current values, including file metadata, rather than revision/event
  // counts: replay itself emits input/change events. Generated IDs and capture
  // timestamps do not turn an unchanged replay into a new filling.
  return JSON.stringify([captured.form.fingerprint, captured.fields.map(({ descriptor, value }) => [descriptor.key, descriptor.kind, value])]);
}
function isUnchangedFill(controller: FormController, captured = snapshot(controller.form)): boolean {
  return controller.filledState !== undefined && controller.filledState === fillingState(captured);
}
function handleEdit(event: Event): void {
  revision += 1;
  const control = event.target;
  if (!(control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement || control instanceof HTMLSelectElement) || !control.form || !eligible(control)) return;
  const controller = controllers.get(control.form);
  if (!controller) return;
  if (controller.filling) {
    // Text/select replay events are synthetic. CDP file selection can emit
    // trusted events, so file values are compared after replay instead.
    if (event.isTrusted && kindFor(control) !== 'file') controller.editedDuringFill = true;
    return;
  }
  if (controller.filledState !== undefined && !isUnchangedFill(controller)) {
    controller.filledState = undefined;
    renderMenu(controller);
  }
}
function controlPositionKey(form: HTMLFormElement): string {
  const { origin, pathname } = new URL(location.href);
  const forms = Array.from(document.forms);
  const uniqueId = form.id && forms.filter((candidate) => candidate.id === form.id).length === 1;
  const uniqueName = form.name && forms.filter((candidate) => candidate.name === form.name).length === 1;
  const locator = uniqueId ? ['id', form.id] : uniqueName ? ['name', form.name] : ['index', forms.indexOf(form)];
  return `controlPosition:${JSON.stringify([origin, pathname, ...locator])}`;
}
function clampPosition(host: HTMLDivElement, { left, top }: ControlPosition): ControlPosition {
  return {
    left: Math.round(Math.max(0, Math.min(innerWidth - host.offsetWidth, left))),
    top: Math.round(Math.max(0, Math.min(innerHeight - host.offsetHeight, top))),
  };
}
function positionStatus({ host, status }: FormController): void {
  if (status.hidden) return;
  const { left, right, top, bottom } = host.getBoundingClientRect();
  const gap = 8;
  const width = Math.min(260, Math.max(0, innerWidth - 2 * gap));
  const leftSpace = left - 2 * gap;
  const rightSpace = innerWidth - right - 2 * gap;
  const fitsBeside = Math.max(leftSpace, rightSpace) >= width;
  const x = fitsBeside
    ? (leftSpace >= width ? left - gap - width : right + gap)
    : Math.max(gap, Math.min(right - width, innerWidth - width - gap));

  const verticalOffset = fitsBeside ? 0 : bottom - top + gap;
  const below = innerHeight - top - verticalOffset - gap;
  const above = bottom - verticalOffset - gap;
  const placeBelow = below >= above;
  status.style.width = `${width}px`;
  status.style.left = `${x - left}px`;
  status.style.top = placeBelow ? `${verticalOffset}px` : 'auto';
  status.style.bottom = placeBelow ? 'auto' : `${verticalOffset}px`;
  status.style.maxHeight = `${Math.max(0, placeBelow ? below : above)}px`;
}
function position(controller: FormController): void {
  controller.host.style.display = 'block';
  if (controller.savedPosition) {
    const { left, top } = clampPosition(controller.host, controller.savedPosition);
    controller.host.style.left = `${left}px`;
    controller.host.style.top = `${top}px`;
    controller.host.style.right = 'auto';
  } else {
    const index = Array.from(controllers.values()).indexOf(controller);
    controller.host.style.left = 'auto';
    controller.host.style.right = '16px';
    controller.host.style.top = `${16 + Math.max(0, index) * 40}px`;
  }
  positionStatus(controller);
}
function enableDragging(controller: FormController): void {
  const key = controlPositionKey(controller.form);
  let pointerId: number | undefined; let startX = 0; let startY = 0; let originX = 0; let originY = 0; let moved = false;
  void chrome.storage.local.get(key).then((items) => {
    const saved = items[key] as ControlPosition | undefined;
    if (controller.savedPosition || !saved || !Number.isFinite(saved.left) || !Number.isFinite(saved.top)) return;
    controller.savedPosition = saved;
    position(controller);
  }).catch(() => undefined);
  controller.button.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || pointerId !== undefined) return;
    pointerId = event.pointerId; startX = event.clientX; startY = event.clientY;
    const rect = controller.host.getBoundingClientRect(); originX = rect.left; originY = rect.top; moved = false;
    controller.button.setPointerCapture(pointerId);
  });
  controller.button.addEventListener('pointermove', (event) => {
    if (pointerId !== event.pointerId) return;
    const dx = event.clientX - startX; const dy = event.clientY - startY;
    if (!moved && Math.hypot(dx, dy) < 4) return;
    moved = true;
    controller.savedPosition = clampPosition(controller.host, { left: originX + dx, top: originY + dy });
    position(controller);
  });
  const finish = (event: PointerEvent): void => {
    if (pointerId !== event.pointerId) return;
    pointerId = undefined;
    if (!moved) return;
    controller.button.dataset.dragged = 'true';
    window.setTimeout(() => delete controller.button.dataset.dragged, 0);
    void chrome.storage.local.set({ [key]: controller.savedPosition }).catch(() => undefined);
  };
  controller.button.addEventListener('pointerup', finish);
  controller.button.addEventListener('pointercancel', finish);
}
function close(controller: FormController): void { controller.menu.hidden = true; controller.button.setAttribute('aria-expanded', 'false'); }
function debugLog(event: string, details: Record<string, unknown> = {}): void { if (!debugEnabled) return; const safe = Object.fromEntries(Object.entries(details).map(([key, value]) => [key, typeof value === 'string' && /(?:[A-Za-z]:\\|\\\\)/.test(value) ? 'The browser reported an error containing a local path.' : value])); console.info('[Form Filler]', event, safe); }
function dismissStatus(controller: FormController): void {
  window.clearTimeout(controller.statusTimer);
  controller.statusTimer = undefined;
  controller.status.hidden = true;
}
function setStatus(controller: FormController, text: string): void {
  dismissStatus(controller);
  if (!text) return;
  controller.status.replaceChildren(document.createTextNode(text));
  controller.status.hidden = false;
  positionStatus(controller);
  controller.statusTimer = window.setTimeout(() => dismissStatus(controller), 3000);
}
function showFillResult(controller: FormController, fillResult: FillResult): void {
  const failed = fillResult.fields.filter((field) => !['filled', 'unchanged'].includes(field.status));
  const summary = failed.length ? `Completed with ${failed.length} manual/failed field${failed.length === 1 ? '' : 's'}.` : 'Filling verified.';
  setStatus(controller, summary);
  if (failed.length) {
    const details = document.createElement('details'); const heading = document.createElement('summary'); heading.textContent = 'Field details'; details.append(heading);
    const list = document.createElement('ul');
    for (const field of failed) { const item = document.createElement('li'); item.textContent = `${field.fieldName}: ${field.status}${field.message ? ` — ${field.message}` : ''}`; list.append(item); }
    details.append(list); controller.status.append(details);
  }
}
function formatDate(timestamp?: number): string { return timestamp ? new Date(timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : 'never used'; }
function currentSummary(field: CapturedField): string { const value = field.value; if (value.tag === 'file') return value.files.map((file) => file.name).join(', ') || '(empty file selection)'; if (value.tag === 'options') return value.values.join(', ') || '(empty selection)'; if (value.tag === 'boolean') return String(value.value); if (value.tag === 'radio') return value.value ?? '(none selected)'; return value.value || '(empty)'; }
function isCaptureIgnored(url = location.href): boolean {
  return ignoredUrlMatchers?.some((matcher) => matcher.test(url)) ?? false;
}
function updateIgnoredUrls(sources: string[]): void {
  ignoredUrlMatchers = sources.map((source) => new RegExp(source));
  if (isCaptureIgnored()) closeActiveSubmissionPrompt?.();
  for (const controller of controllers.values()) if (!controller.menu.hidden) renderMenu(controller);
}
async function ignoreCurrentUrl(): Promise<Response> {
  const response = await request<Response>({ type: 'IGNORE_CURRENT_URL', requestId: newRequestId() });
  if (response.ok && response.ignoredUrlSources) updateIgnoredUrls(response.ignoredUrlSources);
  return response;
}
function appendIgnoreAction(controller: FormController, ignored: boolean): void {
  if (ignored) {
    const notice = document.createElement('div'); notice.className = 'notice'; notice.textContent = 'Saving is disabled for this URL.';
    controller.menu.append(notice);
    return;
  }
  const ignore = document.createElement('button'); ignore.className = 'menu-item action'; ignore.type = 'button'; ignore.textContent = 'Ignore this URL';
  ignore.addEventListener('click', async () => {
    ignore.disabled = true;
    const response = await ignoreCurrentUrl();
    if (response.ok) close(controller);
    else ignore.disabled = false;
    setStatus(controller, response.ok ? 'URL ignored. Edit ignored URLs in the extension popup.' : response.error);
  });
  controller.menu.append(ignore);
}
function renderMenu(controller: FormController): void {
  controller.menu.replaceChildren();
  const ignored = isCaptureIgnored();
  if (!vaultUnlocked) {
    const locked = document.createElement('div'); locked.className = 'notice'; locked.textContent = 'Unlock to save or fill.';
    const unlock = document.createElement('button'); unlock.className = 'menu-item action'; unlock.type = 'button'; unlock.textContent = 'Unlock vault';
    unlock.addEventListener('click', () => {
      unlock.disabled = true;
      void request<any>({ type: 'OPEN_LIBRARY', requestId: newRequestId() }).then((response) => {
        setStatus(controller, response.ok ? 'Complete vault unlock in the extension tab.' : response.error);
      }).finally(() => { unlock.disabled = false; });
    });
    controller.menu.append(locked, unlock);
    appendIgnoreAction(controller, ignored);
    return;
  }
  if (controller.matches.length) { const heading = document.createElement('div'); heading.className = 'menu-heading'; heading.textContent = 'Saved fillings'; controller.menu.append(heading); }
  for (const match of controller.matches) {
    const item = document.createElement('button');
    item.className = 'menu-item';
    item.type = 'button';
    item.innerHTML = `<span>${escapeHtml(match.name)}</span><small>${formatDate(match.lastUsedAt)} · ${match.fieldCount} fields</small>`;
    item.addEventListener('click', async () => {
      const settings = await request<Response>({ type: 'GET_FILL_ON_SELECTION', requestId: newRequestId() }).catch(() => undefined);
      if (controller.menu.hidden || !vaultUnlocked || !item.isConnected) return;
      if (settings?.ok && settings.fillOnSelection) void fill(controller, match.id);
      else previewFill(controller, match);
    });
    controller.menu.append(item);
  }
  if (!ignored && !controller.filling && !isUnchangedFill(controller)) { const save = document.createElement('button'); save.className = 'menu-item action'; save.type = 'button'; save.textContent = 'Save current filling'; save.addEventListener('click', () => void saveCurrent(controller)); controller.menu.append(save); }
  appendIgnoreAction(controller, ignored);
  const manage = document.createElement('button'); manage.className = 'menu-item action'; manage.type = 'button'; manage.textContent = 'Manage fillings for this form'; manage.addEventListener('click', () => void openLibrary()); controller.menu.append(manage);
}
function previewFill(controller: FormController, match: MatchSummary): void {
  const heading = document.createElement('div');
  heading.className = 'menu-heading';
  heading.textContent = `Preview: ${match.name}`;

  const fillButton = document.createElement('button');
  fillButton.className = 'menu-item action';
  fillButton.type = 'button';
  fillButton.textContent = 'Fill these values';
  fillButton.addEventListener('click', () => void fill(controller, match.id));

  const edit = document.createElement('button');
  edit.className = 'menu-item action';
  edit.type = 'button';
  edit.textContent = 'Edit saved filling';
  edit.addEventListener('click', async () => {
    edit.disabled = true;
    const response = await request<Response>({ type: 'OPEN_LIBRARY', requestId: newRequestId(), fillingId: match.id });
    edit.disabled = false;
    if (response.ok) close(controller);
    else setStatus(controller, response.error);
  });

  const cancel = document.createElement('button');
  cancel.className = 'menu-item action';
  cancel.type = 'button';
  cancel.textContent = 'Cancel';
  cancel.addEventListener('click', () => renderMenu(controller));
  controller.menu.replaceChildren(heading, fillButton, edit, cancel);

  const current = new Map(snapshot(controller.form).fields.map((field) => [field.descriptor.key, currentSummary(field)]));
  for (const field of match.preview) {
    const row = document.createElement('div');
    row.className = 'notice';
    const changed = current.get(field.key);
    row.textContent = `${field.label}: ${field.value}${changed && changed !== field.value ? ` (replaces ${changed})` : ''}`;
    controller.menu.append(row);
  }
  controller.menu.scrollTop = 0;
}
function createSubmissionPrompt(draftId: string, form: FormIdentity, seconds: number): void {
  if (!vaultUnlocked || isCaptureIgnored() || closeActiveSubmissionPrompt || shownSubmissionDrafts.has(draftId)) return;
  shownSubmissionDrafts.add(draftId);
  const host = document.createElement('div'); host.className = 'form-filler-submission-prompt'; host.style.position = 'fixed'; host.style.top = '16px'; host.style.right = '16px'; host.style.zIndex = '2147483647'; host.style.pointerEvents = 'auto';
  const shadow = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style'); style.textContent = `:host{all:initial;font-family:system-ui,sans-serif;color:#172033}.card{width:320px;padding:8px;border:1px solid #fbbf24;border-radius:10px;background:#fff;box-shadow:0 8px 30px #0003}.heading{padding:8px 9px;font-size:14px;font-weight:700}.notice{padding:4px 9px 10px;color:#475569;font-size:13px;line-height:1.4}.actions{display:grid;gap:4px}.action{display:block;width:100%;border:0;border-top:1px solid #eef2f7;border-radius:6px;padding:9px;background:#fff;color:#3730a3;text-align:left;cursor:pointer}.action:hover{background:#eef2ff}.action:focus-visible{outline:3px solid #60a5fa;outline-offset:2px}.secondary{color:#475569;font-size:12px}`;
  const card = document.createElement('div'); card.className = 'card'; const heading = document.createElement('div'); heading.className = 'heading'; heading.textContent = 'Save this filling?'; const notice = document.createElement('div'); notice.className = 'notice'; notice.textContent = 'A submission attempt was detected. Choose what to do with the captured values.'; const actions = document.createElement('div'); actions.className = 'actions';
  const finish = (): void => { window.clearTimeout(timer); host.remove(); closeActiveSubmissionPrompt = undefined; };
  const review = document.createElement('button'); review.className = 'action'; review.type = 'button'; review.textContent = 'Review and save'; review.addEventListener('click', () => { finish(); void request<any>({ type: 'OPEN_LIBRARY', requestId: newRequestId(), draftId }); });
  const dismiss = document.createElement('button'); dismiss.className = 'action secondary'; dismiss.type = 'button'; dismiss.textContent = 'Dismiss'; dismiss.addEventListener('click', () => { finish(); void request<any>({ type: 'DISMISS_DRAFT', requestId: newRequestId(), id: draftId }); });
  const never = document.createElement('button'); never.className = 'action secondary'; never.type = 'button'; never.textContent = 'Never offer for this form'; never.addEventListener('click', () => { finish(); void request<any>({ type: 'IGNORE_FORM', requestId: newRequestId(), form }).then(() => request<any>({ type: 'DISMISS_DRAFT', requestId: newRequestId(), id: draftId })); });
  const ignore = document.createElement('button'); ignore.className = 'action secondary'; ignore.type = 'button'; ignore.textContent = 'Ignore this URL';
  ignore.addEventListener('click', async () => {
    ignore.disabled = true;
    const response = await ignoreCurrentUrl();
    if (response.ok) void request<Response>({ type: 'DISMISS_DRAFT', requestId: newRequestId(), id: draftId });
    else { notice.textContent = response.error; ignore.disabled = false; }
  });
  const timer = window.setTimeout(finish, seconds * 1000);
  closeActiveSubmissionPrompt = finish;
  actions.append(review, ignore, dismiss, never); card.append(heading, notice, actions); shadow.append(style, card); document.documentElement.append(host);
}
async function showPendingSubmissionPrompt(retries = 10): Promise<void> {
  if (!siteEnabled || !vaultUnlocked || isCaptureIgnored() || closeActiveSubmissionPrompt) return;
  const response = await request<Response>({ type: 'GET_PENDING_SUBMISSION', requestId: newRequestId(), origin: location.origin });
  if (!response.ok || response.submissionPromptSeconds === undefined) return;
  if (response.draftId && response.pendingForm) createSubmissionPrompt(response.draftId, response.pendingForm, response.submissionPromptSeconds);
  else if (retries > 0) window.setTimeout(() => { void showPendingSubmissionPrompt(retries - 1); }, 200);
}
function escapeHtml(text: string): string { return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;'); }
async function refreshMatches(controller: FormController): Promise<void> { if (!vaultUnlocked) { controller.matches = []; renderMenu(controller); return; } const current = formStructure(controller.form); debugLog('matches.requested', { form: { index: current.form.formIndex, id: current.form.formId || '(none)', name: current.form.formName || '(none)', pathname: current.form.pathname, fingerprint: current.form.fingerprint }, controls: controlsFor(controller.form).map(controlTrace), serializedFields: current.fields.map(fieldTrace) }); const response = await request<any>({ type: 'LIST_MATCHES', requestId: newRequestId(), form: current.form, fields: current.fields }); if (!vaultUnlocked) return; if (response.ok) { controller.matches = response.matches ?? []; debugLog('matches.listed', { formIndex: current.form.formIndex, fingerprint: current.form.fingerprint, count: controller.matches.length, matches: controller.matches.map((match) => ({ id: match.id, name: match.name, fieldCount: match.fieldCount })) }); renderMenu(controller); } else debugLog('matches.error', { formIndex: current.form.formIndex, message: response.error }); }
async function fill(controller: FormController, id: string): Promise<void> {
  if (controller.filling) return;
  close(controller); setStatus(controller, 'Filling…');
  const current = formStructure(controller.form); const form = current.form;
  const selected = controller.matches.find((match) => match.id === id);
  const fieldsByKey = new Map(current.fields.map((field) => [field.descriptor.key, field]));
  const savedFieldsByKey = new Map(selected?.preview.map((field) => [field.key, field]) ?? []);
  const savedFieldTrace = (field: MatchSummary['preview'][number]) => ({ resultKey: field.key, kind: field.kind, matchKeys: field.matchKeys, id: field.id || '(none)', name: field.name || '(none)', label: field.label || '(none)', position: field.index });
  debugLog('fill.requested', { entry: { id, name: selected?.name ?? '(unknown)', savedFieldCount: selected?.fieldCount }, targetForm: formTrace(form), intendedSavedFields: selected?.preview.map(savedFieldTrace) ?? [], currentFields: current.fields.map(fieldTrace) });
  controller.filling = true; controller.editedDuringFill = false; controller.filledState = undefined;
  let finishFill!: () => void;
  controller.fillFinished = new Promise((resolve) => { finishFill = resolve; });
  renderMenu(controller);
  try {
    const response = await request<any>({ type: 'START_FILL', requestId: newRequestId(), id, form, fields: current.fields });
    if (!response.ok) {
      debugLog('fill.error', { entryId: id, targetForm: formTrace(form), message: response.error });
      setStatus(controller, response.error); return;
    }
    const fillResult: FillResult = response.fill;
    if (!isCaptureIgnored() && !controller.editedDuringFill && fillResult.fields.some((field) => ['filled', 'unchanged'].includes(field.status))) {
      controller.filledState = fillingState(snapshot(controller.form));
    }
    debugLog('fill.completed', {
      entry: { id, name: selected?.name ?? '(unknown)' }, targetForm: formTrace(form), status: fillResult.status, fieldCount: fillResult.fields.length,
      fields: fillResult.fields.map((field, resultIndex) => {
        const expected = savedFieldsByKey.get(field.key); const currentExactKey = fieldsByKey.get(field.key);
        return { resultIndex, resultKey: field.key, status: field.status, message: field.message, expectedSavedField: expected ? savedFieldTrace(expected) : '(not found in selected preview)', currentExactKeyField: currentExactKey ? fieldTrace(currentExactKey) : '(none; see worker field.match for independent lookup attempts)' };
      }),
      failedCount: fillResult.fields.filter((field) => !['filled', 'unchanged'].includes(field.status)).length,
    });
    showFillResult(controller, fillResult);
  } finally {
    controller.filling = false;
    controller.fillFinished = undefined;
    finishFill();
    renderMenu(controller);
  }
  await refreshMatches(controller);
}
async function saveCurrent(controller: FormController): Promise<void> { close(controller); if (isCaptureIgnored()) return; const captured = snapshot(controller.form); if (controller.filling || isUnchangedFill(controller, captured)) return; debugLog('capture.requested', { formIndex: captured.form.formIndex, fieldCount: captured.fields.length, serializedFields: captured.fields.map(fieldTrace) }); const response = await request<any>({ type: 'CAPTURE_FORM', requestId: newRequestId(), form: captured, saveDraft: true }); if (!response.ok) { debugLog('capture.error', { formIndex: captured.form.formIndex, message: response.error }); setStatus(controller, response.error); return; } debugLog('capture.completed', { formIndex: captured.form.formIndex, draftCreated: !!response.draftId }); await request<any>({ type: 'OPEN_LIBRARY', requestId: newRequestId(), draftId: response.draftId }); }
async function openLibrary(): Promise<void> { await request<any>({ type: 'OPEN_LIBRARY', requestId: newRequestId() }); }
function buildController(form: HTMLFormElement): FormController {
  const host = document.createElement('div'); host.className = 'form-filler-host'; host.style.position = 'fixed'; host.style.zIndex = '2147483646'; host.style.pointerEvents = 'auto'; const shadow = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style'); style.textContent = `:host{all:initial;font-family:system-ui,sans-serif;color:#172033}.wrap{position:relative}.trigger{width:32px;height:30px;border:1px solid #c7d2fe;border-radius:7px;background:#fff;color:#3730a3;box-shadow:0 2px 8px #0002;cursor:grab;font-size:16px;opacity:.4;transition:opacity .15s ease;touch-action:none}.trigger:active{cursor:grabbing}.trigger:hover,.trigger:focus-visible,.trigger[aria-expanded=true]{opacity:1}.trigger:focus-visible,.menu-item:focus-visible{outline:3px solid #60a5fa;outline-offset:2px}.menu{position:absolute;right:0;top:36px;width:260px;max-height:340px;overflow:auto;padding:6px;border:1px solid #dbe1ea;border-radius:10px;background:#fff;box-shadow:0 8px 30px #0003;z-index:2147483647}.menu-item{display:flex;width:100%;align-items:flex-start;gap:8px;flex-direction:column;border:0;border-radius:7px;padding:9px;background:#fff;text-align:left;cursor:pointer}.menu-item:hover{background:#eef2ff}.menu-item small{color:#64748b}.action{border-top:1px solid #eef2f7;border-radius:0;color:#3730a3}.menu-heading{padding:6px 9px;font-size:12px;font-weight:700;color:#475569}.notice{padding:10px;color:#475569;font-size:13px}
.status {
  position: absolute;
  box-sizing: border-box;
  overflow: auto;
  overflow-wrap: anywhere;
  padding: 10px 12px;
  border: 1px solid #c7d2fe;
  border-radius: 10px;
  background: #eef2ff;
  color: #3730a3;
  box-shadow: 0 4px 14px #312e8126;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.4;
}
.status details {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid #c7d2fe;
  font-size: 12px;
  font-weight: 400;
}
.status summary { cursor: pointer; }
.status ul { margin: 6px 0 0; padding-inline-start: 18px; }
`;
  const wrap = document.createElement('div'); wrap.className = 'wrap'; const button = document.createElement('button'); button.className = 'trigger'; button.type = 'button'; button.title = 'Form Filler'; button.setAttribute('aria-label', 'Form Filler menu'); button.setAttribute('aria-expanded', 'false'); button.textContent = '✦'; const menu = document.createElement('div'); menu.className = 'menu'; menu.hidden = true; menu.setAttribute('role', 'menu'); const status = document.createElement('div'); status.className = 'status'; status.hidden = true; wrap.append(button, menu, status); shadow.append(style, wrap); document.documentElement.append(host);
  const controller: FormController = { form, host, button, menu, status, matches: [] };
  button.addEventListener('click', () => {
    if (button.dataset.dragged) { delete button.dataset.dragged; return; }
    dismissStatus(controller);
    if (menu.hidden) {
      menu.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      void refreshMatches(controller);
    } else close(controller);
  });
  enableDragging(controller); shadow.addEventListener('keydown', (event) => { if ((event as KeyboardEvent).key === 'Escape') { close(controller); button.focus(); } });
  position(controller); renderMenu(controller); return controller;
}
function discover(): void { for (const form of Array.from(document.forms)) if (!controllers.has(form)) controllers.set(form, buildController(form)); for (const [form, controller] of controllers) if (!document.contains(form)) { controller.host.remove(); controllers.delete(form); } for (const controller of controllers.values()) position(controller); }
function prepareSubmission(form: HTMLFormElement) {
  if (!siteEnabled || isCaptureIgnored()) return;
  const controller = controllers.get(form);
  if (!vaultUnlocked) { debugLog('submission.ignored', { reason: 'vault-locked' }); if (controller) setStatus(controller, 'Unlock the vault before submitting to enable save offers.'); return; }
  let captured = snapshot(form);
  if (controller && isUnchangedFill(controller, captured)) { debugLog('submission.ignored', { reason: 'unchanged-filler-values', formIndex: captured.form.formIndex }); return; }
  const fillFinished = controller?.fillFinished;
  const observe = async () => {
    // A submit can arrive before START_FILL replies (or during a configured
    // replay wait). Decide from the completed fill and the values that will
    // actually be submitted, rather than creating a draft for replay events.
    if (fillFinished) { await fillFinished; if (isCaptureIgnored()) return; captured = snapshot(form); }
    if (controller && isUnchangedFill(controller, captured)) { debugLog('submission.ignored', { reason: 'unchanged-filler-values', formIndex: captured.form.formIndex }); return; }
    debugLog('submission.detected', { formIndex: captured.form.formIndex, fieldCount: captured.fields.length });
    return request<Response>({ type: 'SUBMISSION_OBSERVED', requestId: newRequestId(), form: captured }).then((response) => {
      if (response.ok && response.draftId && response.submissionPromptSeconds !== undefined) {
        createSubmissionPrompt(response.draftId, captured.form, response.submissionPromptSeconds);
      }
      return response;
    });
  };
  const hasFiles = captured.fields.some((field) => field.value.tag === 'file' && field.value.files.length > 0);
  return { observe, shouldDelay: hasFiles || !!fillFinished };
}
function handleSubmit(event: Event, initialized: Promise<void>): void {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  const onResume = (outcome: string) => debugLog('submission.resumed', { outcome });
  if (siteEnabled === undefined) {
    // Keep the form in place until the ignore rules and vault state are known.
    const submittedUrl = location.href;
    delaySubmission(event, form, async () => {
      await initialized;
      if (form.isConnected && !isCaptureIgnored(submittedUrl)) await prepareSubmission(form)?.observe();
    }, onResume);
    return;
  }
  const submission = prepareSubmission(form);
  if (!submission || delaySubmission(event, form, submission.observe, onResume, submission.shouldDelay)) return;
  void submission.observe();
}
async function boot(): Promise<void> {
  let receivedVaultState = false;
  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === 'SUBMISSION_DRAFT_READY') { void showPendingSubmissionPrompt(0); return; }
    if (message?.type === 'IGNORED_URLS_STATE') {
      const wasIgnored = isCaptureIgnored();
      updateIgnoredUrls(message.sources);
      if (wasIgnored && !isCaptureIgnored()) void showPendingSubmissionPrompt(0);
      return;
    }
    if (message?.type === 'DEBUG_STATE') { debugEnabled = !!message.enabled; debugLog('debug.enabled', { enabled: debugEnabled }); return; }
    if (message?.type === 'VAULT_STATE') { receivedVaultState = true; vaultUnlocked = !!message.unlocked; debugLog('vault.state', { unlocked: vaultUnlocked }); for (const controller of controllers.values()) { controller.matches = []; renderMenu(controller); setStatus(controller, vaultUnlocked ? 'Vault unlocked.' : 'Vault locked.'); if (vaultUnlocked) void refreshMatches(controller); } }
  });
  const initialized = request<Response>({ type: 'GET_SITE_STATUS', requestId: newRequestId() }).then((initial) => {
    siteEnabled = !!(initial.ok && initial.status?.enabled);
    if (!initial.ok || !initial.status?.enabled) return;
    if (!ignoredUrlMatchers) updateIgnoredUrls(initial.ignoredUrlSources ?? []);
    if (!receivedVaultState) vaultUnlocked = !!initial.status.unlocked;
    debugEnabled = !!initial.status.debug;
  });
  document.addEventListener('submit', (event) => handleSubmit(event, initialized), true);
  await initialized;
  if (!siteEnabled) return;
  debugLog('boot', { origin: location.origin, formCount: document.forms.length, vaultUnlocked });
  discover();
  void showPendingSubmissionPrompt();
  const observer = new MutationObserver(() => { window.clearTimeout((observer as any)._timer); (observer as any)._timer = window.setTimeout(discover, 150); }); observer.observe(document.documentElement, { childList: true, subtree: true });
  addEventListener('scroll', () => { for (const controller of controllers.values()) position(controller); }, { passive: true }); addEventListener('resize', () => { for (const controller of controllers.values()) position(controller); });
  document.addEventListener('input', handleEdit, true); document.addEventListener('change', handleEdit, true);
}
void boot();
})();
