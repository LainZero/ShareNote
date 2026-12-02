# ShareNote 設計書（実装前レビュー版）

対象：開発要件「Microsoft OneNote相当のデジタルノートアプリ」
状態：**実装済み**（2026-11-25）。設計から変わった点：
- §10 の②について：「読み直してから書く」だけでは、2 台のインスタンスが同時に更新すると片方の更新が失われることがテストで判明した。そのため、保存先に置く排他ロックファイル（`.locks/mutex-*.lock`、O_EXCL での作成）で、ページの保存と構造ファイルの更新を直列化するようにした。
- §10 の競合時の UI について：「並べて比較」「どちらかを採用」の画面は実装していない。競合コピーを独立したページとして残し、通知から元のページを開けるようにした。
- 実装に関する制約は [LIMITATIONS.md](LIMITATIONS.md)、テストの結果は [TESTING.md](TESTING.md) を参照。

作成日：2026-11-25

---

## 0. 現状確認と前提

| 項目 | 確認結果 | 対応 |
|---|---|---|
| 作業フォルダー `D:\ClaudeSandBox\ShareNote` | 空 | 新規作成 |
| Node.js / npm | Node.js v26.13.1 / npm 11.20.0（nvm 管理: `%LOCALAPPDATA%\Author Software\nvm\.nodejs`） | 追加インストール不要（Electron は自身の Node.js を同梱するため、ここでのバージョンはビルドツール用） |
| git | 未インストール | 必須ではない。バージョン管理する場合はインストール推奨 |
| ネットワークドライブ | K:〜X:（`\\TRUENAS\…` 等の SMB）、Y:/Z:（IP 指定 UNC）を確認 | 結合テストの保存先として使用可能（テスト専用フォルダーを作って使用） |

**開発時と実行時のネットワークの区別**：npm パッケージの取得（開発・ビルド時）にはインターネット接続が必要。完成したアプリの実行時には一切の外部通信を行わない。要件の「インターネット接続を必須としない」は実行時の要件と解釈する。

---

## 1. アーキテクチャ

```
┌──────────────────────────── Electron アプリ ────────────────────────────┐
│ Renderer Process（sandbox, contextIsolation, nodeIntegration=false）    │
│   UI層: React コンポーネント（ナビゲーション / キャンバス / ツールバー） │
│   状態層: ストア（開いているページ、Undo/Redo、保存状態の表示）          │
│   ※ Node.js API 不可。window.shareNote（preload 公開 API）のみ使用       │
├───────────────────────── Preload（contextBridge）────────────────────────┤
│   型付きの最小 API だけを公開。ipcRenderer そのものは公開しない          │
├──────────────────────────── Main Process ───────────────────────────────┤
│   IPC ルーター + 入力検証（zod スキーマ）                                │
│   ├ NotebookService   ノートブック/セクション/ページの CRUD・並べ替え    │
│   ├ StorageEngine     アトミック書き込み・検証・リトライ                 │
│   ├ Journal           ローカル退避（未保存データの永続バッファ）         │
│   ├ LockManager       ロックファイル・ハートビート・競合検出             │
│   ├ ConnectivityMonitor 保存先の到達性監視                              │
│   ├ SearchIndex       ローカル全文検索インデックス（MiniSearch）         │
│   ├ BackupService     バックアップ・世代管理・復元                       │
│   └ AssetService      画像/添付ファイルの格納・安全な配信                │
└────────────────────────────────────────────────────────────────────────┘
         │ fs（Node.js）                         │ fs
   ローカルドライブ / ドライブレター / UNC     %APPDATA%\ShareNote（ジャーナル・設定・索引キャッシュ）
```

- **データ管理ロジックはすべて Main Process 側**のサービス群に置き、UI から分離する。各サービスは Electron に依存しない純粋な TypeScript モジュールとし、単体テスト可能にする（Electron 依存は IPC 層とアプリ起動部のみ）。
- Renderer はページ編集中の状態を保持し、変更を「ページ単位のスナップショット」として Main に送る。Main が保存の成否・競合を判断する。

## 2. 使用技術・プログラミング言語

