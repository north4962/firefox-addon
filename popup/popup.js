// Tab Volume - popup
"use strict";

const ALL_URLS = { origins: ["<all_urls>"] };
const DEFAULT_PERCENT = 100;
const $ = (id) => document.getElementById(id);

let granted = false;
let currentTabId = null;
/** tabId → 行オブジェクト */
const rows = new Map();

/** content script が動作し得る URL か */
function isScriptable(url) {
  return /^(https?|file):/.test(url ?? "") &&
    !/^https:\/\/(addons\.mozilla\.org|accounts\.firefox\.com)\//.test(url);
}

async function checkPermission() {
  granted = await browser.permissions.contains(ALL_URLS);
  $("permission").hidden = granted;
  return granted;
}

// ---- 1 タブ分の行（現在のタブと一覧で共通） ----
function createRow(tab, percent, isCurrent) {
  const el = $("row-tpl").content.firstElementChild.cloneNode(true);
  const q = (s) => el.querySelector(s);
  const favicon = q(".favicon");
  const title = q(".title");
  const audible = q(".audible");
  const slider = q(".slider");
  const output = q(".value");
  const mute = q(".mute");
  const limit = q(".limit");
  const tabId = tab.id;

  const showVolume = (p) => {
    slider.value = p;
    output.value = `${p}%`;
  };
  const send = (p) =>
    browser.runtime.sendMessage({ type: "setVolume", tabId, percent: p });

  slider.addEventListener("input", () => {
    const p = Number(slider.value);
    showVolume(p);
    send(p);
  });
  slider.addEventListener("dblclick", () => {
    showVolume(DEFAULT_PERCENT);
    send(DEFAULT_PERCENT);
  });

  // ミュートは tabs.update の muted で行う（ページの種類や権限に関係なく使える）
  mute.addEventListener("click", async () => {
    const muted = mute.getAttribute("aria-pressed") !== "true";
    row.update(await browser.tabs.update(tabId, { muted }));
  });

  if (isCurrent) {
    title.disabled = true;
  } else {
    title.title = "このタブに切り替える";
    title.addEventListener("click", async () => {
      await browser.tabs.update(tabId, { active: true });
      await browser.windows.update(row.tab.windowId, { focused: true });
      window.close();
    });
  }

  const row = {
    el,
    tab,
    update(t) {
      row.tab = t;
      title.textContent = t.title || t.url || "";
      if (isCurrent) title.title = t.title || "";
      if (t.favIconUrl) {
        if (favicon.getAttribute("src") !== t.favIconUrl) favicon.src = t.favIconUrl;
      } else {
        favicon.removeAttribute("src");
      }
      audible.hidden = !t.audible;
      const muted = !!t.mutedInfo?.muted;
      mute.setAttribute("aria-pressed", String(muted));
      mute.textContent = muted ? "🔇" : "🔊";
      mute.title = muted ? "ミュート解除" : "ミュート";
      el.classList.toggle("disabled", !(granted && isScriptable(t.url)));
    },
    setLimited(value) {
      limit.hidden = !value;
    },
  };

  showVolume(percent);
  row.update(tab);
  return row;
}

/** 行を作成または更新し、list 内の index 番目に置く（並びが同じなら動かさない＝ドラッグ中でも安全） */
function place(list, index, tab, percent, isCurrent, limited) {
  let row = rows.get(tab.id);
  if (row) {
    row.update(tab);
  } else {
    row = createRow(tab, percent, isCurrent);
    rows.set(tab.id, row);
  }
  row.setLimited(limited);
  if (list.children[index] !== row.el) list.insertBefore(row.el, list.children[index] ?? null);
}

// ---- 描画 ----
async function render() {
  const [tabs, { volumes, limited }] = await Promise.all([
    browser.tabs.query({}),
    browser.runtime.sendMessage({ type: "getTabStates" }),
  ]);
  const volumeOf = (id) => volumes[id] ?? DEFAULT_PERCENT;
  const limitedOf = (id) => limited[id] === true;

  const current = tabs.find((t) => t.id === currentTabId);
  if (current) {
    place($("current"), 0, current, volumeOf(current.id), true, limitedOf(current.id));
    $("unsupported").hidden = !granted || isScriptable(current.url);
  }

  // 一覧の対象: 鳴っている / ミュート中 / 音量が 100% 以外（現在のタブは除く）
  const others = tabs.filter(
    (t) =>
      t.id !== currentTabId &&
      (t.audible || t.mutedInfo?.muted || volumeOf(t.id) !== DEFAULT_PERCENT)
  );

  const keep = new Set(others.map((t) => t.id));
  keep.add(currentTabId);
  for (const [id, row] of rows) {
    if (!keep.has(id)) {
      row.el.remove();
      rows.delete(id);
    }
  }

  const list = $("others");
  others.forEach((t, i) => place(list, i, t, volumeOf(t.id), false, limitedOf(t.id)));
  $("empty").hidden = others.length > 0;
}

let renderTimer = null;
function scheduleRender() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(render, 100);
}

async function init() {
  await checkPermission();
  $("grant").addEventListener("click", async () => {
    // permissions.request はユーザー操作のハンドラ内で最初に呼ぶ必要がある
    await browser.permissions.request(ALL_URLS).catch(() => false);
    if (await checkPermission()) location.reload();
  });

  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  currentTabId = tab?.id ?? null;

  await render();

  // ポップアップを開いている間の変化（再生開始/停止、ミュート、タイトル等）に追従する
  browser.tabs.onUpdated.addListener(scheduleRender, {
    properties: ["audible", "mutedInfo", "title", "favIconUrl", "status"],
  });
  browser.tabs.onRemoved.addListener(scheduleRender);
  browser.tabs.onCreated.addListener(scheduleRender);
  // 「100% 超が効かない」状態の変化（スライダーで 100% を跨いだときなど）にも追従する
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === "session" && Object.keys(changes).some((k) => k.startsWith("lim:"))) {
      scheduleRender();
    }
  });
}

init();
