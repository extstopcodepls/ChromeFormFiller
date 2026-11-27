import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class Element {
  children: Element[] = [];
  style = {};
  dataset = {};
  textContent = '';
  hidden = false;
  className = '';
  id = '';
  name = '';
  method = 'get';
  offsetWidth = 32;
  offsetHeight = 30;
  listeners = new Map<string, (event?: unknown) => void>();
  append(...children: Element[]) { this.children.push(...children); }
  replaceChildren(...children: Element[]) { this.children = children; }
  setAttribute() {}
  getAttribute() { return null; }
  getBoundingClientRect() { return { left: 452, right: 484, top: 16, bottom: 46 }; }
  setPointerCapture() {}
  addEventListener(event: string, listener: (event?: unknown) => void) { this.listeners.set(event, listener); }
  attachShadow() { const shadow = new Element(); this.children.push(shadow); return shadow; }
  all(): Element[] { return [this, ...this.children.flatMap((child) => child.all())]; }
}

describe('content script vault initialization', () => {
  let respondToStatus: (response: unknown) => void;
  let receive: (message: unknown) => void;
  let sendMessage: ReturnType<typeof vi.fn>;
  let observe: ReturnType<typeof vi.fn>;
  let stored: Record<string, unknown>;

  beforeEach(() => {
    vi.resetModules();
    observe = vi.fn();
    stored = {};
    sendMessage = vi.fn((message, callback) => {
      if (message.type === 'GET_SITE_STATUS') respondToStatus = callback;
      else callback({ ok: true });
    });
    vi.stubGlobal('window', { setTimeout: vi.fn(), clearTimeout: vi.fn() });
    vi.stubGlobal('innerWidth', 500);
    vi.stubGlobal('innerHeight', 400);
    vi.stubGlobal('location', { origin: 'https://example.test' });
    vi.stubGlobal('document', { forms: [], documentElement: {}, addEventListener: vi.fn() });
    vi.stubGlobal('addEventListener', vi.fn());
    vi.stubGlobal('MutationObserver', class { observe = observe; });
    vi.stubGlobal('chrome', {
      storage: { local: {
        get: async (key: string) => ({ [key]: stored[key] }),
        set: async (values: Record<string, unknown>) => { Object.assign(stored, values); },
      } },
      runtime: {
        sendMessage,
        onMessage: { addListener: (listener: typeof receive) => { receive = listener; } },
      },
    });
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  it('restores dragged controls across query changes and keeps them visible in a smaller window', async () => {
    const visit = async (path: string, width: number) => {
      vi.resetModules();
      const root = new Element();
      const forms = [Object.assign(new Element(), { id: 'checkout' }), new Element()];
      vi.stubGlobal('window', { setTimeout: vi.fn(), clearTimeout: vi.fn() });
      vi.stubGlobal('location', new URL(path, 'https://example.test'));
      vi.stubGlobal('innerWidth', width);
      vi.stubGlobal('innerHeight', 400);
      vi.stubGlobal('document', { forms, documentElement: root, addEventListener: vi.fn(), createElement: () => new Element(), contains: () => true });
      await import('../src/content');
      respondToStatus({ ok: true, status: { enabled: true, unlocked: false } });
      await vi.waitFor(() => expect(root.children).toHaveLength(2));
      return root;
    };

    const first = await visit('/form?campaign=one', 500);
    const button = first.all().find((node) => node.className === 'trigger')!;
    const start = { pointerId: 1, button: 0, clientX: 452, clientY: 16 };
    button.listeners.get('pointerdown')!(start);
    button.listeners.get('pointermove')!({ ...start, clientX: 320, clientY: 120 });
    expect(stored).toEqual({});
    button.listeners.get('pointerup')!(start);
    expect(Object.values(stored)).toEqual([{ left: 320, top: 120 }]);

    const revisited = await visit('/form?campaign=two#summary', 300);
    expect(revisited.children[0].style).toMatchObject({ left: '268px', top: '120px' });
    expect(revisited.children[1].style).toMatchObject({ right: '16px', top: '56px' });
    const otherPage = await visit('/other', 500);
    expect(otherPage.children[0].style).toMatchObject({ right: '16px', top: '16px' });
  });

  it('receives an unlock during startup and ignores the older locked status', async () => {
    await import('../src/content');
    expect(receive).toBeTypeOf('function');
    receive({ type: 'VAULT_STATE', unlocked: true });
    respondToStatus({ ok: true, status: { enabled: true, unlocked: false } });
    await vi.waitFor(() => expect(observe).toHaveBeenCalled());
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'GET_PENDING_SUBMISSION' }), expect.any(Function));
  });

  it('receives a lock during startup and ignores the older unlocked status', async () => {
    await import('../src/content');
    receive({ type: 'VAULT_STATE', unlocked: false });
    respondToStatus({ ok: true, status: { enabled: true, unlocked: true } });
    await vi.waitFor(() => expect(observe).toHaveBeenCalled());
    expect(sendMessage.mock.calls.map((call) => call[0].type)).toEqual(['GET_SITE_STATUS']);
  });

  it('opens a trusted extension unlock form from the website control and refreshes after unlock', async () => {
    const root = new Element(); const form = new Element();
    vi.stubGlobal('location', { origin: 'https://example.test', href: 'https://example.test/form' });
    vi.stubGlobal('document', { forms: [form], documentElement: root, addEventListener: vi.fn(), createElement: () => new Element(), createTextNode: (text: string) => Object.assign(new Element(), { textContent: text }), querySelectorAll: () => [], contains: () => true });
    await import('../src/content');
    respondToStatus({ ok: true, status: { enabled: true, unlocked: false } });
    await vi.waitFor(() => expect(observe).toHaveBeenCalled());
    const unlock = root.all().find((node) => node.textContent === 'Unlock vault');
    expect(unlock).toBeDefined(); unlock!.listeners.get('click')!();
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'OPEN_LIBRARY' }), expect.any(Function)));
    receive({ type: 'VAULT_STATE', unlocked: true });
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'LIST_MATCHES' }), expect.any(Function)));
    expect(root.all().map((node) => node.textContent)).toContain('Save current filling');
    receive({ type: 'VAULT_STATE', unlocked: false });
    expect(root.all().map((node) => node.textContent)).toContain('Unlock vault');
  });
});
