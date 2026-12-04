// Tab Volume - background（タブごとの音量の正本）
// 音量は整数のパーセント（0〜500、100 が元の音量）で扱う。
//
// storage.session のキー:
//   vol:<tabId> … 音量（100% のときは保存しない）
//   lim:<tabId> … 100% 超が効かない要素を持つフレームの frameId 一覧
"use strict";

const DEFAULT_PERCENT = 100;
const MIN_PERCENT = 0;
const MAX_PERCENT = 500;

const volKey = (tabId) => `vol:${tabId}`;
const limKey = (tabId) => `lim:${tabId}`;

function clampPercent(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return DEFAULT_PERCENT;
  return Math.min(MAX_PERCENT, Math.max(MIN_PERCENT, n));
}

async function getVolume(tabId) {
  const key = volKey(tabId);
  const stored = await browser.storage.session.get(key);
  return stored[key] ?? DEFAULT_PERCENT;
}

/** popup 用: { volumes: { [tabId]: percent }, limited: { [tabId]: true } } */
async function getTabStates() {
  const all = await browser.storage.session.get(null);
  const volumes = {};
  const limited = {};
  for (const [key, value] of Object.entries(all)) {
    if (key.startsWith("vol:")) volumes[Number(key.slice(4))] = value;
    else if (key.startsWith("lim:") && value.length > 0) limited[Number(key.slice(4))] = true;
  }
  return { volumes, limited };
}

// ---- バッジ ----
// タブ別のバッジはページ遷移で Firefox にリセットされるため、tabs.onUpdated で付け直す。
async function updateBadge(tabId, percent) {
  const value = percent ?? (await getVolume(tabId));
  const text = value === DEFAULT_PERCENT ? "" : String(value);
  await browser.action.setBadgeText({ tabId, text }).catch(() => {});
}

browser.action.setBadgeBackgroundColor({ color: "#0061e0" });
browser.action.setBadgeTextColor({ color: "#ffffff" });

async function setVolume(tabId, percent) {
  const value = clampPercent(percent);
  const key = volKey(tabId);
  if (value === DEFAULT_PERCENT) {
    await browser.storage.session.remove(key);
  } else {
    await browser.storage.session.set({ [key]: value });
  }
  await updateBadge(tabId, value);
  // タブ内の全フレームの content script へ通知（content script がいない場合は無視）
  await browser.tabs
    .sendMessage(tabId, { type: "applyVolume", percent: value })
    .catch(() => {});
  return value;
}

// ---- フレームごとの「100% 超が効かない」状態 ----
// 読み込み→書き込みが競合しないよう、更新は 1 本の Promise チェーンで直列化する。
let limQueue = Promise.resolve();
function setFrameLimited(tabId, frameId, limited) {
  limQueue = limQueue.then(async () => {
    const key = limKey(tabId);
    const stored = await browser.storage.session.get(key);
    const frames = new Set(stored[key] ?? []);
    if (limited) frames.add(frameId);
    else frames.delete(frameId);
    if (frames.size > 0) await browser.storage.session.set({ [key]: [...frames] });
    else await browser.storage.session.remove(key);
  }).catch(() => {});
  return limQueue;
}

function clearLimited(tabId) {
  limQueue = limQueue.then(() => browser.storage.session.remove(limKey(tabId))).catch(() => {});
}

// ---- タブのライフサイクル ----
browser.tabs.onUpdated.addListener(
  (tabId, changeInfo) => {
    // status: "loading" はトップレベルの読み込み（リロード・通常の遷移）で発生する
    if (changeInfo.status === "loading") clearLimited(tabId);
    if (changeInfo.status === "loading" || changeInfo.url) updateBadge(tabId);
  },
  { properties: ["status", "url"] }
);

// タブを閉じたら設定を破棄する
browser.tabs.onRemoved.addListener((tabId) => {
  browser.storage.session.remove(volKey(tabId));
  clearLimited(tabId);
});

browser.runtime.onMessage.addListener((msg, sender) => {
  switch (msg?.type) {
    // content script から
    case "getMyVolume":
      if (!sender.tab) return undefined;
      return getVolume(sender.tab.id);
    case "frameStatus":
      if (!sender.tab) return undefined;
      return setFrameLimited(sender.tab.id, sender.frameId ?? 0, msg.limited === true);
    // popup から
    case "getVolume":
      return getVolume(msg.tabId);
    case "setVolume":
      return setVolume(msg.tabId, msg.percent);
    case "getTabStates":
      return getTabStates();
    default:
      return undefined;
  }
});
