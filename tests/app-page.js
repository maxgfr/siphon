/**
 * web/app.js opened as a page, without a browser, as many times as a test
 * needs tabs.
 *
 * The file is run as it is; only what a page gives it — a document, a
 * storage, a clock — is handed in. The elements are stand-ins that remember
 * what was set on them and draw nothing, so what is read back is the state:
 * the rows, the storage, the title, a row's markup.
 */
import { readFileSync } from 'node:fs';

const APP = new URL('../web/app.js', import.meta.url);
const AsyncFunction = (async () => {}).constructor;

/** The localStorage of one origin, shared by the tabs given it. `room` is how much it holds. */
export function storage(initial = {}, { room = Infinity } = {}) {
  const items = new Map(Object.entries(initial).map(([key, value]) => [key, JSON.stringify(value)]));
  const self = {
    room,
    getItem: (key) => items.get(key) ?? null,
    setItem(key, value) {
      const others = [...items].reduce((sum, [name, text]) => (name === key ? sum : sum + text.length), 0);
      if (others + String(value).length > self.room) throw new DOMException('Quota exceeded.', 'QuotaExceededError');
      items.set(key, String(value));
    },
    removeItem: (key) => items.delete(key),
    size: () => [...items.values()].reduce((sum, text) => sum + text.length, 0),
    json: (key) => JSON.parse(items.get(key) ?? 'null'),
  };
  return self;
}

/** Storage turned off, as a browser set to block site data has it. */
export const noStorage = () => {
  const refuse = () => {
    throw new DOMException('Access is denied for this document.', 'SecurityError');
  };
  return { getItem: refuse, setItem: refuse, removeItem: refuse };
};

function element() {
  const listeners = {};
  const attributes = new Map();
  const node = {
    nodeType: 1,
    nodeName: 'X',
    dataset: {},
    style: {},
    childNodes: [],
    hidden: false,
    value: '',
    textContent: '',
    innerHTML: '',
    options: [],
    selectedOptions: [],
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    get children() {
      return node.childNodes;
    },
    get attributes() {
      return [...attributes].map(([name, value]) => ({ name, value }));
    },
    hasAttribute: (name) => attributes.has(name),
    getAttribute: (name) => attributes.get(name) ?? null,
    setAttribute: (name, value) => attributes.set(name, value),
    removeAttribute: (name) => attributes.delete(name),
    addEventListener: (type, listener) => (listeners[type] ||= []).push(listener),
    dispatchEvent: (event) => (listeners[event.type] || []).forEach((listener) => listener(event)),
    querySelector: () => element(),
    querySelectorAll: () => [],
    appendChild: (child) => node.insertBefore(child, null),
    insertBefore(child, before) {
      child.remove?.();
      const at = before ? node.childNodes.indexOf(before) : -1;
      node.childNodes.splice(at < 0 ? node.childNodes.length : at, 0, child);
      child.remove = () => {
        const index = node.childNodes.indexOf(child);
        if (index >= 0) node.childNodes.splice(index, 1);
      };
      return child;
    },
    remove() {},
    focus() {},
    blur() {},
    click() {},
    closest: () => null,
    open: false,
    close() {
      node.open = false;
    },
    showModal() {
      node.open = true;
    },
  };
  return node;
}

/**
 * Open the page.
 *
 * @param {object} options
 * @param {object} options.localStorage
 * @param {object} [options.backend]  what stands for the device or the server
 * @param {Function} [options.detectEndpoint]  what a first visit finds at this address
 * @param {object} [options.secrets]  what secret.js keeps, shared by the tabs given it
 * @param {number} [options.speed]  how many times faster than the clock its timers run
 */
export async function openPage({ localStorage, backend = {}, detectEndpoint = async () => ({ kind: 'none', label: 'this device only' }), secrets = { key: '' }, speed = 100 }) {
  const elements = new Map();
  const events = element();
  const document = {
    ...element(),
    title: 'siphon',
    hidden: false,
    body: element(),
    createElement: element,
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, element());
      return elements.get(id);
    },
  };
  const timers = new Set();
  const given = {
    document,
    localStorage,
    location: { href: 'https://pages.example/siphon/', origin: 'https://pages.example', host: 'pages.example', protocol: 'http:', pathname: '/siphon/', search: '' },
    navigator: { userAgent: 'test', platform: 'test', maxTouchPoints: 0 },
    matchMedia: () => ({ matches: false }),
    window: Object.assign(events, { history: { replaceState() {} } }),
    Node: { ELEMENT_NODE: 1 },
    fetch: async () => {
      throw new TypeError('no network in this test');
    },
    setTimeout: (run, ms) => {
      const timer = setTimeout(run, ms / speed);
      timers.add(timer);
      return timer;
    },
    setInterval: (run, ms) => {
      const timer = setInterval(run, ms / speed);
      timers.add(timer);
      return timer;
    },
    stubs: {
      detectEndpoint,
      readSecret: async () => secrets.key,
      writeSecret: async (key) => {
        secrets.key = key;
        return true;
      },
      makeBackend: () => ({
        health: async () => ({ ok: true, label: 'stub' }),
        fileUrl: (id) => `https://files.example/${id}`,
        cancel: async () => {},
        ...backend,
      }),
    },
    load: (path) => import(new URL(path, APP).href),
  };
  const source = readFileSync(APP, 'utf8').replace(
    /^import (\{[^}]*\}) from '([^']+)';$/gm,
    (_, names, path) => `const ${names} = { ...(await load('${path}')), ...stubs };`,
  );
  const run = new AsyncFunction(
    ...Object.keys(given),
    `'use strict';${source}\nreturn { enqueueOne, enqueueMany, cancelEntry, savePreference, saveQueue, renderQueue, rowHtml, rows: () => queue };`,
  );
  const page = await run(...Object.values(given));
  return {
    ...page,
    document,
    clear: () => document.getElementById('queueClear').dispatchEvent({ type: 'click' }),
    /** Change these fields of the settings sheet, and save it. */
    saveSheet(fields) {
      document.getElementById('openSettings').dispatchEvent({ type: 'click' });
      for (const [id, value] of Object.entries(fields)) document.getElementById(id).value = value;
      document.getElementById('saveSettings').dispatchEvent({ type: 'click' });
    },
    /** Another tab wrote this in the storage. */
    hear: (key) => events.dispatchEvent({ type: 'storage', key, newValue: localStorage.getItem(key) }),
    /** The tab is closed or reloaded. */
    leave() {
      events.dispatchEvent({ type: 'pagehide' });
      for (const timer of timers) {
        clearTimeout(timer);
        clearInterval(timer);
      }
    },
  };
}

/** Wait for something to become true, for two seconds at most. */
export async function until(what, check) {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`still waiting after 2 s: ${what}`);
}
