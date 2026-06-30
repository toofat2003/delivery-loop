# AUTHORING — harness docs の書き方(オーサリング Stage D の手順書)

> **この文書は4ステージあるオーサリングの最終段(Stage D)の手順書である。**
> オーサリング全体は `author-harness-docs` スキルが定義する:
> **Stage A** ビジネスディスカバリー(誰の痛みに誰がなぜ払うか → `docs/02_CONTEXT.md`)
> → **Stage B** 自律リサーチ(競合・規制・先行研究・技術スタック決定 → `docs/03_RESEARCH.md`。技術はユーザーに聞かず、調べて決める)
> → **Stage C** プロダクト定義(ジャーニー・機能三分割・market-ready品質バー・価格 → `docs/04_PRODUCT.md`)
> → **Stage D** 本書。
>
> **Step 1 を始めてよいのは、`docs/02_CONTEXT.md`(支払い構造を含む)・`docs/03_RESEARCH.md`・`docs/04_PRODUCT.md` が存在し、
> プレースホルダが残っておらず、ユーザー確認済みのときだけ。** 無ければスキルの Stage A から始める。
> ここを飛ばして書いた docs は「ビジネス的に成立しないプロトタイプの完璧な仕様書」になる — このハーネスの前身が実際にそうなった。

The one rule everything else derives from: **you are not writing a spec of what to
build — you are writing, in advance, the observation that will prove it's built, and
the observation that would prove it isn't.** If you do that honestly here, the loop
in Phase 2 cannot ship a hollow feature, because the harness probes the real
product, for the real falsifier, every time — and refuses to even start work on a
probe that cannot fail.

## Step 1 — `docs/00_GOAL.md`(04_PRODUCT の Journey 1 を一本のシナリオに)

Start from `templates/00_GOAL.md`. North Star は **04_PRODUCT の Journey 1 をエンドツーエンドの1シナリオ**にしたもの。机上の機能リストではなく、「実行して見届けられる」文章で書く。

**Non-Goals** = 04_PRODUCT の「後回し」+ Stage A で除外した範囲。ここに書いたものは AC 間で押し付け合えず、こっそり「やったこと」にもできない。

`## Goal Probe` の `Scope` は literal トークンで書く: `pilot-only by explicit business decision` か、`second variant: <マーカー>`(英語キーワード+コロン — validator が正規表現で照合する)。

## Step 2 — `docs/01_ACCEPTANCE_CRITERIA.md`(04_PRODUCT からの導出)

**AC の母集団は 04_PRODUCT の「MVP必須」「差別化」「品質バー(QB-x)」「課金サーフェス」のすべて。** 空状態・エラー時の振る舞い・オンボーディングも AC になる — プロトタイプと市場に出せる製品の違いはここに現れる。導出したら 04_PRODUCT 末尾の**導出マッピング表**(F-x/QB-x ⇄ AC)を完成させる。validate-docs がこの表を機械検査する。

各 AC は**ビルド順**に、4フィールドだけで書く:

- **Outcome** — 観測される製品の状態。capability 語禁止(できる・可能・対応する・生成できる・サポート・can/supports/able to)。「可能」は部分一致で弾かれる — 「推測不可能」ではなく「推測されない」。
- **Surface** — 実URL・成果物・CLI出力。まだ無ければ、先行する AC がそれを作る。
- **Falsifier** — 先に書く。「偽装・半端だったら何が見えるか」。**今日の時点で真**であること(プレースホルダ・空状態・旧挙動・404)— `milestone start` はプローブが赤であることを要求する。
- **Evidence** — その AC 自身のプローブ。フィクスチャの自己テストも、他 AC のプローブも不可。

## Step 3 — `.claude/acceptance-probes.json`(GOAL + 全AC、serve 付き)

- probes の `outcome`/`surface`/`falsifier` は AC / Goal Probe の文字列を**そのままコピー**(完全一致が要求される)。
- **`serve` を必ず設定**(httpサーフェス): ハーネスがチェックアウトから製品を起動して検証する(ライフサイクル+出自保証。別プロセスが既に応答していたら拒否)。
- `present`/`absent` の needle は **04_PRODUCT の画面一覧**から: 4文字以上、ASCII の data-testid 推奨、本質的で安定した文字列。`…`/`...`/TBD/山括弧をフィールド値に残さない。
- `script` プローブは実ブラウザ・ピクセル比較・多段フロー・数値測定(品質バー由来のAC)用: `HARNESS_PROBE_SURFACE=<surface>` + シナリオ固有のマーカー(数値入り推奨。例 `DESIGN_PROGRESS_VISIBLE_MS=12000`)。可能なら宣言的 checks[] を併設(ハーネス実行なので偽装不能)。
- 第2バリアントを Scope に書いた場合、GOAL プローブの checks/scriptPassRegex がそのマーカー(または `variants=2`)を含むこと。
- **`visualVerify`(インタラクション AC 必須)** — AC の Outcome がユーザー操作を含む場合(クリック・アップロード・フォーム送信・ドラッグ等)、`visualVerify` フィールドを追加する。これは決定論的プローブ(Layer 1)とは別コンテクストの QA エージェントが実ブラウザを操作してジャーニーを歩く Layer 2 検証。`checks[]` だけでは「UI要素が存在するが操作しても何も起きない」を検出できない。
  - `journey`: ユーザーが行う操作を自然言語で順番に記述する配列。各ステップは「何をして、何が起きるべきか」を1文で。
  - `tooling`: `"browser-use"`(Web アプリ、デフォルト）/ `"computer-use"`（ネイティブアプリ）/ カスタムコマンド。
  - 実行: `engine/scripts/visual-verify.sh AC-XXX` または `milestone visual-verify`。branch-ok ゲートが visualVerify 定義のある AC に対して proof を要求する。

## Step 4 — validate, then let the harness prove the probes can fail

```sh
node .claude/scripts/milestone.mjs validate-docs   # 04_PRODUCT の存在・マッピングも検査される
node .claude/scripts/milestone.mjs preflight       # 無人実行の前提(光チェック・レビューエンジン・env)
```

プローブの赤確認は手作業不要: `milestone start <id> --goal AC-XXX` が red-first を機械強制する(既にパスするなら `tick-ac` か、プローブの強化)。

preflight の不足は**オーサリング側(AI)が解消する**: `MILESTONE_LIGHT_CHECK` は採用スタックの test/lint から設定、レビューエンジンも自分で確認。ユーザーに頼むのは第三者の認証情報だけ(取得手順と費用を平易に添える)。

## Step 5 — hand off to the loop

```sh
node .claude/scripts/milestone.mjs start ac-001 --goal AC-001   # 見守り(1機能ずつ)
bash .claude/scripts/interactive-loop.sh                        # 自動(止めるには .claude/state/interactive-loop.stop)
```

From here `docs/PROTOCOL.md` governs: plan → PLAN GATE (spec freezes) → implement →
probe → BRANCH GATE → merge (tick = live probe) → … → GOAL GATE.
**PLAN ゲートの focus には必ず `docs/04_PRODUCT.md` を含める**(例: `codex-review.sh "plan vs AC-XXX / 00_GOAL.md / 04_PRODUCT.md の該当 F/QB 項目"`) — plan が AC を狭く再定義していないかをレビューが 04_PRODUCT と突き合わせる。スペックの変更は `replan` 経由のみ。
