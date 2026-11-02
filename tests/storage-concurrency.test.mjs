import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

// All browser APIs below are in-memory fakes. No browser or profile is opened.
const root = resolve(process.env.ALWAYS_PINNED_TEST_ROOT || dirname(fileURLToPath(import.meta.url)) + '/..');
const turn = () => new Promise(resolve => setImmediate(resolve));
const plain = value => JSON.parse(JSON.stringify(value));

async function fixture(initial = {}) {
  let state = { windowOverrides: {}, manuallyUnpinned: [], ...initial };
  let listener;
  let failNext = false;
  let writes = 0;
  const extensionId = 'synthetic-extension';
  const popupUrl = `chrome-extension://${extensionId}/popup.html`;
  const area = {
    async get(defaults) {
      // Snapshot before yielding: two independent RMW chains read the same old
      // value deterministically. One shared writer cannot overlap those reads.
      const snapshot = plain(Object.fromEntries(Object.entries(defaults).map(([key, value]) => [key, state[key] ?? value])));
      await turn();
      return snapshot;
    },
    async set(update) {
      await turn();
      if (failNext) { failNext = false; throw new Error('synthetic write failure'); }
      writes++;
      state = { ...state, ...plain(update) };
    }
  };
  const sender = { id: extensionId, url: popupUrl };
  function dispatch(message, from = sender) {
    return new Promise((resolve, reject) => {
      if (!listener) return reject(new Error('No receiver'));
      const held = listener(message, from, resolve);
      if (held !== true) resolve(undefined);
    });
  }
  async function context() {
    const chrome = {
      storage: { session: area, local: { get: async defaults => plain(defaults) } },
      runtime: { id: extensionId, getURL: path => `chrome-extension://${extensionId}/${path}`,
        onMessage: { addListener: handler => { assert.equal(listener, undefined); listener = handler; } },
        sendMessage: message => dispatch(plain(message)) }
    };
    const module = new vm.SourceTextModule(await readFile(resolve(root, 'storage.js'), 'utf8'), { context: vm.createContext({ chrome }) });
    await module.link(() => { throw new Error('Unexpected import'); });
    await module.evaluate();
    return module.namespace;
  }
  const worker = await context();
  // The same tests intentionally run against the untouched pre-fix snapshot.
  worker.initializeSessionWriter?.();
  const popup = await context();
  const popup2 = await context();
  return { worker, popup, popup2, dispatch, state: () => plain(state), writes: () => writes,
    fail: () => { failNext = true; }, disconnect: () => { listener = undefined; }, sender };
}

test('popup and worker additions preserve both manual exceptions', async () => {
  const f = await fixture();
  await Promise.all([f.popup.addManuallyUnpinned(101), f.worker.addManuallyUnpinned(202)]);
  assert.deepEqual(f.state().manuallyUnpinned.sort(), [101, 202]);
});

test('two popup windows preserve both window overrides', async () => {
  const f = await fixture();
  await Promise.all([f.popup.setWindowOverride(11, false), f.popup2.setWindowOverride(22, true)]);
  assert.deepEqual(f.state().windowOverrides, { 11: false, 22: true });
});

test('Pin All removal does not lose another window manual exception', async () => {
  const f = await fixture({ manuallyUnpinned: [101, 303] });
  await Promise.all([f.popup.removeManuallyUnpinned([101]), f.worker.addManuallyUnpinned(202)]);
  assert.deepEqual(f.state().manuallyUnpinned.sort(), [202, 303]);
});

test('window cleanup preserves concurrent override in another window', async () => {
  const f = await fixture({ windowOverrides: { 11: false, 33: true } });
  await Promise.all([f.worker.removeWindowOverride(11), f.popup.setWindowOverride(22, false)]);
  assert.deepEqual(f.state().windowOverrides, { 22: false, 33: true });
});

test('tab cleanup preserves concurrent exception and does not resurrect removed tab', async () => {
  const f = await fixture({ manuallyUnpinned: [101, 303] });
  await Promise.all([f.worker.removeManuallyUnpinned(101), f.popup.addManuallyUnpinned(202)]);
  assert.deepEqual(f.state().manuallyUnpinned.sort(), [202, 303]);
});

test('worker clear and popup addition share ordering', async () => {
  const f = await fixture({ manuallyUnpinned: [101] });
  await Promise.all([f.worker.clearManuallyUnpinned(), f.popup.addManuallyUnpinned(202)]);
  assert.deepEqual(f.state().manuallyUnpinned, [202]);
});

test('duplicate additions stay unique across contexts', async () => {
  const f = await fixture();
  await Promise.all([f.popup.addManuallyUnpinned(101), f.worker.addManuallyUnpinned(101), f.popup2.addManuallyUnpinned(101)]);
  assert.deepEqual(f.state().manuallyUnpinned, [101]);
});

test('write failure is reported to popup and later queued operation still succeeds', async () => {
  const f = await fixture();
  f.fail();
  const first = f.popup.addManuallyUnpinned(101);
  const second = f.worker.addManuallyUnpinned(202);
  await assert.rejects(first);
  await second;
  assert.deepEqual(f.state().manuallyUnpinned, [202]);
});

