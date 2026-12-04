// Tab Volume - 音量制御エンジン（MAIN world）
// bridge.js から CustomEvent で受け取った倍率を、ページ内の <video>/<audio> に適用する。
//
// 制御方式:
//   A) Web Audio: createMediaElementSource → GainNode → destination（0〜500%）
//   B) 代替: element.volume を「ページが設定した値 × 倍率」にする（0〜100% のみ）
// 安全に A へ接続できると確認できた要素だけ A を使い、それ以外（CORS なしのクロスオリジン音源、
// AudioContext がまだ起動できない間など）は B で制御する。
// B のためにページから見える element.volume を仮想化し、サイト自身の音量 UI を壊さないようにする。
//   C) ページ自身の Web Audio（ゲーム等）: AudioNode.connect をフックし、ページの AudioContext の
//      destination への接続を「コンテキストごとのマスター GainNode → destination」に差し替える。
//      ページが createMediaElementSource した要素は C の経路で制御されるので、A/B は適用しない。
(() => {
  "use strict";

  // 二重注入の防止（about:blank の iframe などで同じ window に 2 回入る場合に備える）
  const FLAG = Symbol.for("tab-volume@north4962");
  if (window[FLAG]) return;
  window[FLAG] = true;

  const EV_SET = "tab-volume:set"; // bridge → engine（detail: パーセント）
  const EV_READY = "tab-volume:ready"; // engine → bridge
  const EV_STATUS = "tab-volume:status"; // engine → bridge（detail: 100% 超が効かない要素があるか）
  const LOG = (...a) => console.info("[tab-volume]", ...a);

  // ---- 元の API を先に退避（ページ側の改変やフックの影響を受けないように） ----
  const proto = HTMLMediaElement.prototype;
  const origPlay = proto.play;
  const origAttachShadow = Element.prototype.attachShadow;
  const origFetch = window.fetch.bind(window);
  const volumeDesc = Object.getOwnPropertyDescriptor(proto, "volume");
  const nativeGetVolume = volumeDesc.get;
  const nativeSetVolume = volumeDesc.set;
  const origConnect = AudioNode.prototype.connect;
  const origDisconnect = AudioNode.prototype.disconnect;
  const origCreateGain = BaseAudioContext.prototype.createGain;
  const origCreateMediaElementSource = AudioContext.prototype.createMediaElementSource;
  const origCreateMediaStreamDestination = AudioContext.prototype.createMediaStreamDestination;
  const origCreateMediaStreamSource = AudioContext.prototype.createMediaStreamSource;

  /** 現在の倍率（1 = 100%） */
  let factor = 1;
  /** @type {AudioContext|null} */
  let ctx = null;
  /** Web Audio に接続済みの要素 → { source, gain } */
  const graph = new WeakMap();
  /** 登録済み要素（重複登録防止） */
  const known = new WeakSet();
  /** 登録済み要素の一覧（音量変更時に走査するため WeakRef で保持） */
  const elements = new Set();
  /** AudioContext が running になるのを待っている要素 */
  const pending = new Set();
  /** 音源の安全確認中の要素 */
  const checking = new WeakSet();
  /** Web Audio に接続すると無音になる（＝代替方式でしか制御できない）要素 */
  const unsafe = new WeakSet();
  /** ページが設定した（ページから見える）volume。音量を書き換えた要素だけ持つ */
  const pageVolumes = new WeakMap();
  /** URL → Promise<boolean>（リダイレクト確認の結果） */
  const sourceCache = new Map();
  /** 100% 超が効かない要素があるか（popup に表示する） */
  let limited = false;
  /** ページの AudioContext → マスター GainNode（方式 C） */
  const masterOf = new WeakMap();
  /** マスター GainNode の一覧（音量変更時に走査するため WeakRef で保持） */
  const masters = new Set();
  /** ページ自身が createMediaElementSource した要素（方式 C で制御される） */
  const pageOwned = new WeakSet();

  // ---- AudioContext ----
  function getCtx() {
    if (!ctx) {
      ctx = new AudioContext();
      ctx.addEventListener("statechange", () => {
        LOG("AudioContext state:", ctx.state);
        if (ctx.state === "running") flushPending();
      });
    }
    return ctx;
  }

  function tryResume() {
    if (ctx && ctx.state === "suspended") ctx.resume().catch(() => {});
  }

  // ---- element.volume の仮想化 ----
  function pageVolume(el) {
    return pageVolumes.has(el) ? pageVolumes.get(el) : nativeGetVolume.call(el);
  }

  function setNativeVolume(el, value) {
    if (!pageVolumes.has(el)) {
      const current = nativeGetVolume.call(el);
      if (Math.abs(current - value) < 1e-6) return; // 何も変えない場合は触らない
      pageVolumes.set(el, current);
    }
    const v = Math.min(1, Math.max(0, value));
    if (Math.abs(nativeGetVolume.call(el) - v) >= 1e-6) nativeSetVolume.call(el, v);
  }

  Object.defineProperty(proto, "volume", {
    configurable: true,
    enumerable: volumeDesc.enumerable,
    get() {
      return pageVolume(this);
    },
    set(value) {
      const n = Number(value);
      // 範囲外・非数値や HTMLMediaElement 以外への呼び出しは、本来の setter に任せて本来の例外を出させる
      if (!(n >= 0 && n <= 1) || !pageVolumes.has(this)) {
        nativeSetVolume.call(this, value);
        return;
      }
      pageVolumes.set(this, n);
      refresh(this);
    },
  });

  /** 要素の実際の音量を現在の状態（接続方式・倍率）に合わせる */
  function refresh(el) {
    if (pageOwned.has(el)) {
      setNativeVolume(el, pageVolume(el)); // 倍率はマスター GainNode 側で掛かる
      return;
    }
    const node = graph.get(el);
    if (node) {
      setNativeVolume(el, pageVolume(el)); // 倍率は GainNode 側で掛ける
      setGain(node.gain, factor);
    } else {
      setNativeVolume(el, pageVolume(el) * Math.min(factor, 1));
    }
  }

  function setGain(gain, value) {
    const c = gain.context;
    gain.gain.cancelScheduledValues(c.currentTime);
    gain.gain.setTargetAtTime(value, c.currentTime, 0.015); // クリックノイズ防止に少しだけ滑らかに
  }

  // ---- クロスオリジン判定 ----
  // CORS なしのクロスオリジン音源を createMediaElementSource につなぐと無音になる。
  // 戻り値: true = 接続してよい / false = 接続しない / null = まだ src が未確定
  async function isSafeSource(el) {
    const src = el.currentSrc || el.src;
    if (!src) return null;
    if (src.startsWith("blob:") || src.startsWith("data:")) return true; // MSE（YouTube 等）
    let url;
    try {
      url = new URL(src, location.href);
    } catch {
      return false;
    }
    // crossorigin 属性付きなら CORS リクエストになる（CORS 不許可なら読み込み自体が失敗するので無音化しない）
    if (el.crossOrigin !== null) return true;
    if (url.origin !== location.origin || !/^https?:$/.test(url.protocol)) return false;
    // 同一オリジンの URL でも、クロスオリジンへリダイレクトされると無音化する。
    // mode: "same-origin" の fetch はクロスオリジンへのリダイレクトで失敗するので、それで判定する。
    let result = sourceCache.get(url.href);
    if (!result) {
      if (sourceCache.size > 100) sourceCache.clear();
      result = origFetch(url.href, {
        method: "HEAD",
        mode: "same-origin",
        credentials: "same-origin",
      }).then(
        () => true,
        () => false // リダイレクト先がクロスオリジン、CSP でブロック、通信失敗 → 安全側に倒す
      );
      sourceCache.set(url.href, result);
    }
    return result;
  }

  // ---- 接続 ----
  async function tryConnect(el) {
    if (graph.has(el) || pageOwned.has(el) || checking.has(el) || factor === 1) return;
    checking.add(el);
    let safe;
    try {
      safe = await isSafeSource(el);
    } finally {
      checking.delete(el);
    }
    if (safe === null) return; // src 確定後のイベントで再試行

    if (!safe) {
      if (!unsafe.has(el)) {
        unsafe.add(el);
        LOG("CORS なしのクロスオリジン音源のため element.volume で制御します（最大 100%）:", el.currentSrc || el.src);
      }
      refresh(el);
      updateStatus();
      return;
    }
    unsafe.delete(el);
    if (factor === 1 || graph.has(el) || pageOwned.has(el)) {
      refresh(el);
      updateStatus();
      return;
    }

    const c = getCtx();
    if (c.state !== "running") {
      // suspended のまま接続すると無音になるので、running になるまで待つ（その間は代替方式）
      pending.add(el);
      tryResume();
      refresh(el);
      return;
    }
    try {
      // 自分の接続はフックを通さない（元の関数を直接呼ぶ）
      const source = origCreateMediaElementSource.call(c, el);
      const gain = origCreateGain.call(c);
      gain.gain.value = factor;
      origConnect.call(source, gain);
      origConnect.call(gain, c.destination);
      graph.set(el, { source, gain });
      pending.delete(el);
      LOG("Web Audio に接続しました:", el.tagName, el.currentSrc || el.src);
    } catch (e) {
      // 別の AudioContext で既に接続済み（ページ自身が Web Audio を使っている）など
      unsafe.add(el);
      pending.delete(el);
      LOG("接続に失敗したため element.volume で制御します:", e);
    }
    refresh(el);
    updateStatus();
  }

  function flushPending() {
    for (const el of [...pending]) tryConnect(el);
  }

  function applyAll() {
    for (const ref of masters) {
      const gain = ref.deref();
      if (gain) setGain(gain, factor);
      else masters.delete(ref);
    }
    for (const ref of elements) {
      const el = ref.deref();
      if (!el) {
        elements.delete(ref);
        continue;
      }
      refresh(el);
      if (!graph.has(el) && !unsafe.has(el)) tryConnect(el);
    }
    updateStatus();
  }

  function updateStatus() {
    let any = false;
    if (factor > 1) {
      for (const ref of elements) {
        const el = ref.deref();
        if (el && unsafe.has(el)) {
          any = true;
          break;
        }
      }
    }
    if (any !== limited) {
      limited = any;
      document.dispatchEvent(new CustomEvent(EV_STATUS, { detail: limited }));
    }
  }

  // ---- 要素の登録 ----
  const onMediaEvent = (ev) => {
    tryResume();
    tryConnect(ev.currentTarget);
  };

  // src が変わったら安全判定をやり直す
  const onLoadStart = async (ev) => {
    const el = ev.currentTarget;
    if (graph.has(el)) {
      // 接続済みの要素は切り離せないので、危険な音源に切り替わった場合は警告だけ出す
      if ((await isSafeSource(el)) === false) {
        LOG("警告: Web Audio 接続済みの要素が CORS なしの音源に切り替わったため、無音になる可能性があります。音量を 100% に戻してページを再読み込みしてください:", el.currentSrc || el.src);
      }
      return;
    }
    unsafe.delete(el);
    tryConnect(el);
  };

  function register(el) {
    if (known.has(el)) return;
    known.add(el);
    elements.add(new WeakRef(el));
    // 要素自体にリスナーを付ける（Shadow DOM 内や DOM 外の要素でも確実に拾える）
    for (const type of ["play", "playing", "loadedmetadata"]) {
      el.addEventListener(type, onMediaEvent);
    }
    el.addEventListener("loadstart", onLoadStart);
    if (factor !== 1) {
      refresh(el);
      tryConnect(el);
    }
  }

  function scan(root) {
    if (root instanceof HTMLMediaElement) register(root);
    if (root.querySelectorAll) {
      for (const el of root.querySelectorAll("video, audio")) register(el);
    }
    // Shadow DOM は attachShadow フックで捕まえる（document_start 注入なので作成前に間に合う）
  }

  // ---- MutationObserver（document と各 Shadow Root） ----
  const observedRoots = new WeakSet();
  const mo = new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) {
        if (n.nodeType === Node.ELEMENT_NODE) scan(n);
      }
    }
  });

  function observe(root) {
    if (observedRoots.has(root)) return;
    observedRoots.add(root);
    mo.observe(root, { childList: true, subtree: true });
    scan(root);
  }

  // ---- フック ----
  // DOM に挿入されない new Audio() などは play() 呼び出し時に捕まえる
  proto.play = function (...args) {
    try {
      register(this);
      tryResume();
    } catch {}
    return origPlay.apply(this, args);
  };

  // 後から作られる Shadow DOM（closed 含む）も監視する
  Element.prototype.attachShadow = function (...args) {
    const root = origAttachShadow.apply(this, args);
    try {
      observe(root);
    } catch {}
    return root;
  };

  // ---- ページ自身の Web Audio（方式 C） ----
  /** ページの AudioContext 用のマスター GainNode（なければ作って destination につなぐ） */
  function masterFor(context) {
    let gain = masterOf.get(context);
    if (!gain) {
      gain = origCreateGain.call(context);
      gain.gain.value = factor;
      origConnect.call(gain, context.destination);
      masterOf.set(context, gain);
      masters.add(new WeakRef(gain));
      LOG("ページの Web Audio にマスター音量を挿入しました");
    }
    return gain;
  }

  /** 差し替え対象の destination か（自分のコンテキストと OfflineAudioContext は対象外） */
  function isPageDestination(node) {
    return (
      node instanceof AudioDestinationNode &&
      node.context !== ctx &&
      !(node.context instanceof OfflineAudioContext)
    );
  }

  AudioNode.prototype.connect = function (dest, ...rest) {
    if (isPageDestination(dest)) {
      origConnect.call(this, masterFor(dest.context), ...rest);
      return dest; // 本来の戻り値（接続先）に合わせる
    }
    return origConnect.call(this, dest, ...rest);
  };

  AudioNode.prototype.disconnect = function (dest, ...rest) {
    if (isPageDestination(dest)) {
      const gain = masterOf.get(dest.context);
      // マスター経由で接続していない場合は、本来どおりの例外を出させる
      return origDisconnect.call(this, gain ?? dest, ...rest);
    }
    return origDisconnect.apply(this, arguments);
  };

  /** 接続済み要素をページの AudioContext に引き渡す。引き渡せなければ null */
  function handOver(pageContext, el) {
    const node = graph.get(el);
    if (!node || node.handedOver || pageContext === ctx) return null;
    try {
      const streamDest = origCreateMediaStreamDestination.call(ctx);
      const source = origCreateMediaStreamSource.call(pageContext, streamDest.stream);
      origDisconnect.call(node.gain);
      origConnect.call(node.gain, streamDest);
      node.gain.gain.cancelScheduledValues(0);
      node.gain.gain.value = 1; // 倍率はページ側のマスター GainNode で掛ける
      node.handedOver = true;
      // MediaElementAudioSourceNode の代わりなので、mediaElement だけは合わせておく
      try {
        Object.defineProperty(source, "mediaElement", { value: el });
      } catch {}
      pageOwned.add(el);
      refresh(el);
      updateStatus();
      LOG("接続済みの要素をページの Web Audio に引き渡しました:", el.currentSrc || el.src);
      return source;
    } catch (e) {
      LOG("ページの Web Audio への引き渡しに失敗:", e);
      return null;
    }
  }

  // ページが要素を自分の Web Audio に取り込む場合は、そちらの経路（マスター）で制御する
  AudioContext.prototype.createMediaElementSource = function (el) {
    // 既にこちらが接続済みの要素は、本来なら例外になってページの処理が止まってしまう。
    // その場合は自分の経路の出力を MediaStream 経由でページの AudioContext に引き渡す。
    const handed = handOver(this, el);
    if (handed) return handed;
    const node = origCreateMediaElementSource.call(this, el);
    try {
      pageOwned.add(el);
      unsafe.delete(el);
      pending.delete(el);
      refresh(el); // 代替方式で下げていた volume を元に戻す
      updateStatus();
    } catch {}
    return node;
  };

  // 自動再生制限対策: ユーザー操作のたびに resume を試みる
  for (const type of ["pointerdown", "keydown"]) {
    window.addEventListener(type, tryResume, { capture: true, passive: true });
  }

  // ---- bridge からの音量変更 ----
  document.addEventListener(EV_SET, (ev) => {
    const percent = Number(ev.detail);
    if (!Number.isFinite(percent)) return;
    const next = Math.min(5, Math.max(0, percent / 100));
    if (next === factor) return;
    factor = next;
    LOG("volume =", percent + "%");
    applyAll();
  });

  observe(document);
  document.dispatchEvent(new CustomEvent(EV_READY));
})();
