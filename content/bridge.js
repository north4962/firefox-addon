// Tab Volume - bridge（ISOLATED world）
// background ⇄ engine.js（MAIN world）の中継。MAIN 側とは CustomEvent でやり取りする。
(() => {
  "use strict";

  const EV_SET = "tab-volume:set"; // bridge → engine（detail: パーセント）
  const EV_READY = "tab-volume:ready"; // engine → bridge（engine の読み込み完了）
  const EV_STATUS = "tab-volume:status"; // engine → bridge（detail: 100% 超が効かない要素があるか）

  /** background から受け取った最新の音量（未取得なら null） */
  let percent = null;
  /** このフレームで 100% 超が効かない要素があるか */
  let limited = false;

  function push() {
    if (percent === null) return;
    document.dispatchEvent(new CustomEvent(EV_SET, { detail: percent }));
  }

  function report(value) {
    browser.runtime.sendMessage({ type: "frameStatus", limited: value }).catch(() => {});
  }

  // engine と bridge の読み込み順は保証されないので、engine の ready を受けたら再送する
  document.addEventListener(EV_READY, push);

  document.addEventListener(EV_STATUS, (ev) => {
    limited = ev.detail === true;
    report(limited);
  });

  browser.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "applyVolume") {
      percent = msg.percent;
      push();
    }
  });

  function sync() {
    browser.runtime
      .sendMessage({ type: "getMyVolume" })
      .then((v) => {
        if (typeof v === "number") {
          percent = v;
          push();
        }
      })
      .catch(() => {});
  }

  sync();

  window.addEventListener("pageshow", (ev) => {
    if (!ev.persisted) return;
    // 戻る/進む（bfcache）で復元されたページは、離れている間に音量が変わっているかもしれないので取り直す
    sync();
    if (limited) report(true);
  });
  // ページを離れるときはこのフレームの状態を取り消す（iframe の削除や SPA 内の遷移も含む）
  window.addEventListener("pagehide", () => {
    if (limited) report(false);
  });
})();