| 用途 | 技術 | 備考 |
|---|---|---|
| 言語 | TypeScript（Main / Preload / Renderer 共通） | 型定義でデータ構造を厳密化 |
| デスクトップ GUI | Electron（最新安定版） | 置き換え禁止要件に従う |
| ビルド | electron-vite（Vite + esbuild） | 開発時ホットリロード |
| UI | React 18 + CSS Modules | 依存はすべてバンドル。CDN 不使用 |
| リッチテキスト | TipTap（ProseMirror）をテキストコンテナーごとに埋め込み | 太字/斜体/下線/色/フォント/サイズ/箇条書き/番号/チェックリスト/リンク |
| 手書き | Pointer Events + SVG パス（perfect-freehand で筆圧対応） | ペン・蛍光ペン・消しゴム |
| 入力検証 | zod | IPC の全引数を検証 |
| 検索 | MiniSearch（日本語用に N-gram トークナイザー） | ローカルのみ |
| アーカイブ | yazl / yauzl（ZIP） | バックアップ・エクスポート |
| テスト | Vitest（単体・結合）、Playwright `_electron`（E2E） | |
| パッケージング | electron-builder（NSIS インストーラー + ポータブル, x64） | 自動更新は組み込まない。容量削減のため、UI 言語ファイルは日本語・英語（`ja`, `en-US`）のみ同梱し、`node_modules` とソースマップは同梱しない（Main / Preload は esbuild、Renderer は Vite で依存ライブラリごと 1 ファイルにまとめているため、実行時に `node_modules` は不要。そのため依存パッケージはすべて `devDependencies` に置く） |

クラウド SDK・認証ライブラリ・解析/テレメトリーライブラリは導入しない。

## 3. Electron の構成

```
src/
  main/
    index.ts            アプリ起動、BrowserWindow 生成、セキュリティ設定
    ipc/                IPC ハンドラー（チャネルごと）＋ zod スキーマ
    services/           NotebookService, StorageEngine, Journal, LockManager, ...
    security.ts         ナビゲーション制限・権限ハンドラー・CSP
  preload/
    index.ts            contextBridge.exposeInMainWorld('shareNote', api)
  shared/
    types.ts            データ構造の型（Main/Renderer 共有）
    ipc-contract.ts     チャネル名と引数/戻り値の型
  renderer/
    index.html
    src/                React アプリ
tests/
  unit/ integration/ e2e/
```

**BrowserWindow 設定（緩和しない）**

```ts
webPreferences: {
  preload, contextIsolation: true, nodeIntegration: false,
  sandbox: true, webSecurity: true, spellcheck: false,
  webviewTag: false, allowRunningInsecureContent: false,
}
```

**その他のセキュリティ措置**

- CSP：`default-src 'self'; img-src 'self' sn-asset: data: blob:; script-src 'self'; object-src 'none'; connect-src 'self'`（外部オリジン不可）
- `will-navigate` / `will-redirect` で app 外への遷移を拒否、`setWindowOpenHandler` は常に `deny`。外部 URL リンクは確認ダイアログ後に `shell.openExternal`（http/https のみ許可）。
- `session.setPermissionRequestHandler` で全権限要求を拒否（カメラ・位置情報等）。
- `webRequest.onBeforeRequest` で `file:`/`sn-asset:`/開発サーバー以外へのリクエストを遮断（外部通信の最終防壁）。
- 画像・添付は独自プロトコル `sn-asset://<notebookId>/<assetFile>` で配信。Main 側でパスを正規化し、ノートブックの `assets` 配下以外は拒否（パストラバーサル対策）。
- スペルチェック無効化：Electron 既定ではスペルチェック辞書を Google の CDN からダウンロードするため、`spellcheck: false` かつ `setSpellCheckerDictionaryDownloadURL` を無効な localhost に設定。
- `crashReporter` は起動しない。`autoUpdater` は使用しない。
- Electron Fuses で `RunAsNode` / `EnableNodeCliInspectArguments` を無効化（パッケージ時）。

## 4. Main / Renderer / Preload の役割

