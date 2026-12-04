# 依頼：Firefox用「タブごと音量調節」拡張機能の開発

## 概要
Firefoxでタブごとに音量を調節できる拡張機能を作りたい。
配布はせず個人使用のみ。最終的に AMO の unlisted 署名（web-ext sign --channel=unlisted）で
署名した .xpi を通常版Firefoxにインストールして常用する。

## 進め方
- いきなり全部実装せず、まず設計方針とファイル構成を提案して、私の確認を取ってから実装に入ること。
- 下の「フェーズ」ごとに区切り、各フェーズの終わりに私が手元で動作確認できる手順（web-ext run での確認方法、確認すべきサイト例）を示すこと。
- 不明点や仕様上の選択肢があれば、実装前に質問すること。

## 機能要件
1. ツールバーのポップアップで、現在のタブの音量を 0%〜500% のスライダーで調節できる（100%が元の音量）
2. ポップアップに「音が鳴っているタブ一覧」（tabs.query({audible: true})）を表示し、各タブの音量もその場で調節できる
3. タブごとのミュート切替（browser.tabs.update の muted を使う）
4. ツールバーアイコンのバッジに、そのタブの音量（%）を表示（100%のときは非表示）
5. 音量設定はタブ単位で保持し、同じタブ内でページ遷移・リロードしても維持する。タブを閉じたら破棄する
6. （任意・後回しでよい）ドメインごとのデフォルト音量を記憶する設定

## 技術方針
- Manifest V3、Firefox専用（Chrome互換は不要）
- background は Firefox の MV3 方式（"background": { "scripts": [...] }）。service_worker は使わない
- 音量制御は content script で行う：
  - ページ内の <video>/<audio> を AudioContext.createMediaElementSource → GainNode → destination につなぎ、gain で音量を変える
  - 後から追加される要素は MutationObserver で検出する（Shadow DOM 内も考慮する）
  - DOM に挿入されない new Audio() などに対応するため、必要なら world: "MAIN" の content script で HTMLMediaElement.prototype.play をフックする
  - iframe 内の動画に対応するため all_frames: true
- タブごとの音量は storage.session に tabId をキーにして保存する。popup ⇄ background ⇄ content script はメッセージで連携する
- 権限は最小限にする（tabs, storage, host_permissions: <all_urls> 程度）。MV3 の host permission がユーザー未許可のときは、ポップアップに許可を求めるボタンを出す
- manifest の browser_specific_settings.gecko：
  - id: "tab-volume@north4962"
  - data_collection_permissions: { "required": ["none"] }（外部送信は一切しない）
- author は "north4962"
- 外部ライブラリは使わず素の JavaScript で書く。ビルドツールも不要

## 既知の注意点（必ず対処・検討すること）
- **クロスオリジンのメディア**：CORS ヘッダーのないクロスオリジン音源を createMediaElementSource につなぐと無音になる。無音化を検知・回避する仕組み（つながない／element.volume だけで制御する、など）を設けること。0〜100% の範囲は element.volume でも代替できる
- **AudioContext の自動再生制限**：ユーザー操作の前は suspended になるので、再生開始時などに resume すること
- **createMediaElementSource は1要素につき1回しか呼べない**：二重接続を防ぐため WeakMap などで管理すること
- **Web Audio API を直接使うサイト**（ゲームなど）は対象外でよい。対応できるなら提案だけしてほしい
- **SPA（YouTube など）**：ページ遷移しても設定が維持されること

## フェーズ
1. 最小構成：manifest + content script で、固定値（例：50%）がYouTubeの動画に効くことを確認
2. ポップアップのスライダーで現在のタブの音量を変更できる
3. タブ単位での保持（リロード・遷移後も維持）、バッジ表示、ミュート
4. 鳴っているタブの一覧と、一覧からの操作
5. 注意点への対処（CORS、iframe、動的要素）と、YouTube・ニコニコ動画・Twitch・X（Twitter）の動画での動作確認
6. web-ext lint を通し、README（使い方、署名手順：AMO で API キーを取得 → web-ext sign --channel=unlisted → .xpi をインストール）を作成

## 完成の条件
- web-ext lint で error が出ない
- 上のサイトでタブごとに独立して音量が変わる
- 署名済み .xpi を通常版Firefoxにインストールして、再起動後も動作する