test('missing worker fails without falling back to a competing popup writer', async () => {
  const f = await fixture();
  f.disconnect();
  await assert.rejects(f.popup.addManuallyUnpinned(101));
  assert.deepEqual(f.state().manuallyUnpinned, []);
  assert.equal(f.writes(), 0);
});

test('writer initialization is idempotent', async () => {
  const f = await fixture();
  f.worker.initializeSessionWriter();
  await f.popup.addManuallyUnpinned(101);
  assert.deepEqual(f.state().manuallyUnpinned, [101]);
});

test('message boundary rejects other pages, content scripts and malformed operations without writes', async () => {
  const f = await fixture();
  assert.equal(typeof f.worker.initializeSessionWriter, 'function');
  const message = { type: 'always-pinned/session-update', operation: 'addManuallyUnpinned', args: [101] };
  for (const sender of [{}, { ...f.sender, id: 'other' }, { ...f.sender, url: 'https://example.invalid/' }, { ...f.sender, url: f.sender.url + '?extra' }]) {
    assert.equal((await f.dispatch(message, sender))?.ok, false);
  }
  for (const [operation, args] of [['clearManuallyUnpinned', []], ['toString', []], ['setWindowOverride', [11, 'false']], ['addManuallyUnpinned', [-1]], ['addManuallyUnpinned', [1.5]], ['removeManuallyUnpinned', [[101, '202']]], ['removeWindowOverride', []]]) {
    assert.equal((await f.dispatch({ ...message, operation, args }))?.ok, false);
  }
  assert.equal(await f.dispatch({ type: 'unrelated' }), undefined);
  assert.equal(f.writes(), 0);
});

test('existing settings schema and default reads remain compatible', async () => {
  const f = await fixture();
  await f.popup.setWindowOverride(11, false);
  await f.popup.addManuallyUnpinned(101);
  assert.deepEqual(plain(await f.popup.getSettings()), {
    enabled: true, skipNewTab: true, respectManualUnpin: false,
    windowOverrides: { 11: false }, manuallyUnpinned: [101]
  });
  await f.popup.removeWindowOverride(11);
  await f.popup.removeManuallyUnpinned(101);
  assert.deepEqual(f.state(), { windowOverrides: {}, manuallyUnpinned: [] });
});

test('background registers the writer before startup work and lifecycle events use it', async () => {
  const handlers = {};
  const event = name => ({ addListener: handler => { handlers[name] = handler; } });
  let state = { windowOverrides: { 11: false, 33: true }, manuallyUnpinned: [101, 303] };
  const chrome = {
    storage: {
      session: { get: async defaults => { const result = plain({ ...defaults, ...state }); await turn(); return result; },
        set: async update => { await turn(); state = { ...state, ...plain(update) }; } },
      local: { get: async defaults => defaults, remove: async () => {} }, onChanged: event('changed')
    },
    runtime: { id: 'synthetic-extension', getURL: path => `chrome-extension://synthetic-extension/${path}`,
      onMessage: event('message'), onInstalled: event('installed'), onStartup: event('startup') },
    tabs: { onCreated: event('created'), onUpdated: event('updated'), onRemoved: event('removed'), onActivated: event('activated'),
      query: async () => [], update: async () => { throw new Error('Unexpected tab update'); } },
    windows: { onRemoved: event('windowRemoved'), onFocusChanged: event('focus'), getAll: async () => [], getLastFocused: async () => null },
    commands: { onCommand: event('command') },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} }
  };
  const context = vm.createContext({ chrome, console: { debug: (...args) => { throw new Error(args[0]); } } });
  const modules = new Map();
  async function load(name) {
    if (modules.has(name)) return modules.get(name);
    const module = new vm.SourceTextModule(await readFile(resolve(root, name), 'utf8'), { context });
    modules.set(name, module);
    await module.link(specifier => load(specifier.replace('./', '')));
    return module;
  }
  const background = await load('background.js');
  await background.evaluate();
  assert.equal(typeof handlers.message, 'function');
  const request = (operation, args) => new Promise(resolve => {
    assert.equal(handlers.message({ type: 'always-pinned/session-update', operation, args },
      { id: chrome.runtime.id, url: chrome.runtime.getURL('popup.html') }, resolve), true);
  });
  handlers.removed(101);
  handlers.windowRemoved(11);
  // Event wrappers enqueue on a microtask; preserve their arrival order before
  // awaiting the message acknowledgement that drains those preceding tasks.
  await Promise.resolve();
  await Promise.all([request('addManuallyUnpinned', [202]), request('setWindowOverride', [22, false])]);
  assert.deepEqual(state, { windowOverrides: { 22: false, 33: true }, manuallyUnpinned: [303, 202] });
  handlers.changed({ respectManualUnpin: { newValue: false } }, 'local');
  // onChanged is runAsync; allow it to enqueue the clear before the request.
  await turn();
  await request('addManuallyUnpinned', [404]);
  assert.deepEqual(state.manuallyUnpinned, [404]);
});
