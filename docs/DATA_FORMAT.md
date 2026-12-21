# ShareNote データ形式（schemaVersion 1）

ノートブック 1 冊 = フォルダー 1 つ（`<名前>.sharenote`）。すべて UTF-8 の JSON で、エクスプローラーから直接確認できます。
ID はすべて UUID v4。ファイル名は ID ベースなので、名前の変更でファイル名は変わりません。

```
<名前>.sharenote\
  notebook.json                       ノートブック（名前・セクション順・タグ定義）
  notebook.json.prev                  直前の世代
  README.txt                          フォーマット説明
  sections\<sectionId>\section.json   セクション（名前・色・ページツリー）
  sections\<sectionId>\pages\<pageId>.json       ページ本体（キャンバス上のオブジェクト）
  sections\<sectionId>\pages\<pageId>.json.prev  直前の世代
  assets\<sha256>.<ext>               画像・添付ファイル（内容の SHA-256 名・不変）
  .locks\session-<instanceId>.json    ノートブックを開いているインスタンス（ハートビート）
  .locks\page-<pageId>.json           ページの編集リース
  .locks\mutex-*.lock                 構造変更・ページ保存中の排他ロック（数ミリ秒〜数百ミリ秒）
  .conflicts\<pageId>-<user>-<日時>-<hash>.json   競合時に退避した自分の版（ジャーナル形式）
```

## notebook.json

```json
{
  "schemaVersion": 1,
  "id": "uuid", "name": "会議メモ",
  "createdAt": "ISO8601", "updatedAt": "ISO8601",
  "sectionOrder": ["sectionId", "..."],
  "tagDefinitions": [{ "id": "uuid", "name": "重要", "color": "#e03131" }],
  "rev": 12
}
```

## section.json

```json
{
  "schemaVersion": 1, "id": "uuid", "name": "定例", "color": "#4f81bd",
  "pages": [{ "id": "uuid", "title": "第1回", "children": [{ "id": "uuid", "title": "補足", "children": [] }] }],
  "rev": 7
}
```

`pages` の並び順が表示順、`children` がサブページ。階層は最上位を 1 として 3 階層まで（作成・移動時に Main Process で検証）。

## ページ（pages/<pageId>.json）

```json
{
  "schemaVersion": 1, "id": "uuid", "title": "第1回",
  "createdAt": "ISO8601", "updatedAt": "ISO8601", "updatedBy": "user@PC",
  "rev": 5, "contentHash": "sha256(title+objects)",
  "objects": [ /* CanvasObject[] */ ]
}
```

共通プロパティ：`id, type, x, y, width, height, zIndex, tags[]`（座標は px、`zIndex` が重なり順、`tags` は tagDefinitions の id）。

| type | 追加プロパティ |
|---|---|
| `text` | `doc`: ProseMirror (TipTap) JSON。段落・見出し・箇条書き・番号付きリスト・チェックリスト（taskList/taskItem）・リンク（ページリンクは `sharenote://page/<nb>/<section>/<page>`）・書式マーク（bold/italic/underline/strike/textStyle{color,fontFamily,fontSize}）。`fontFamily` に游フォント（Yu Gothic / Yu Mincho / 游ゴシック / 游明朝）は使わない。古いページにあれば読み込み時に `'Meiryo'` へ置き換え、次にそのページを保存したときにファイルにも反映する |
| `table` | `colWidths: number[]`, `rows: string[][]` |
| `image` | `assetId`（assets 内のファイル名）, `alt` |
| `attachment` | `assetId`, `fileName`, `size` |
| `ink` | `tool: pen/highlighter`, `color`, `strokeWidth`, `vbWidth/vbHeight`（描画時の座標系）, `strokes: [{ points: [[x, y, 筆圧], ...] }]` |

## リビジョン（rev）

- 書き込みのたびに `rev` が 1 増えます。保存時には、保存先の現在の `rev` と、編集を開始した時点の `rev` を比較します。一致しない場合は上書きせず、競合コピーを作ります。
- ページの保存と構造ファイル（notebook.json / section.json）の更新は、`.locks\mutex-*.lock` の排他作成（O_EXCL）で直列化します。

## アプリの設定（ShareNote.exe と同じフォルダーの settings.json）

ノートブックに依存しないアプリ全体の設定です。手で編集してもかまいません（ShareNote の終了中に編集してください）。

```json
{
 "theme": "system",
 "minimizeToTray": true
}
```

| キー | 値 |
|---|---|
| `theme` | `"system"`（Windows の設定に連動）/ `"light"` / `"dark"` |
| `minimizeToTray` | `true` / `false`（最小化時にタスクトレイへ収納） |

- 置き場所：インストール版はインストール先フォルダー（既定は `%LOCALAPPDATA%\Programs\ShareNote`）、ポータブル版は `ShareNote 1.0.2.exe` を置いたフォルダー。開発時（`npm start`）は `%APPDATA%\ShareNote`。
- 初回起動時に既定値で作成します。不正な値は既定値として扱います。JSON として壊れている場合は既定値で起動し、次に設定を変えるまでファイルは書き換えません。
- exe のフォルダーに書き込めない場合（Program Files にインストールした場合など）は、`%APPDATA%\ShareNote\settings.json` に保存します。実際に使っているファイルは「ShareNote について」に表示されます。
- 旧版の `%APPDATA%\ShareNote\settings.json`（ノートブック一覧などと一緒に保存していた形式）は、初回起動時に `workspace.json` とこのファイルに分けて移行し、元のファイルは `settings.json.migrated` に名前を変えます。

## ローカルに置かれるデータ（%APPDATA%\ShareNote）

| パス | 内容 |
|---|---|
| `workspace.json` | 開いているノートブックの一覧、ノートブックごとのバックアップ設定（ノートブックに関する利用者ごとの情報なので、exe 側には置かない） |
| `journal\<notebookId>\<pageId>.json` | 保存先へまだ書き込めていない編集（ローカル退避データ）。保存先への書き込みと検証が済んだ時点で削除 |
| `index\<notebookId>.json` | 検索インデックスのキャッシュ |
| `logs\app.log` | ログ（外部送信なし） |

## バックアップ / エクスポート形式（*.sharenote.zip）

```
backup-manifest.json   { format:"sharenote-backup", version:1, notebookId, notebookName, createdAt, createdBy, pageCount, files:[{path, sha256, size}], warnings }
notebook/...           ノートブックフォルダーの内容（.locks, *.prev, 一時ファイルを除く）
```
