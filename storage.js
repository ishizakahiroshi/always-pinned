// storage.js — Always Pinned のストレージ集約ヘルパ
//
// 永続設定 (enabled / skipNewTab / respectManualUnpin) は chrome.storage.local。
// 一時状態 (windowOverrides / manuallyUnpinned) は chrome.storage.session に置き、
// trusted extension contexts だけから読める状態のままにする。
// ブラウザ再起動で自動的にリセットされるようにする（onStartup の手動クリア不要）。
//
// windowOverrides / manuallyUnpinned の Read-Modify-Write は
// モジュールスコープの Promise チェーン (withSessionLock) で直列化し、
// service worker だけが書き込み、popup は message で同じ鎖へ依頼する。

const PERSISTENT_DEFAULTS = {
  enabled: true,
  skipNewTab: true,
  respectManualUnpin: false
};

const SESSION_DEFAULTS = {
  windowOverrides: {},
  manuallyUnpinned: []
};

// session 領域への RMW を直列化するためのロック（モジュールスコープの Promise チェーン）
let sessionTail = Promise.resolve();
let isSessionWriter = false;
const SESSION_MESSAGE = 'always-pinned/session-update';

// background.js の同期初期化で一度だけ呼ぶ。外部ページや content script に
// session の変更口を開かず、既存 popup からの既知の操作だけ受け付ける。
export function initializeSessionWriter() {
  if (isSessionWriter) return;
  isSessionWriter = true;
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type !== SESSION_MESSAGE) return;
    if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html')) {
      respond({ ok: false });
      return;
    }
    const { operation, args } = message;
    const isId = value => Number.isSafeInteger(value) && value >= 0;
    const valid = Array.isArray(args) && (
      (operation === 'setWindowOverride' && args.length === 2 && isId(args[0]) && typeof args[1] === 'boolean') ||
      (operation === 'removeWindowOverride' && args.length === 1 && isId(args[0])) ||
      (operation === 'addManuallyUnpinned' && args.length === 1 && isId(args[0])) ||
      (operation === 'removeManuallyUnpinned' && args.length === 1 &&
        (isId(args[0]) || (Array.isArray(args[0]) && args[0].every(isId))))
    );
    if (!valid) {
      respond({ ok: false });
      return;
    }
    const mutations = { setWindowOverride, removeWindowOverride, addManuallyUnpinned, removeManuallyUnpinned };
    mutations[operation](...args).then(
      () => respond({ ok: true }),
      () => respond({ ok: false })
    );
    // Chrome 102 でも非同期応答の channel を保持する。
    return true;
  });
}

async function requestSessionUpdate(operation, args) {
  const response = await chrome.runtime.sendMessage({ type: SESSION_MESSAGE, operation, args });
  if (response?.ok !== true) throw new Error('Session update failed');
}

function withSessionLock(task) {
  const result = sessionTail.then(task, task);
  // 1 タスクが失敗してもチェーンを途切れさせない
  sessionTail = result.catch(() => {});
  return result;
}

// 永続設定 + 一時状態をマージして返す（呼び出し側は従来どおり 5 キーを受け取れる）
export async function getSettings() {
  const [local, session] = await Promise.all([
    chrome.storage.local.get(PERSISTENT_DEFAULTS),
    chrome.storage.session.get(SESSION_DEFAULTS)
  ]);
  return { ...local, ...session };
}

// --- windowOverrides（最小差分・直列化） ---

export function setWindowOverride(windowId, value) {
  if (!isSessionWriter) return requestSessionUpdate('setWindowOverride', [windowId, value]);
  const key = String(windowId);
  return withSessionLock(async () => {
    const { windowOverrides } = await chrome.storage.session.get({ windowOverrides: {} });
    windowOverrides[key] = value;
    await chrome.storage.session.set({ windowOverrides });
  });
}

export function removeWindowOverride(windowId) {
  if (!isSessionWriter) return requestSessionUpdate('removeWindowOverride', [windowId]);
  const key = String(windowId);
  return withSessionLock(async () => {
    const { windowOverrides } = await chrome.storage.session.get({ windowOverrides: {} });
    if (key in windowOverrides) {
      delete windowOverrides[key];
      await chrome.storage.session.set({ windowOverrides });
    }
  });
}

// --- manuallyUnpinned（最小差分・直列化） ---

export function addManuallyUnpinned(tabId) {
  if (!isSessionWriter) return requestSessionUpdate('addManuallyUnpinned', [tabId]);
  return withSessionLock(async () => {
    const { manuallyUnpinned } = await chrome.storage.session.get({ manuallyUnpinned: [] });
    if (!manuallyUnpinned.includes(tabId)) {
      await chrome.storage.session.set({ manuallyUnpinned: [...manuallyUnpinned, tabId] });
    }
  });
}

export function removeManuallyUnpinned(tabIdOrIds) {
  if (!isSessionWriter) return requestSessionUpdate('removeManuallyUnpinned', [tabIdOrIds]);
  const ids = new Set(Array.isArray(tabIdOrIds) ? tabIdOrIds : [tabIdOrIds]);
  return withSessionLock(async () => {
    const { manuallyUnpinned } = await chrome.storage.session.get({ manuallyUnpinned: [] });
    const updated = manuallyUnpinned.filter(id => !ids.has(id));
    if (updated.length !== manuallyUnpinned.length) {
      await chrome.storage.session.set({ manuallyUnpinned: updated });
    }
  });
}

export function clearManuallyUnpinned() {
  if (!isSessionWriter) return Promise.reject(new Error('Session writer required'));
  return withSessionLock(() => chrome.storage.session.set({ manuallyUnpinned: [] }));
}
