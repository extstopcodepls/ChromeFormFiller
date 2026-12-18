import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class Element {
  children: Element[] = [];
  parent?: Element;
  style = {};
  dataset = {};
  textContent = '';
  innerHTML = '';
  hidden = false;
  isConnected = true;
  className = '';
  scrollTop = 0;
  id = '';
  name = '';
  tagName = 'INPUT';
  listeners = new Map<string, (event?: unknown) => void>();
  append(...children: Element[]) { for (const child of children) { child.parent = this; this.children.push(child); } }
  replaceChildren(...children: Element[]) { this.children = []; this.append(...children); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); }
  setAttribute() {}
  getAttribute() { return null; }
  getBoundingClientRect() { return { left: 452, right: 484, top: 16, bottom: 46 }; }
  addEventListener(event: string, listener: (event?: unknown) => void) { this.listeners.set(event, listener); }
  attachShadow() { const shadow = new Element(); this.append(shadow); return shadow; }
  all(): Element[] { return [this, ...this.children.flatMap((child) => child.all())]; }
}
class Form extends Element { method = 'post'; requestSubmit() {} }
class Input extends Element {
  form: Form;
  value = '';
  checked = false;
  disabled = false;
  readOnly = false;
  type = 'text';
  files: Array<{ name: string; size: number; lastModified: number }> = [];
  labels = [];
  constructor(form: Form, name: string) { super(); this.form = form; this.name = name; }
}
class Textarea extends Input {}
class Select extends Input {
  multiple = false;
  options = [{ value: 'one', textContent: 'One' }, { value: 'two', textContent: 'Two' }];
  selectedOptions = [this.options[0]];
}