| プロセス | 責務 | してはいけないこと |
|---|---|---|
| **Main** | ファイル I/O、保存・ジャーナル・ロック・競合判定、検索索引、バックアップ、ダイアログ（フォルダー選択）、添付ファイルを開く、接続監視、IPC 入力検証 | UI 描画ロジックを持たない |
| **Preload** | `contextBridge` で型付き API（例：`notebook.open(path)`, `page.save(snapshot)`, `search.query(q)`, `events.onSaveStatus(cb)`）だけを公開。引数を構造化クローン可能な値に限定 | `ipcRenderer`・`fs`・`require` を公開しない |
| **Renderer** | 画面表示、キャンバス編集、Undo/Redo、ユーザー操作の受付、保存状態・接続状態の表示 | Node.js API を使わない。ファイルパスを直接扱わない（ID で指定） |

IPC は `invoke/handle`（要求応答）と、Main → Renderer の通知（保存状態・接続状態・競合・外部変更検知）のみ。チャネル一覧は `shared/ipc-contract.ts` に集約し、それ以外は登録しない。

## 5. UI 構成

```
┌────────────────────────────────────────────────────────────────────────┐
│ [ノートブック▼]  検索[            ] (範囲: 全体/セクション/ページ)  ●保存済み ●接続中 │
├────────────────────────────────────────────────────────────────────────┤
│ 編集ツールバー: Undo Redo | フォント サイズ 色 B I U | ・ 1. ☑ | 表 画像 添付 リンク | ペン 蛍光 消しゴム 選択 | タグ │
├──────────┬────────────┬───────────────────────────────────────────────┤
│ セクション │ ページ一覧   │ ページ編集キャンバス（無限スクロール・自由配置）        │
│ 一覧      │ （階層表示  │  ┌テキスト┐   ┌表────┐                          │
│ (色タブ) │  サブページ │  └───────┘   └──────┘   [画像]  📎file.pdf        │
│ D&D 並替 │  D&D 並替)  │        ～～手書き～～                               │
└──────────┴────────────┴───────────────────────────────────────────────┘
```

- ノートブック選択：ドロップダウン＋「新規」「開く（既存フォルダー）」「閉じる」「名前変更」「削除」「保存場所を表示（エクスプローラーで開く）」。
- セクション一覧：作成・名前変更・削除・ドラッグ並べ替え。
- ページ一覧：作成・名前変更・削除・複製・ドラッグ並べ替え・インデントでサブページ化・「別のセクションへ移動」。
- キャンバス：クリックした位置にテキストコンテナー作成。各オブジェクトに選択枠・移動ハンドル・リサイズハンドル。右クリックで「前面へ/背面へ」「削除」「タグ」。
- ステータス：保存状態（保存済み / 保存中 / 未保存（再試行 n 回目）/ 保存失敗 / 競合）、接続状態（接続中 / 応答遅延 / 切断・オフライン / 読み取り専用）。失敗時はクリックで詳細（エラーコード・パス・推奨対処）と「再試行」「別の場所に保存」「ローカル退避データを開く」を提示。

## 6. データ構造

すべて JSON。各ファイルに `schemaVersion` を持たせ将来のマイグレーションに備える。ID は UUID v4。

```ts
interface NotebookManifest {          // notebook.json
  schemaVersion: 1;
  id: string; name: string;
  createdAt: string; updatedAt: string;
  sectionOrder: string[];             // セクション ID の並び
  tagDefinitions: TagDef[];           // タグの種類管理
  rev: number;                        // 楽観的排他用リビジョン
}
interface TagDef { id: string; name: string; color: string; icon?: string; }

interface SectionManifest {           // sections/<sectionId>/section.json
  schemaVersion: 1;
  id: string; name: string; color: string;
  pages: PageNode[];                  // 並び順とサブページ階層
  rev: number;
}
interface PageNode { id: string; title: string; children: PageNode[]; }

interface Page {                       // sections/<sectionId>/pages/<pageId>.json
  schemaVersion: 1;
  id: string; title: string;
  createdAt: string; updatedAt: string; updatedBy: string; // ユーザー名@PC名
  rev: number; contentHash: string;   // 競合検出用
  objects: CanvasObject[];            // z 順は zIndex で管理
}

type CanvasObject =
  | TextObject | TableObject | ImageObject | AttachmentObject | InkObject;

interface BaseObject {
  id: string; type: string;
  x: number; y: number; width: number; height: number; zIndex: number;
  tags: string[];                     // TagDef.id
}
interface TextObject  extends BaseObject { type: 'text';  doc: ProseMirrorJSON; } // チェックリスト・ページリンクを含む
interface TableObject extends BaseObject { type: 'table'; colWidths: number[]; rows: { cells: ProseMirrorJSON[] }[]; }
interface ImageObject extends BaseObject { type: 'image'; assetId: string; alt?: string; }
interface AttachmentObject extends BaseObject { type: 'attachment'; assetId: string; fileName: string; size: number; }
interface InkObject   extends BaseObject { type: 'ink'; tool: 'pen'|'highlighter';
  color: string; strokeWidth: number; strokes: { points: [number, number, number][] }[]; } // x,y,筆圧
```

