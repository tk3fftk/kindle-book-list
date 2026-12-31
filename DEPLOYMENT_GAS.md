# 🚀 clasp を使用した Google Apps Script (kindle_book_from_gmail.js) のデプロイ手順

`clasp` (Command Line Apps Script Projects) を利用して、ローカル環境から `kindle_book_from_gmail.js` を Google Apps Script (GAS) にデプロイする手順です。

---

## 1. 事前準備 (Google Apps Script API の有効化)

初回のみ、Google アカウントで Apps Script API をオンにする必要があります。

1. [Google Apps Script ユーザー設定](https://script.google.com/home/usersettings) にアクセスします。
2. **Google Apps Script API** の項目を **「オン (ON)」** に変更します。

---

## 2. 依存パッケージのインストール

プロジェクトルート配下で以下を実行し、`@google/clasp` をインストールします。

```bash
npm install
```

> 💡 グローバルに clasp をインストールして使用する場合は `npm install -g @google/clasp` を実行してください。

---

## 3. Google アカウントへのログイン

`clasp` で Google アカウントにログインします。

```bash
npm run login
# または
npx clasp login
```

実行するとブラウザが開き、Google アカウントの認証画面が表示されます。アクセスを許可して認証を完了してください。

---

## 4. GAS プロジェクトの作成・連携

### パターン A: 新規に GAS プロジェクトを作成する場合

以下のコマンドで新規の Standalone スクリプトを作成します。自動的に `.clasp.json` が生成されます。

```bash
npm run create
# または
npx clasp create --type standalone --title "kindle_book_from_gmail"
```

### パターン B: 既存の GAS プロジェクトと連携する場合

1. ブラウザで既存の GAS プロジェクトを開き、URL から Script ID を確認します。
   - URL 例: `https://script.google.com/d/<SCRIPT_ID>/edit`
2. `.clasp.json.sample` をコピーして `.clasp.json` を作成します。
   ```bash
   cp .clasp.json.sample .clasp.json
   ```
3. `.clasp.json` の `"scriptId"` をコピーした Script ID に書き換えます。
   ```json
   {
     "scriptId": "YOUR_ACTUAL_SCRIPT_ID",
     "rootDir": "."
   }
   ```
   > 💡 または `npx clasp clone <SCRIPT_ID>` を実行することでも連携可能です。

---

## 5. スクリプトのプッシュ (Push)

ローカルの `kindle_book_from_gmail.js` および `appsscript.json` を GAS 側にアップロードします。
※ `.claspignore` により、`kindle_book_from_gmail.js` と `appsscript.json` のみが対象となります。

```bash
npm run push
# または
npx clasp push
```

---

## 6. デプロイの実行 (Deploy)

GAS 上でバージョンを作成・デプロイします。

```bash
npm run deploy
# または
npx clasp deploy --description "Kindle Book Extractor Deployment"
```

---

## 7. Web エディタでの設定・動作確認

プロジェクトをブラウザで開くには以下のコマンドを実行します。

```bash
npm run open
# または
npx clasp open
```

1. **スクリプト プロパティ** に `SPREADSHEET_ID` と `SHEET_ID` を設定してください。LLM の URL、API キー、モデルの設定は不要です。
2. **初回実行と権限承認**。下記の著者検索設定を確認してから `main()` を手動実行し、Gmail、スプレッドシート、外部サービスへのアクセスを承認します。
3. **トリガー設定（任意）**: 毎日の自動実行を行う場合は、GAS エディタの「トリガー (時計アイコン)」から定期実行を設定してください。

### 著者検索の設定

既定の `CONFIG.FETCH_AUTHOR: true` では、行を追加する際に書名を1冊ずつ
[国立国会図書館サーチの API](https://ndlsearch.ndl.go.jp/help/api) に送信します。
書名を送信しない場合は、プッシュ前に `kindle_book_from_gmail.js` の `FETCH_AUTHOR` を `false` にしてください。
`main()` は既存行の著者欄を更新しません。

既存行の著者を再取得するには、GAS エディタで `retryMissingAuthors` を選択して実行します。
購入日に関係なく、C列が Kindle でB列が `To be update` の行について、A列の書名を国立国会図書館サーチに送信します。
著者を特定できた場合だけB列を更新します。数式のある著者欄は対象外です。
`FETCH_AUTHOR` が `false` の場合は検索も更新もしません。

再検索は1行ずつ更新し、約5分経過すると次の行番号をシートごとにスクリプトプロパティに保存して終了します。
実行ログに再開行が表示されたら、同じ関数を再実行してください。最終行まで処理すると保存した行番号を削除し、次回は先頭から未取得の行を再検索します。
再開位置は行番号なので、中断中に並べ替えや行の削除をした場合は、一巡後にもう一度実行してください。

国立国会図書館の図書を対象に、書名と巻号を照合します。共著者はカンマ区切りで記録します。
末尾の括弧内が既知のレーベルや「文庫」「新書」「コミックス」「BOOKS」などで終わる名称なら、初回検索時に取り除きます。
ただし「外伝」「番外編」「スピンオフ」「短編集」「ガイド」「ファンブック」「アンソロジー」「画集」「小説」や版・言語の表記を検出した場合は、初回も再検索時も括弧を残します。
「14巻」「第14巻」はどちらも書名から分離し、巻号として照合します。
未知の名称は残し、全件を取得しても書名と巻号が一致する候補がなく、原題が「書名 (未知の名称)」のように半角スペースと半角括弧で終わる場合だけ、末尾の括弧を1組外して再検索します。
巻号を示す括弧は再検索の対象外です。判別できない副題をレーベルと誤認し、別の本の著者を取得する可能性があります。
新規追加と既存行の再検索のどちらも、通信は書名ごとに順次最大2回です。シートへの記録と重複判定には原題を使います。
`main()` は全冊の検索後にまとめて書き込むため、大量の新規書籍を処理する際に検索中に実行時間の上限に達すると、その回の書籍は登録されません。
検索を無効にした場合、候補が競合した場合、結果が200件を超えた場合、著者を特定できない場合や通信失敗時は
`To be update` を記録し、次の書籍の処理を続けます。

ローカルでは `npm test` で照合と行追加を検証できます。テストから外部サービスには接続しません。