describe('content script filling provenance', () => {
  let root: Element;
  let form: Form;
  let otherForm: Form;
  let text: Input;
  let checkbox: Input;
  let file: Input;
  let select: Select;
  let notes: Textarea;
  let radio: Input;
  let controls: Input[];
  let listeners: Map<string, (event: unknown) => void>;
  let sendMessage: ReturnType<typeof vi.fn>;
  let replay: () => void;
  let fillResponse: Record<string, unknown>;
  let draftNumber: number;
  let submissionPromptSeconds: number | undefined;
  let receiveMessage: (message: unknown) => void;
  let fillOnSelection: boolean | undefined;

  const find = (label: string) => root.all().find((node) => node.textContent === label);
  const click = (label: string) => { const button = find(label); expect(button, label).toBeDefined(); button!.listeners.get('click')!(); };
  const messages = (type: string) => sendMessage.mock.calls.filter(([message]) => message.type === type);
  const edit = (control: Input, isTrusted = true) => listeners.get('input')!({ target: control, isTrusted });
  const submitEvent = (target = form) => Object.defineProperty(new Event('submit', { cancelable: true }), 'target', { value: target });
  const submit = (target = form) => listeners.get('submit')!(submitEvent(target));
  const fill = async () => {
    root.all().find((node) => node.className === 'trigger')!.listeners.get('click')!();
    await vi.waitFor(() => expect(root.all().some((node) => node.innerHTML.includes('Saved test'))).toBe(true));
    await root.all().find((node) => node.innerHTML.includes('Saved test'))!.listeners.get('click')!();
    click('Fill these values');
    await vi.waitFor(() => expect(find('Filling verified.') ?? find('Completed with 1 manual/failed field.')).toBeDefined());
    await Promise.resolve();
  };

  beforeEach(async () => {
    vi.resetModules();
    root = new Element(); form = new Form(); otherForm = new Form();
    text = new Input(form, 'company'); checkbox = new Input(form, 'agree'); checkbox.type = 'checkbox';
    file = new Input(form, 'attachment'); file.type = 'file'; select = new Select(form, 'category');
    notes = new Textarea(form, 'notes'); radio = new Input(form, 'choice'); radio.type = 'radio'; radio.value = 'yes';
    controls = [text, checkbox, file, select, notes, radio, new Input(otherForm, 'other')];
    listeners = new Map(); draftNumber = 0; submissionPromptSeconds = 3; fillOnSelection = undefined;
    fillResponse = { ok: true, fill: { status: 'completed', fields: [{ key: 'field-0', fieldName: 'Company', status: 'filled' }] } };
    replay = () => {
      text.value = 'Saved company'; checkbox.checked = true;
      file.files = [{ name: 'saved.pdf', size: 100, lastModified: 123 }];
      for (const control of controls.filter((control) => control.form === form)) edit(control, control === file);
    };
    sendMessage = vi.fn((message, callback) => {
      if (message.type === 'GET_SITE_STATUS') callback({ ok: true, status: { enabled: true, unlocked: true } });
      else if (message.type === 'GET_FILL_ON_SELECTION') callback({ ok: true, fillOnSelection });
      else if (message.type === 'LIST_MATCHES') callback({ ok: true, matches: [{ id: 'saved', name: 'Saved test', fieldCount: 1, preview: [{ key: 'field-0', label: 'Company', value: 'Saved company' }] }] });
      else if (message.type === 'START_FILL') { replay(); callback(fillResponse); }
      else if (message.type === 'SUBMISSION_OBSERVED') callback({ ok: true, draftId: `draft-${++draftNumber}`, submissionPromptSeconds });
      else callback({ ok: true });
    });
    vi.stubGlobal('window', { setTimeout: vi.fn(), clearTimeout: vi.fn() });
    vi.stubGlobal('innerWidth', 500);
    vi.stubGlobal('innerHeight', 400);
    vi.stubGlobal('location', { origin: 'https://example.test', href: 'https://example.test/form' });
    vi.stubGlobal('HTMLFormElement', Form); vi.stubGlobal('HTMLInputElement', Input);
    vi.stubGlobal('HTMLTextAreaElement', Textarea); vi.stubGlobal('HTMLSelectElement', Select);
    vi.stubGlobal('document', {
      forms: [form, otherForm], documentElement: root, contains: () => true,
      addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
      createElement: () => new Element(), createTextNode: (value: string) => Object.assign(new Element(), { textContent: value }),
      querySelectorAll: () => controls,
    });
    vi.stubGlobal('addEventListener', (type: string, listener: (event: unknown) => void) => listeners.set(type, listener));
    vi.stubGlobal('MutationObserver', class { observe() {} });
    vi.stubGlobal('chrome', {
      runtime: { sendMessage, onMessage: { addListener: (listener: typeof receiveMessage) => { receiveMessage = listener; } } },
      storage: { local: { get: async () => ({}) } },
    });
    await import('../src/content');
    await vi.waitFor(() => expect(listeners.has('input')).toBe(true));
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([false, true])('waits for URL rules on an early submit (ignored: %s)', async (ignored) => {
    vi.resetModules();
    delete window.__formFillerLoaded;
    root.replaceChildren();
    let respond!: (status: unknown) => void;
    sendMessage.mockImplementationOnce((_message, callback) => { respond = callback; });
    const resume = vi.spyOn(Form.prototype, 'requestSubmit').mockImplementation(function (this: Form) { submit(this); });
    try {
      await import('../src/content');
      text.value = 'Early submission';
      const event = submitEvent();
      listeners.get('submit')!(event);
      expect(event.defaultPrevented).toBe(true);
      expect(messages('SUBMISSION_OBSERVED')).toHaveLength(0);

      respond({ ok: true, status: { enabled: true, unlocked: true }, ignoredUrlSources: ignored ? ['^https://example[.]test/form$'] : [] });
      await vi.waitFor(() => expect(resume).toHaveBeenCalledOnce());
      const captures = messages('SUBMISSION_OBSERVED');
      expect(captures).toHaveLength(ignored ? 0 : 1);
      if (!ignored) expect(captures[0][0].form.fields[0].value.value).toBe('Early submission');
    } finally {
      resume.mockRestore();
    }
  });

  it('checks for a late draft after the worker finishes saving it', async () => {
    sendMessage.mockImplementationOnce((_message, callback) => callback({
      ok: true, draftId: 'late-draft', pendingForm: {}, submissionPromptSeconds: 3,
    }));
    receiveMessage({ type: 'SUBMISSION_DRAFT_READY' });
    await vi.waitFor(() => expect(find('Review and save')).toBeDefined());
    click('Review and save');
    expect(messages('OPEN_LIBRARY')[0][0].draftId).toBe('late-draft');
  });

  it('checks for a pending draft when the current address is no longer ignored', async () => {
    receiveMessage({ type: 'IGNORED_URLS_STATE', sources: ['^https://example[.]test/form$'] });
    const previousChecks = messages('GET_PENDING_SUBMISSION').length;
    receiveMessage({ type: 'SUBMISSION_DRAFT_READY' });
    expect(messages('GET_PENDING_SUBMISSION')).toHaveLength(previousChecks);

    sendMessage.mockImplementationOnce((_message, callback) => callback({
      ok: true, draftId: 'pending-draft', pendingForm: {}, submissionPromptSeconds: 3,
    }));
    receiveMessage({ type: 'IGNORED_URLS_STATE', sources: [] });
    await vi.waitFor(() => expect(find('Review and save')).toBeDefined());
  });

  it('hides manual save and leaves file submissions alone on ignored URLs', async () => {
    const control = root.children[0];
    const menuItem = (label: string) => control.all().find((node) => node.textContent === label);
    control.all().find((node) => node.className === 'trigger')!.listeners.get('click')!();
    await vi.waitFor(() => expect(control.all().some((node) => node.innerHTML.includes('Saved test'))).toBe(true));
    expect(menuItem('Save current filling')).toBeDefined();
    expect(menuItem('Ignore this URL')).toBeDefined();

    receiveMessage({ type: 'IGNORED_URLS_STATE', sources: ['^https://example\\.test/form$'] });
    expect(menuItem('Save current filling')).toBeUndefined();
    expect(menuItem('Saving is disabled for this URL.')).toBeDefined();
    expect(messages('LIST_MATCHES')[0][0].fields[0]).not.toHaveProperty('value');
    file.files = [{ name: 'local.pdf', size: 100, lastModified: 1 }];
    const event = submitEvent();
    listeners.get('submit')!(event);
    expect(event.defaultPrevented).toBe(false);
    expect(messages('SUBMISSION_OBSERVED')).toHaveLength(0);

    receiveMessage({ type: 'IGNORED_URLS_STATE', sources: [] });
    expect(menuItem('Save current filling')).toBeDefined();
  });

  it('opens the floating filling preview at the top with actions above field descriptions', async () => {
    const control = root.children[0].all();
    control.find((node) => node.className === 'trigger')!.listeners.get('click')!();
    const menu = control.find((node) => node.className === 'menu')!;
    await vi.waitFor(() => expect(menu.children.some((node) => node.innerHTML.includes('Saved test'))).toBe(true));

    menu.scrollTop = 200;
    await menu.children.find((node) => node.innerHTML.includes('Saved test'))!.listeners.get('click')!();

    expect(menu.children.map((node) => node.textContent)).toEqual([
      'Preview: Saved test',
      'Fill these values',
      'Edit saved filling',
      'Cancel',
      'Company: Saved company (replaces (empty))',
    ]);
    expect(menu.scrollTop).toBe(0);
    click('Edit saved filling');
    await vi.waitFor(() => expect(menu.hidden).toBe(true));
    expect(messages('OPEN_LIBRARY')).toEqual([[expect.objectContaining({ fillingId: 'saved' }), expect.any(Function)]]);
    expect(messages('START_FILL')).toHaveLength(0);
  });

  it('fills the selected entry immediately when enabled, without submitting the form', async () => {
    const control = root.children[0].all();
    control.find((node) => node.className === 'trigger')!.listeners.get('click')!();
    const menu = control.find((node) => node.className === 'menu')!;
    await vi.waitFor(() => expect(menu.children.some((node) => node.innerHTML.includes('Saved test'))).toBe(true));
    expect(messages('START_FILL')).toHaveLength(0);

    fillOnSelection = true;
    await menu.children.find((node) => node.innerHTML.includes('Saved test'))!.listeners.get('click')!();

    expect(messages('START_FILL')).toEqual([[expect.objectContaining({ id: 'saved', form: expect.objectContaining({ formIndex: 0 }) }), expect.any(Function)]]);
    expect(menu.hidden).toBe(true);
    expect(find('Preview: Saved test')).toBeUndefined();
    expect(text.value).toBe('Saved company');
    expect(messages('SUBMISSION_OBSERVED')).toHaveLength(0);
    await vi.waitFor(() => expect(find('Filling verified.')).toBeDefined());
  });

  it('keeps fill status beside the control or above it when space is limited', async () => {
    await fill();
    const status = find('Filling verified.')!.parent!;
    expect(status.hidden).toBe(false);
    expect(status.style).toMatchObject({ width: '260px', left: '-268px', top: '0px' });

    const host = root.children[0];
    host.getBoundingClientRect = () => ({ left: 140, right: 172, top: 354, bottom: 384 });
    vi.stubGlobal('innerWidth', 320);
    listeners.get('resize')!(new Event('resize'));
    expect(status.style).toMatchObject({ width: '260px', left: '-132px', top: 'auto', bottom: '38px' });
  });

  it('dismisses fill status after three seconds or immediately when the control is clicked', async () => {
    const timers = vi.mocked(window.setTimeout);
    timers.mockReturnValueOnce(1).mockReturnValueOnce(2);
    await fill();
    const status = find('Filling verified.')!.parent!;
    expect(status.hidden).toBe(false);
    expect(window.clearTimeout).toHaveBeenCalledWith(1);
    const [expire, delay] = timers.mock.lastCall!;
    expect(delay).toBe(3000);
    if (typeof expire !== 'function') throw new Error('Expected a status timer callback');
    expire();
    expect(status.hidden).toBe(true);

    timers.mockReturnValueOnce(3).mockReturnValueOnce(4);
    await fill();
    expect(status.hidden).toBe(false);
    const control = root.children[0].all();
    control.find((node) => node.className === 'trigger')!.listeners.get('click')!();
    expect(status.hidden).toBe(true);
    expect(window.clearTimeout).toHaveBeenCalledWith(4);
    expect(control.find((node) => node.className === 'menu')!.hidden).toBe(false);
  });

  it('offers review and save for a manual submission on the current page', async () => {
    text.value = 'Manual company'; edit(text); submit();
    await vi.waitFor(() => expect(find('Review and save')).toBeDefined());
    expect(messages('SUBMISSION_OBSERVED')[0][0].form.fields[0].value.value).toBe('Manual company');
    click('Review and save');
    expect(messages('OPEN_LIBRARY')[0][0].draftId).toBe('draft-1');
  });

  it('captures a submitted form without opening the prompt when disabled', async () => {
    submissionPromptSeconds = undefined;
    submit();
    await Promise.resolve();
    expect(messages('SUBMISSION_OBSERVED')).toHaveLength(1);
    expect(find('Review and save')).toBeUndefined();
  });

  it('dismisses the submission prompt after the configured duration', async () => {
    submissionPromptSeconds = 7;
    submit();
    await vi.waitFor(() => expect(find('Review and save')).toBeDefined());
    const [dismiss, delay] = vi.mocked(window.setTimeout).mock.lastCall!;
    expect(delay).toBe(7000);
    if (typeof dismiss !== 'function') throw new Error('Expected a prompt timer callback');
    dismiss();
    expect(find('Review and save')).toBeUndefined();
  });

  it('does not capture, delay submission, or offer saving for unchanged replay values', async () => {
    await fill();
    expect(find('Save current filling')).toBeDefined(); // The other form remains manually saveable.
    const firstHost = root.children[0];
    expect(firstHost.all().some((node) => node.textContent === 'Save current filling')).toBe(false);
    const event = submitEvent();
    listeners.get('submit')!(event); submit();
    await Promise.resolve();
    expect(event.defaultPrevented).toBe(false);
    expect(messages('SUBMISSION_OBSERVED')).toHaveLength(0);
    expect(find('Review and save')).toBeUndefined();
  });

  it('does not count no-op input and change events as edits', async () => {
    await fill(); edit(text); listeners.get('change')!({ target: checkbox, isTrusted: true }); submit();
    expect(messages('SUBMISSION_OBSERVED')).toHaveLength(0);
  });

  it.each(['text', 'checkbox', 'select', 'file', 'textarea', 'radio'])('offers a new filling after editing a replayed %s field', async (kind) => {
    await fill();
    let control: Input;
    if (kind === 'checkbox') { control = checkbox; checkbox.checked = false; }
    else if (kind === 'select') { control = select; select.selectedOptions = [select.options[1]]; }
    else if (kind === 'file') { control = file; file.files = [{ name: 'saved.pdf', size: 200, lastModified: 456 }]; }
    else if (kind === 'textarea') { control = notes; notes.value = 'Manual notes'; }
    else if (kind === 'radio') { control = radio; radio.checked = true; }
    else { control = text; text.value = 'Edited company'; }
    edit(control);
    expect(root.children[0].all().some((node) => node.textContent === 'Save current filling')).toBe(true);
    submit();
    await vi.waitFor(() => expect(messages('SUBMISSION_OBSERVED')).toHaveLength(1));
    expect(find('Review and save')).toBeDefined();
  });

  it('keeps a user-edited filling new even when the user restores the original value', async () => {
    await fill(); text.value = 'Edited'; edit(text); text.value = 'Saved company'; edit(text); submit();
    await vi.waitFor(() => expect(messages('SUBMISSION_OBSERVED')).toHaveLength(1));
  });

  it('checks final values even if the page did not emit an edit event', async () => {
    await fill(); text.value = 'Changed without event'; submit();
    await vi.waitFor(() => expect(messages('SUBMISSION_OBSERVED')).toHaveLength(1));
  });

  it('tracks each form separately', async () => {
    await fill(); submit(otherForm);
    await vi.waitFor(() => expect(messages('SUBMISSION_OBSERVED')).toHaveLength(1));
    expect(messages('SUBMISSION_OBSERVED')[0][0].form.form.formIndex).toBe(1);
  });

  it('does not claim a rejected fill as extension-filled', async () => {
    fillResponse = { ok: false, error: 'Replay unavailable' }; replay = () => {};
    root.all().find((node) => node.className === 'trigger')!.listeners.get('click')!();
    await vi.waitFor(() => expect(root.all().some((node) => node.innerHTML.includes('Saved test'))).toBe(true));
    await root.all().find((node) => node.innerHTML.includes('Saved test'))!.listeners.get('click')!(); click('Fill these values');
    await vi.waitFor(() => expect(find('Replay unavailable')).toBeDefined());
    submit(); await vi.waitFor(() => expect(messages('SUBMISSION_OBSERVED')).toHaveLength(1));
  });

  it('does not swallow trusted manual edits made while replay is in progress', async () => {
    const defaultReplay = replay;
    replay = () => { defaultReplay(); notes.value = 'Typed during replay'; edit(notes); };
    await fill(); submit();
    await vi.waitFor(() => expect(messages('SUBMISSION_OBSERVED')).toHaveLength(1));
  });

  it('waits for an in-progress replay before deciding whether submission needs a draft', async () => {
    replay = () => { text.value = 'Saved company'; edit(text, false); submit(); };
    await fill();
    await Promise.resolve();
    expect(messages('SUBMISSION_OBSERVED')).toHaveLength(0);
    expect(find('Review and save')).toBeUndefined();
  });

  it('captures manual edits when submission arrives before replay replies', async () => {
    replay = () => { text.value = 'Typed while filling'; edit(text); submit(); };
    await fill();
    await vi.waitFor(() => expect(messages('SUBMISSION_OBSERVED')).toHaveLength(1));
    expect(messages('SUBMISSION_OBSERVED')[0][0].form.fields[0].value.value).toBe('Typed while filling');
  });

  it('suppresses an untouched partial replay, then offers saving after manual completion', async () => {
    fillResponse = { ok: true, fill: { status: 'partial', fields: [
      { key: 'field-0', fieldName: 'Company', status: 'filled' },
      { key: 'field-4', fieldName: 'Notes', status: 'manual' },
    ] } };
    await fill(); submit(); expect(messages('SUBMISSION_OBSERVED')).toHaveLength(0);
    notes.value = 'Completed manually'; edit(notes); submit();
    await vi.waitFor(() => expect(messages('SUBMISSION_OBSERVED')).toHaveLength(1));
  });

  it('does not suppress saving when every replayed field failed', async () => {
    fillResponse = { ok: true, fill: { status: 'partial', fields: [{ key: 'field-0', fieldName: 'Company', status: 'failed' }] } };
    replay = () => {};
    await fill(); submit(); await vi.waitFor(() => expect(messages('SUBMISSION_OBSERVED')).toHaveLength(1));
  });

  it('starts tracking again when a user-edited form is filled again', async () => {
    await fill(); text.value = 'Edited'; edit(text);
    await fill(); submit(); expect(messages('SUBMISSION_OBSERVED')).toHaveLength(0);
  });

  it('offers review again for a later manual submission after dismissal', async () => {
    submit(); await vi.waitFor(() => expect(find('Dismiss')).toBeDefined()); click('Dismiss');
    expect(find('Review and save')).toBeUndefined();
    text.value = 'Next filling'; edit(text); submit();
    await vi.waitFor(() => expect(find('Review and save')).toBeDefined());
    click('Review and save'); expect(messages('OPEN_LIBRARY')[0][0].draftId).toBe('draft-2');
  });
});
