<!-- solomons-ring: from README.md; lang: ja; chunks: 0074f05bf4c0,5e0054f68512,af9a42cf0c8a,0d81efa1c0a9,5ae438610cf1,a28f671e36a6,e957f2984b5d,98c33b0a0714,45e145aa7ff9,fafd610a973b,98304b8243bd,5355b22aaafd,08594caf2879,d52d161141c0,bae2b8ae842c,414ff2818a30,6cce80f5755f,3551271d2607,9bc867c3d02b,e425f181df6c,b9309de591cb,d96481604fb9,8e3e799b2a20,68c8d3995fda,231adaa7152a,c9435413bf20,87f5603a663d,6f693f83c78c,6c549a56db01,efe7999fc627,1c631ed70905 -->
# Solomon's Ring

<img src="assets/icon-256.png" width="128" height="128" alt="Solomon's Ring のロゴ">

Claude Code の英語の返答を、[Orca](https://orca.dev) の中で、あなたが選んだ翻訳エンジンの訳によって、あなたの言語で読めるようにします。Claudeは引き続き英語で動作するため、翻訳によって会話にトークンが追加されることはありません。

WindowsとmacOS向けのOrcaプラグイン。ライセンス：MIT。

英語の原文（正本）: [README.md](README.md)

## 仕組み

- **中継プログラム**は、OrcaとClaude Codeの間に位置します。Orcaは`claude`の代わりにこれを起動します。Claudeに英語で返答するよう求め、完了した各返答を翻訳サービスに送信し、翻訳結果を英語の原文の下に折りたたんで表示します。質問カード（AskUserQuestion）も翻訳され、回答は英語でClaudeに返されます。
- **翻訳サービス**（「コア」）は、お使いのPC上の `127.0.0.1:8790` で動作します。コード、パス、コマンドがそのまま保持されるようMarkdownを分割し、翻訳エンジンに依頼して結果を確認し、キャッシュを保持します。
- **翻訳エンジン**：OpenAI のチャット API を持つサーバー（Ollama、LM Studio、llama.cpp、クラウドのサービス）、またはプラグインが起動する llama-server（上級者向け。PLaMo 3 Translate による日本語への翻訳で確認済み）。
- **ドキュメントツール** `translate_document` は、Orca の各エージェント向けに Markdown ファイルの翻訳コピー（`name.md` → `name.ja.md`）を作成し、次回の実行時には変更があった段落のみを翻訳します。

翻訳エンジンが動かなくても、何も壊れません。サービスが利用できない、あるいは設定されていない状態で開始されたチャットは、プラグインがない場合と全く同様に動作します。

## 要件

- Windows 10または11（x64）、またはAppleシリコンのmacOS。
- Orca 1.4.290以降。
- Claude Code: ネイティブインストーラー、または npm でのインストール。
- 翻訳エンジン。高性能なGPUを搭載していないPCでは、OpenAI互換APIを備えたクラウドサービス（日本語なら PLaMo API）、またはCPU上の小規模なローカルモデルを使用します。

これまでにテスト済み：PLaMo 3 Translate（日本語）を搭載したNVIDIA GPU、および小規模モデルを使用したOllama。**NVIDIA GPU非搭載のPCはまだテストしていません。** 日本語には独自の検証済みルールがあり、その他の言語には汎用プロファイルが使用されています。

## インストール

Orca で、GitHub からプラグイン `David-Babracot/solomons-ring` をインストールします。たとえば Orca のコマンドラインでは次のようにします。

```
orca plugin install David-Babracot/solomons-ring
```

Orcaは、プラグインが実行する可能性のある処理（PC上で独自のコードを実行し、APIキーをOrcaの暗号化されたシークレットに保存し、パネル、コマンド、ステータスバー項目、およびMCPサーバーを追加すること）を表示し、承認を求めます。

## セットアップ

右側のサイドバー（ステータスバーの項目 **Solomon's Ring** をクリック）と、Solomon's Ring のタブを開いてください。パネルは Orca の言語設定に従います。

1. **翻訳エンジンの設定**：言語と翻訳エンジンを選んでください。**このPCのサーバーを探す** は、通常のポートで Ollama、LM Studio、llama.cpp、vLLM を検索します。クラウドサービスを利用する場合は、OpenAI互換のアドレス（`/v1` 付き）とモデルを入力し、APIキーを保存してください。**PLaMo API を使う** を押すと、Preferred Networks のアドレスと翻訳モデルが入ります（プランごとの違いは「プライバシー」を参照）。最後に設定を保存します。
2. 確認 2 の **翻訳を試す** を押してください。
3. **Orcaのコマンド設定**：パネルには、中継プログラムのパス（`%LOCALAPPDATA%\solomons-ring\bin\solomons-ring-relay.exe`、macOS では `~/.local/share/solomons-ring/bin/solomons-ring-relay`）とコピーボタン、およびOrca自身の言葉で書かれた手順（設定 › Agent › Claude › コマンド）が表示されています。
4. 新しいチャットを始めてください。確認 4 では、中継プログラム経由でチャットが実行されたことが確認できます。

## 使用

- **一時停止**（パネルまたはコマンド）：新規の返信は英語のままとなります。実行中のチャットは、Orcaが再起動するまで英語の指示が維持されます。
- 各翻訳の下に**英語の原文を表示または非表示にする**ことができます。
- **ドキュメントツール**：OrcaのMCPサーバー設定でMCPサーバー `solomons-ring` をオンにしてください。その後、エージェントに `translate_document` でMarkdownファイルの翻訳を依頼してください。
- コマンド：パネルを開く、一時停止、英語の原文の表示の切り替え、診断情報のコピー、翻訳サービスの再起動、保存された訳の消去。

## プライバシー

macOS では、以下の `%LOCALAPPDATA%\solomons-ring` は `~/.local/share/solomons-ring`、`%USERPROFILE%` は `~` です。

- **お使いのPCで**：翻訳サービス、その翻訳キャッシュ（訳文と英語の原文。`%LOCALAPPDATA%\solomons-ring\core.sqlite`）、およびログ（イベントと数値のみで、会話テキストは含まれません）。**保存済み翻訳のクリア**を行うと、ディスクからキャッシュされたテキストが削除されます。
- **お使いの翻訳ツール**は、Claudeの回答テキストを受け取ります。PC外のサーバーは、パネルで同意いただいた場合にのみ使用されます。本サービスはサーバーアドレスごとにその同意を徹底し、リダイレクトには一切従わず、APIキーはHTTPS経由で、かつ保存先のサーバーにのみ送信します。
- **PLaMo API**（2026年12月30日に公式ページで確認）：`plamo-3.0-translate-trial` は2027年1月31日まで無料で、Freeプランでも入力は学習に使われません。`plamo-3.0-translate` はプランに応じた料金がかかり、Freeプランでは入力が保存され、学習に使われます。
- **APIキー**はOrcaの暗号化されたシークレットに保存され、ファイルに保存されることはありません。
- **プロジェクト用語集**（プロジェクト内の `.solomons-ring/glossary.txt`）は、その内容が翻訳機のプロンプトに組み込まれるため、設定の `trustedProjects` に記載されているフォルダでのみ使用されます。
- **自分用の用語集**（`%LOCALAPPDATA%\solomons-ring\glossary.<言語>.txt`、たとえば `glossary.ja.txt`）は、すべてのチャットで使われます。自作のツールやプロジェクトの名前を 1 行に 1 つずつ書きます（`MyTool = MyTool` と書くと、その名前は訳されません）。この内容も翻訳機のプロンプトに入ります。
- **診断情報**（問題の報告用：管理 › うまく動かないとき の「GitHub で問題を報告する」）には、バージョン、シークレットを含まない既知の設定、および直近のイベントが含まれます。会話テキストは一切含まれず、ユーザーフォルダは `%USERPROFILE%` として表示されます。

## 削除

1. Orca のコマンドの設定で **リセット** を押してください（パネルには Orca の画面どおりの名前が出ます）。
2. Orcaでプラグインを削除してください。
3. その後で `%LOCALAPPDATA%\solomons-ring` を削除してください。Orca の設定がまだその中の中継プログラムを指している間に削除すると、Claude が起動できなくなります。

## 制限事項

- 今のところWindows（x64）とmacOS（Appleシリコン）のみです。
- このバージョンでは、Claudeのチャットでチャット翻訳が動作します（他のエージェントへの対応は今後のバージョンでの目標です）。ターミナルでは中継プログラムを使いません。新しく開く Claude のターミナルでは、プラグインが Claude を直接起動するので（Orca のフック `agent.launch.before`）、Orca の MCP サーバーも使えます。ただし、Orca が再開したターミナルのセッションは中継プログラムを通して起動するため、Orca の MCP サーバーは渡されません。このためにプラグインは、Orca がターミナルで起動するすべてのエージェントのコマンドラインを受け取ります。変更するのは Claude のコマンドラインの、中継プログラムのパスの部分だけです。ドキュメントツールはすべてのエージェントで動作します。
- 中継プログラムはClaude Codeの出力形式を読み取っています。Claude Codeが形式を変更した場合、返信は英語のままとなり、パネルに警告が表示されます。プラグインのアップデートをご確認ください。

## 中継プログラムを確認する

中継プログラム（`relay/dist/win32-x64/solomons-ring-relay.exe`、macOSでは `relay/dist/darwin-arm64/solomons-ring-relay`）は、このリポジトリのGitHub Actionsワークフロー `relay-build` によってビルドされており、個人のPCでビルドされることはありません。GitHubのコマンドラインを使えば、そのファイルが当該ワークフローで生成されたものであることを確認できます。

```
gh attestation verify solomons-ring-relay.exe --repo David-Babracot/solomons-ring
```

## ライセンス

MIT (`LICENSE`)。本プラグインに翻訳モデルは含まれていません。各モデルには独自のライセンスがあり、例えばPLaMo 3 TranslateではPLaMoコミュニティライセンスが採用されており、一定の収益を超える商用利用が制限されています。

開発者向け：`docs/DEVELOPMENT.md`。