- ページリンクは TipTap のリンクマークで `href = "sharenote://page/<notebookId>/<pageId>"` として保存し、Renderer 内で解釈（OS へのプロトコル登録はしない）。
- 資産（画像・添付）はハッシュ名で格納し、ページからは `assetId` で参照。参照されなくなった資産はバックアップ時に整理（即時削除はしない＝Undo 対応）。

## 7. データ保存方式

### 7.1 保存先フォルダー構成（ユーザーがエクスプローラーで直接確認可能）

```
<保存先>\<ノートブック名>.sharenote\
  notebook.json
  sections\
    <sectionId>\
      section.json
      pages\
        <pageId>.json
        <pageId>.json.prev          ← 直前の世代（1 世代）
  assets\
    <sha256>.<ext>                  ← 画像・添付（内容アドレス方式・不変）
  .locks\
    session-<instanceId>.json       ← 開いているインスタンス（ハートビート）
    page-<pageId>.json              ← ページ編集リース
  .conflicts\                       ← 競合時に退避した版
  README.txt                        ← フォーマット説明
```

ページ単位でファイルを分けることで、①1 回の保存量を小さくしネットワーク上の失敗リスクを下げる、②競合の範囲をページ単位に限定する。

アプリ固有データ（保存先には置かないもの）：アプリの設定（テーマ・タスクトレイ収納）は exe と同じフォルダーの `settings.json`（書き込めなければ `%APPDATA%\ShareNote\settings.json`）。`%APPDATA%\ShareNote\` には開いているノートブック一覧・バックアップ設定（`workspace.json`）、ジャーナル、検索索引キャッシュ、ログ。

### 7.2 アトミック書き込み手順（StorageEngine.writeFileSafe）

1. 内容を直列化し SHA-256 を計算。
2. **先にローカルジャーナルへ書き込み**（`%APPDATA%\ShareNote\journal\<notebookId>\<pageId>.json`、同様にアトミック）。この時点でアプリが落ちても編集は失われない。
3. 保存先に一時ファイル `<name>.tmp-<instanceId>` を作成して書き込み、`fsync`（FlushFileBuffers）してクローズ。
4. 一時ファイルを読み戻してハッシュを照合（**保存結果の検証**）。
5. 既存ファイルを `<name>.prev` にコピー（ページのみ）。
6. `rename(tmp, target)`（Windows では `MoveFileEx(REPLACE_EXISTING)`）で置き換え。元ファイルは最後まで破壊されない。
7. 成功したらジャーナルの該当エントリを削除し、Renderer に「保存済み」を通知。

失敗時：一時ファイルを削除（できなければ放置し次回起動時に掃除）、ジャーナルは保持、状態を「保存失敗」にし、指数バックオフ（1s→2s→5s→15s→30s→60s 上限）で自動再試行。

### 7.3 自動保存タイミング

- 編集後 1.5 秒のアイドルでデバウンス保存。連続編集中も最大 10 秒ごとに強制保存。
- ページ切り替え・ウィンドウ非アクティブ化・アプリ終了時に即時保存。
- 終了時に未保存/保存失敗のページがある場合は終了前に確認ダイアログ（ジャーナルには必ず残るので「後で再試行」も選択可）。
- 起動時にジャーナルに残ったデータがあれば復旧ダイアログを表示（「保存先へ書き戻す」「競合コピーとして保存」「破棄（明示的確認）」）。

### 7.4 エクスポート / インポート

- ノートブック全体：`.sharenote.zip`（フォルダー構成そのままを ZIP 化＋マニフェスト）。インポート時は ID を再採番するか選択。
- ページ単位：HTML（画像埋め込み）および JSON。

## 8. ネットワークドライブ対応方式

- 保存先指定はフォルダー選択ダイアログ、またはパス直接入力（`Z:\Notes`、`\\NAS\Documents\Notes` の両方）。パスは `path.win32` で正規化し、UNC は `\\server\share\...` 形式で保持（ドライブレター割当は他 PC で異なるため、可能ならドライブレターを UNC に解決した値も併記して保存）。
- 長いパス：Node.js は内部で `\\?\` 拡張パスを扱えるが、念のためパス長 240 文字超を警告。
- ファイル名に使えない文字・予約名（CON, PRN 等）・末尾ピリオド/空白はノートブック名からフォルダー名を生成する際にサニタイズ（ID ベースのファイル名なので影響は最小）。
- 書き込みは 7.2 の手順を共通で使用（ローカル／ネットワークで同じコード）。
- タイムアウト：Node.js の fs 呼び出しは SMB の応答待ちで長時間ブロックされることがあるため、すべての I/O を `Promise.race` によるタイムアウト（既定 15 秒）付きで実行し、UI を固めない（libuv スレッドプールを `UV_THREADPOOL_SIZE` で拡大）。
- 外部変更検知：SMB 上の `fs.watch` は信頼性が低いため、開いているページ・セクションの `mtime` と `rev` を 5 秒間隔でポーリング。
- 強制同期（Shift+F9 / `notebooks:sync` → `NotebookService.syncNow`）：①Renderer が編集中のページを保存 → ②保存先の到達性と書き込み可否をその場で確認 → ③構造（notebook.json / section.json）を再読込 → ④ジャーナル内の全ページを、再試行のバックオフを待たずに書き込み（競合時は通常どおり競合コピー）→ ⑤Renderer が開いているページの変更を確認。結果（接続状態・書き込み件数・競合件数・残件数）を通知する。
- エラー分類（エラーコード → 状態/表示）：

| エラー | 想定原因 | 動作 |
|---|---|---|
| `ENOENT`（共有ルート）, `ENOTCONN`, `EHOSTUNREACH`, `ETIMEDOUT`, タイムアウト | 切断・NAS 停止・不安定 | オフライン状態へ遷移（§9） |
| `EACCES` / `EPERM`（書き込み時） | 権限変更・読み取り専用化 | 読み取り専用モード、ジャーナル保持、通知 |
| `ENOSPC` | 空き容量不足 | 保存失敗表示、ジャーナル保持、「別の場所に保存」提示 |
| `EBUSY` / `EPERM`（rename 時） | 他プロセス（ウイルス対策・インデクサー・他クライアント）が使用中 | 短い間隔（100ms〜2s）で数回再試行後、通常の再試行キューへ |
| ハッシュ不一致 | 書き込み破損 | 一時ファイル破棄・再試行、元ファイルは不変 |

## 9. ネットワーク切断時の処理

**方針（決定）：オフライン編集は実装しない。切断中はノートブックを読み取り専用にし、明確に通知する。**（要件 8.5 の後段に該当）

- ConnectivityMonitor が保存先ルートに対して軽量な `stat` を 5 秒ごとに実行し、状態を「接続中 / 切断（読み取り専用）」で表示。保存処理での I/O エラー（切断系）でも即座に切断状態へ遷移する。
- 切断を検知した時点で：
  - そのノートブックのすべての編集操作（ページ内容の編集・構造変更）を禁止し、ツールバーとキャンバスを読み取り専用にする。
  - 画面上部に「保存先 <パス> に接続できません。読み取り専用モードです」のバナーを表示。
  - 切断直前の未保存の編集はローカルジャーナルに保持されている（7.2 の手順 2）。これは破棄しない。
- 再接続時：
  - ジャーナルに残った未保存の編集を、§10 のリビジョン検査付きで自動的に書き戻す（他者更新済みなら競合コピーとして保存）。
  - 書き戻しが完了したら編集を再び許可する。
- 書き込み途中の切断：7.2 の手順により元ファイルは不変。一時ファイルは再接続後に掃除。
- 権限変更（EACCES/EPERM）も同様に読み取り専用モードとして扱う。

## 10. 同時アクセス・競合対策

二段構えとする：**①ロック（事前の回避）＋②楽観的リビジョン検査（事後の確実な検出）**。SMB 上のロックファイルは助言的（強制力なし）であり、NAS とクライアントの時計ずれもあるため、②を最終防壁とする。

### ① ロック／リース
- ノートブックを開くと `.locks/session-<instanceId>.json`（ユーザー名、PC 名、PID、開始時刻、ハートビートカウンター）を作成し、15 秒ごとに更新。他インスタンスが開いていれば「〇〇さん（PC名）も開いています」と表示。
- ページを編集開始すると `.locks/page-<pageId>.json` を排他作成（`wx` フラグ）。既に他者のリースがあれば「〇〇さんが編集中」を表示し、**閲覧モードで開く**（強制的に編集する選択肢あり＝その場合は②で保護）。
- 失効判定：ハートビートカウンターが 60 秒間（自分の時計で計測）変化しなければ失効とみなす（相手の時計に依存しない）。
- 同一 PC 内の多重起動は `app.requestSingleInstanceLock()` で抑止。

### ② 楽観的リビジョン検査
- 保存時、書き込み直前に保存先の現行ファイルの `rev`・`contentHash` を読み、自分の基準 `rev` と一致する場合のみ `rev+1` で保存。
- 不一致の場合は **上書きしない**：
  1. 自分の版を `.conflicts/<pageId>-<user>-<日時>.json` に保存し、さらにセクション内に「<ページ名>（競合コピー - ユーザー名 日時）」として独立ページを作成。
  2. 画面に競合通知。「相手の版を表示」「自分の版を表示」「並べて比較」「どちらかを採用（もう一方は競合コピーとして残る）」を提供。
  3. どちらの編集も無条件には破棄しない。
- 構造ファイル（`notebook.json`, `section.json`）は小さいため、同じ rev 検査に加えて**操作単位の再適用**（最新を読み直してから自分の操作＝「ページ追加」等を適用して保存）で自動解決する。ページの二重削除などは無害化。
- 外部変更検知（§8 のポーリング）で、編集していないページが他者に更新された場合は自動で再読み込み。編集中なら「他者が更新しました」と通知。

**限界**：OneNote のような同一ページのリアルタイム共同編集（文字単位のマージ）はサーバーなしでは実現しない。本アプリは「検出・通知・両版保持」までを提供する（§14 制約参照）。

## 11. バックアップ・復旧方式

- バックアップ先：ユーザー指定（ローカル／ドライブレター／UNC）。保存先と同一ドライブの場合は警告。
- 形式：`<バックアップ先>\<ノートブック名>\<ノートブック名>_<yyyyMMdd-HHmmss>.sharenote.zip`。ZIP 内に `backup-manifest.json`（全ファイルのパス・SHA-256・ノートブック rev・作成者・アプリバージョン）。
- 整合性確保：
  1. バックアップ開始時に全構造ファイルと各ページを読み込み、`rev` を記録。
  2. 読み取り中に rev が変化したファイルは再読込（最大 3 回）。それでも変化する場合は警告付きで完了。
  3. ZIP を `.tmp` で書き込み → 読み戻してマニフェストのハッシュ検証 → リネームで確定。
  4. 自分の未保存データ（ジャーナル）がある場合は先に保存を試み、未保存がある旨をマニフェストに記録。
- 手動バックアップ：メニューから即時実行。
- 自動バックアップ：アプリ起動中、設定間隔（既定 60 分、変更がある場合のみ）＋アプリ終了時（任意）。
- 世代管理：保持数（既定 30）と保持期間を設定。超過分は古い順に削除（削除前に新しい世代の検証成功を確認）。
- 復元：バックアップ一覧（日時・サイズ・ページ数・検証結果）から選択し、
  - 「新しいノートブックとして別の場所に復元」（既定・安全）
  - 「既存ノートブックを置き換え」（実行前に現状の自動バックアップを取得。他インスタンスが開いている場合は不可）
  - 「特定ページのみ復元」（現在のノートブックに「（復元）」ページとして追加）
- ページ単位の簡易復旧：`<pageId>.json.prev`（直前世代）からの復元。

## 12. 実装順序

| フェーズ | 内容 | 完了確認 |
|---|---|---|
| 0 | 環境構築（Node.js LTS、electron-vite 雛形、TypeScript、ESLint、Vitest、セキュリティ設定、CSP） | 空ウィンドウ起動、セキュリティ設定テスト |
| 1 | データ層：型定義、StorageEngine（アトミック書き込み・検証・リトライ）、Journal、エラー分類 | 単体テスト＋障害注入テスト |
| 2 | NotebookService：ノートブック/セクション/ページの CRUD・並べ替え・サブページ・移動・複製、IPC＋zod | 単体・結合テスト（ローカル・UNC） |
| 3 | UI 骨格：3 ペイン、ナビゲーション、保存状態・接続状態表示 | E2E：作成→再起動→表示 |
| 4 | キャンバス：テキストコンテナー（TipTap）、移動・リサイズ・重なり（z 順）、Undo/Redo | E2E |
| 5 | 表・画像・添付（sn-asset プロトコル、添付を開く） | E2E |
| 6 | 手書き（ペン・蛍光ペン・消しゴム・選択移動） | E2E |
| 7 | タグ・チェックリスト・ページリンク | E2E |
| 8 | 検索（全体/セクション/ページ/タグ、結果から遷移）、索引の増分更新 | 単体＋E2E |
| 9 | ConnectivityMonitor、オフライン動作、LockManager、競合処理 UI | 障害注入＋2 インスタンス試験 |
| 10 | バックアップ・世代管理・復元、エクスポート/インポート | 結合テスト（UNC 先含む） |
| 12 | パッケージング（NSIS/ポータブル）、外部通信ゼロの検証、既知の制約文書化 | 完成条件チェックリスト |

## 13. 各機能のテスト方法

| 対象 | 方法 |
|---|---|
| アトミック保存 | Vitest。fs をラップした FaultyFs で「書き込み途中の例外」「rename 失敗」「ハッシュ不一致」「ENOSPC」「EACCES」「EBUSY」を注入し、元ファイル不変・ジャーナル保持・再試行成功を検証 |
| プロセス強制終了 | 子プロセスで保存ループ中に `kill` → 再起動後に全ファイルがパース可能か・ジャーナルから復旧できるかを 100 回反復 |
| CRUD・階層・並べ替え・移動・複製 | Vitest（サービス層）＋ Playwright E2E（UI 操作→アプリ再起動→状態保持） |
| キャンバス各オブジェクト | Playwright で作成・移動・リサイズ・削除・Undo/Redo → 保存ファイルの JSON を検証 |
| ネットワークドライブ | 実 NAS 上のテスト専用フォルダー（例：`Z:\ShareNoteTest`、`\\192.168.0.119\Public\ShareNoteTest`）を対象に結合テストを、ドライブレター指定と UNC 指定の両方で実行 |
| 切断 | ①テスト用に `subst`/`net use` で割り当てたドライブを保存中に削除、②FaultyFs でタイムアウト注入、③手動試験：NAS のネットワーク切断・アダプター無効化 → 表示・ジャーナル・再接続後の書き戻しを確認 |
| 権限変更・容量不足 | 読み取り専用属性フォルダー／ACL 変更で EACCES、容量の小さい VHD をマウントして ENOSPC を再現 |
| 同時アクセス | 別 `userData` で 2 インスタンスを起動し同一ノートブックを編集 → ロック表示、強制編集時の競合コピー生成、両版保持を検証 |
| 検索 | 索引の単体テスト（日本語 N-gram・タグ・範囲指定）、E2E で結果クリック→ページ表示 |
| バックアップ・復元 | 作成→ZIP 検証→ノートブック改変→復元→内容比較（ハッシュ一致）、世代削除、UNC 先 |
| セキュリティ | E2E で `window.require`・`process` が未定義であること、外部 URL へのナビゲーション拒否、CSP 違反の検出、IPC への不正引数（パストラバーサル・型不正）が拒否されること |
| 外部通信ゼロ | `webRequest` の全リクエストをログし外部ホストがゼロであること、加えて Windows ファイアウォールで送信遮断した状態／ネットワーク切断状態で全機能の E2E が通ること |

---

## 14. 要件の欠落・矛盾・技術的制約

### 14.1 技術的制約（ネットワークドライブの安全性）

**ネットワークドライブ上ではローカル SSD と同等の安全性は保証できない。** 理由と対策：

| 制約 | 内容 | 対策 |
|---|---|---|
| rename の原子性 | SMB2/3 の置換リネームは通常原子的だが、NAS 実装（Samba 設定）や SMB1 では保証されない | 一時ファイル＋検証＋`.prev`＋ローカルジャーナルの多重保護。SMB1 は非推奨と明記 |
| fsync の保証 | クライアント／サーバー側の書き込みキャッシュ（oplock/lease、NAS の非同期書き込み）により、fsync 成功後でも NAS の電源断で失われ得る | 読み戻し検証、ジャーナルは書き込み確認後にのみ削除、`.prev` 世代、定期バックアップ |
| ロックの強制力 | ロックファイルは助言的。他のツールや旧バージョンは無視できる。NAS とクライアントの時計ずれ | 楽観的リビジョン検査を最終防壁、時計に依存しないハートビート |
| 変更通知 | SMB 上の `fs.watch` は不確実 | ポーリング（遅延最大 5 秒） |
| Windows オフライン ファイル（CSC） | 有効だと Windows が独自にキャッシュ・同期し、アプリの競合検出を迂回し得る | 保存先共有でのオフライン ファイル無効化を推奨（README に記載）、検出時に警告 |
| 長時間ブロック | SMB 切断時に fs 呼び出しが数十秒ブロック | タイムアウト付き I/O、UI 非ブロッキング |

### 14.2 要件の欠落・曖昧点（本設計での解釈）

1. **リアルタイム共同編集**：8.4 は「競合の検知・通知・両版保持」と解釈。OneNote 相当の同時共同編集（文字単位マージ）はサーバー不使用要件と両立が困難なため対象外。
2. **オフライン時の動作**：8.5 の選択肢のうち「オフライン編集を実装せず、切断中は変更を禁止して通知」を採用（§9）。
3. **タグの付与単位**：5.1「コンテンツにタグ」→ キャンバスオブジェクト単位（＋テキスト段落単位は将来拡張）。タグ定義はノートブック単位。
4. **ノートブックの削除**：ネットワーク上で即時削除は危険なため、確認ダイアログ＋（バックアップ設定があれば）削除前自動バックアップを行った上でフォルダーを削除。ごみ箱は SMB 共有上では使えないことが多い。
5. **添付ファイルを開く**：添付はノートブック内にコピーして管理。開く際は一時フォルダーへコピーして既定アプリで開く。実行形式（.exe .bat .ps1 .js .vbs .lnk 等）は警告ダイアログを表示。開いた先での変更はノートに自動反映されない（「更新を取り込む」操作を別途用意するかは要相談）。
6. **OCR**：実装しない（ユーザー決定）。画像内の文字は検索対象外。画像には任意の説明文（alt）を付けられ、これは検索対象とする。
7. **大きな添付ファイル**：上限未定義。100MB 超は警告（ネットワーク保存の失敗リスク増）とする。
8. **Undo/Redo の範囲**：ページ単位・メモリ上のみ（アプリ再起動で消える）。ノートブック構造操作の Undo は対象外（削除は確認ダイアログで代替）。
9. **未定義の機能**：OneNote ファイル（.one）の読み込み、印刷/PDF 出力、パスワード保護セクション、セクショングループ、手書き文字認識、数式は要件に無いため対象外（必要なら追加要件として扱う）。
10. **対象アーキテクチャ**：Windows 11 x64 を対象。arm64 ビルドは要望があれば追加。
11. **コード署名**：証明書がないため、インストーラー実行時に SmartScreen 警告が出る。
12. **開発時のインターネット**：npm からの依存取得に必要（実行時は不要）。

---

## 15. 実装開始前に確認したい事項

1. ~~Node.js LTS のインストール~~ → 導入済み（v26.13.1）を確認。
2. **オフライン時の方針** → 決定：(B) 切断中は完全読み取り専用。
3. **UI ライブラリ** → 決定：React。
4. **OCR** → 決定：実装しない（要件 6「可能であれば」の項目として対象外）。
