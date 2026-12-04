# Tab Volume

Firefox でタブごとに音量を 0%〜500% の範囲で調節する拡張機能（個人使用・非公開配布）。

- Manifest V3 / Firefox 140 以降専用
- 外部ライブラリ・ビルドツールなし（素の JavaScript）
- 外部へのデータ送信は一切なし（`data_collection_permissions: none`）

## 使い方

ツールバーのアイコンをクリックするとポップアップが開く。

| 操作 | 内容 |
|---|---|
| スライダー | そのタブの音量を 0%〜500%（5% 刻み）で変更。100% が元の音量 |
| スライダーをダブルクリック | 100% に戻す |
| 🔊 / 🔇 ボタン | タブのミュート切替（Firefox 標準のタブミュートと同じ） |
| 「音が出ているタブ」一覧 | 再生中・ミュート中・音量が 100% 以外のタブを表示。その場で音量・ミュートを操作できる |
| 一覧のタイトルをクリック | そのタブ（別ウィンドウならそのウィンドウ）へ切り替え |

- ツールバーアイコンのバッジに、そのタブの音量（%）が表示される（100% のときは非表示）。
- 音量はタブ単位で保持され、同じタブ内でのリロード・ページ遷移・戻る/進むでも維持される。タブを閉じると破棄される。
- 「⚠ 一部の音声は CORS 制限のため 100% までしか上がりません」と表示された場合は、そのタブに 100% 超にできない音声がある（下記「制限事項」参照）。
- 「すべてのサイトへのアクセスが許可されていません」と表示された場合は「アクセスを許可する」を押す（または about:addons → Tab Volume → 権限 で許可）。

## 仕組み

| 対象 | 方式 | 範囲 |
|---|---|---|
| `<video>` / `<audio>`（同一オリジン、blob:/data:、CORS 許可済み） | `createMediaElementSource` → `GainNode` | 0〜500% |
| CORS なしのクロスオリジン音源（リダイレクト含む） | `element.volume` を「ページの設定値 × 倍率」に | 0〜100% |
| ページ自身の Web Audio（ゲーム等） | `destination` への接続を横取りしてマスター `GainNode` を挟む | 0〜500% |

- `element.volume` はページから見ると元の値のままになるよう仮想化しているので、サイト自身の音量 UI と共存できる。
- 後から追加される要素は MutationObserver、Shadow DOM（closed 含む）は `attachShadow` のフック、DOM 外の `new Audio()` は `play()` のフックで検出する。iframe 内も対象（`all_frames`）。

### ファイル構成

```
manifest.json
background.js        タブごとの音量の保存（storage.session）、バッジ、メッセージ中継
content/engine.js    MAIN world: 音量制御の本体
content/bridge.js    ISOLATED world: background ⇄ engine の中継
popup/               ポップアップ UI
icons/icon.svg
test/                動作確認用のローカルサーバーとテストページ（.xpi には含めない）
web-ext-config.mjs   web-ext の設定（.xpi から除外するファイル）
```

## 制限事項

- CORS ヘッダーのないクロスオリジン音源は 100% より大きくできない（Web Audio に接続すると無音になるため、意図的に接続しない）。
- 自動再生で始まった動画は、ページを一度クリックするまで 100% 超が効かない（AudioContext の自動再生制限。100% 以下は効く）。
- Web Audio 接続後に要素の音源が CORS なしのクロスオリジンに切り替わると無音になる可能性がある。音量を 100% に戻してページを再読み込みすれば直る。
- AudioWorklet などで `destination` を通さずに出力するサイトは対象外。
- `about:` ページや addons.mozilla.org など、拡張機能が動作しないページでは音量変更不可（ミュートは可能）。

## 開発

[web-ext](https://github.com/mozilla/web-ext) を使う（Node.js が必要）。

```powershell
npm install -g web-ext
```

> PowerShell で「このシステムではスクリプトの実行が無効になっているため…web-ext.ps1 を読み込むことができません」と出る場合は、`web-ext` の代わりに `web-ext.cmd` と打つ（例: `web-ext.cmd sign --channel=unlisted`）。以下の手順の `web-ext` もすべて同様。

### 一時的に読み込んで試す

```powershell
web-ext run --start-url https://www.youtube.com/
```

ファイルを保存すると自動で再読み込みされる。

### テストページ

CORS・リダイレクト・iframe・Shadow DOM・`new Audio()`・Web Audio の各ケースを確認できる。

```powershell
node test/server.mjs
```

別のターミナルで:

```powershell
web-ext run --start-url http://localhost:8765/
```

`http://localhost:8765/?engine` を通常のブラウザで開くと、拡張機能なしで engine.js 単体の動作を確認できる（ページ上部のスライダーで音量を変更）。

### lint

```powershell
web-ext lint
```

Firefox for Android の最小バージョンに関する警告が 1 件出るが、デスクトップ専用なので無視してよい。

## 署名してインストールする（unlisted）

通常版の Firefox には署名済みの拡張機能しかインストールできない。AMO の unlisted（非公開）署名を使えば、一般公開せずに自分用の署名済み .xpi を作れる。

### 1. AMO の API キーを取得する

1. https://addons.mozilla.org/ に Mozilla アカウントでログインする。
2. https://addons.mozilla.org/ja/developers/addon/api/key/ を開く（初回は開発者契約への同意を求められる）。
3. 「新しい認証情報を生成」を押し、**JWT 発行者**（`user:12345678:123` の形式）と **JWT シークレット**を控える。

> API キーはパスワードと同じ扱い。リポジトリにコミットしたり、他人に見せたりしないこと。

### 2. 署名する

PowerShell で、API キーを環境変数に設定してから署名する（設定はそのウィンドウを閉じると消える）。

```powershell
$env:WEB_EXT_API_KEY = "user:12345678:123"
$env:WEB_EXT_API_SECRET = "（JWT シークレット）"
web-ext sign --channel=unlisted
```

- 自動審査が通ると、署名済みの `.xpi` が `web-ext-artifacts/` フォルダーにダウンロードされる（通常は数分）。
- 待ち時間内に終わらなかった場合は、後で [Developer Hub](https://addons.mozilla.org/ja/developers/addons) の「Tab Volume」→ バージョン一覧から署名済みファイルをダウンロードできる。

### 3. インストールする

1. 通常版 Firefox で `about:addons` を開く。
2. 歯車アイコン → 「ファイルからアドオンをインストール...」→ `web-ext-artifacts/` 内の `.xpi` を選ぶ（.xpi を Firefox のウィンドウにドラッグ＆ドロップしてもよい）。
3. 確認ダイアログで「追加」を押す。
4. about:addons → Tab Volume → 「権限」タブで「すべてのウェブサイトのデータへのアクセス」が許可されていることを確認する。
5. Firefox を再起動し、ツールバーにアイコンがあり音量変更が効くことを確認する。

ツールバーにアイコンが見えない場合は、拡張機能ボタン（パズルのアイコン）→ Tab Volume の歯車 →「ツールバーにピン留め」。

### 更新するとき

AMO は同じバージョン番号を 2 回署名できないので、`manifest.json` の `version` を上げて（例: `1.0.0` → `1.0.1`）から再度 `web-ext sign --channel=unlisted` を実行し、新しい `.xpi` を同じ手順でインストールする（上書き更新され、設定は引き継がれる）。
