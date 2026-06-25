# FEATURE_MODE — 機能追加フェーズの Issue 駆動並列ループ（設計）

> ステータス: **設計（実装前）**。本書は合意形成のための設計文書であり、コードはまだ無い。
> 既存の 0→1 ループ（[PROTOCOL.md](PROTOCOL.md)）は一切変更しない。本モードはその**横に**足す第二の運転モードである。

---

## 0. これは何か / なぜ要るか

`dl` は今、**プロダクトを 0→1 で作る**ための直列ループを持つ（`milestone start → PLAN GATE → 実装 → PROBE → BRANCH GATE → merge → GOAL GATE`）。これはプロダクトが「まだ存在しない」段階に最適化されている。

プロダクトが立ち上がった後の **機能追加（改修）フェーズ**では律速が反転する:

| | 0→1 フェーズ | 改修フェーズ |
|---|---|---|
| 律速 | **done の定義 + 単一 North Star への一貫性** | **スループット**（独立な変更を捌く速さ） |
| 依存 | AC はほぼ直列（パイプライン無しに投稿できない等） | 局所的・独立な変更が多い（別サブシステム） |
| 仕様 | まだ形成中（replan で動く） | 安定（00_GOAL は回帰契約として固定） |
| 最適な単位 | 1 AC ずつ直列 | **1 Issue ずつ、競合しないものは並列** |

`dl` は既に**二層**で出来ている: プロダクト内ループは直列・単一 North Star、`dl` フリート層は複数プロダクトを並列で回す（各々が独自 port / state / branch、`dl run --bg` + supervisor）。**機能追加モードは「1 Issue = スコープ付きループ」をこのフリート機構の上で、ひとつのリポジトリに対して回す**ものである。

### 達成したいこと（このモードのゴール）

1. **機能追加モード**: 立ち上がり済みプロダクトに対する「改修運転」。
2. **Gitea Issue を次々に解消**: open issue を取り込み、自動で一つずつ片づける。
3. **全 Issue を終わらせるループ**: 1 issue close → 次 issue → open が尽きるまで、フル自動。

### 非ゴール

- 0→1 ループの置き換え（別モードとして併存）。
- 任意の散文 Issue を解くこと。**loop-ready な Issue 契約**（§1）を満たすものだけが対象。
- 仕様（00_GOAL の不変条件）を勝手に変えること。それは T2 + `replan` を通す（§3, §6）。

---

## 1. Issue 契約（loop-ready の条件）

Issue が本モードに乗るには、本文が **AC 形状**でなければならない（[PROTOCOL.md §2](PROTOCOL.md) と同じ4フィールド）:

- **Outcome** — 観測可能な達成状態（1文・能力動詞なし）
- **Surface** — 実 URL / 成果物 / CLI 出力
- **Falsifier** — これが真なら不合格（着手時点で真＝red-first）
- **Evidence** — 検証手順 / コマンド

加えてメタデータ:

- `area:*` ラベル — 競合事前フィルタ用（互いに素なら並列候補）
- `Depends-on: #N` 行（本文）— 依存グラフのエッジ
- `tier:0|1|2` ラベル（任意）— **あれば人間判断が分類器を上書き**

> honkoma-dev/shorts-clipper-agent #1–#8 は、まさにこの契約で起票済み（最初の実バックログ）。

AC 形状でない Issue（散文）は **取り込み時に弾く / 人間に差し戻す**。

---

## 2. アーキテクチャ

```text
dl features <product> [--bg]          # feature-loop.sh を tmux で起動（interactive-loop.sh と並ぶ第二ドライバ）
  └─ feature-loop（無限ループ・open issue が尽きるまで）
       1. INGEST    issues.mjs        : tea で open issue 取込 → AC/area/Depends-on/tier 抽出（決定的）
       2. CLASSIFY  classify-tier.mjs : Codex 分類器が tier(0/1/2)+2軸+触るファイル推定+根拠（side artifact）
       3. SCHEDULE  issue-scheduler.mjs: 依存→ready集合, area事前フィルタ, worktree+ポート割当, マージキュー（決定的）
       4. RESOLVE   tier 別リゾルバ    : T0/T1/T2 をそれぞれの重さで解決（worktree 内）
       5. MERGE     楽観マージ          : 衝突/回帰は rebase+retry。merge 後に product GOAL+audit-probes（回帰契約）
       6. PROMOTE   昇格               : T1/T2 の probe を product の .claude/acceptance-probes.json + 済みAC に昇格
       7. CLOSE     tea issues close   : 解決した issue を close → 1 に戻る
```

| コンポーネント | 役割 | 種別 |
|---|---|---|
| `engine/scripts/issues.mjs` | `tea issues ls --output json` で open issue 取込。AC フィールド / `area:` / `Depends-on:` / `tier:` 抽出 | 決定的 |
| `engine/scripts/classify-tier.mjs` + `engine/prompts/classify-tier.md` | **Codex 分類器**（`MILESTONE_CLASSIFY_MODEL`、既定 gpt-5.5）。出力: tier・needs_probe・needs_adversarial・touches推定・根拠。`.claude/state/issue-tiers.json` に side artifact として書く（milestone 状態は触らない） | Codex |
| `engine/scripts/issue-scheduler.mjs` | 依存グラフ→ready集合、`area:` 事前フィルタ、worktree 割当＋**ポートプール**、直列マージキュー、楽観衝突→rebase+retry | 決定的 |
| tier 別リゾルバ（§6） | T0/T1/T2 の解決フロー。既存の `codex-implement.sh` / `acceptance-probe.mjs` / `codex-review.sh` / `milestone merge` を**再利用** | 混在 |
| `engine/scripts/feature-loop.sh` | 無限運転ドライバ（`interactive-loop.sh` と同型: tmux, idle 検出, needs-human/stop, 秘密注入はサブプロセスのみ） | — |
| `bin/dl.mjs`: `dl features` / `dl issues` | フリート CLI への登録（`dl run` と同じ tmux 起動パターン / 取込済み issue + tier のダッシュボード） | — |

**判定の独立性**: ハーネスの原則「判定は決定的、LLM は作業」を維持する。スケジューリングとマージキューは**決定的コード**。Codex が関わるのは (a) tier 分類（advisory、人間が `tier:` で上書き可）と (b) 実装（`codex-implement.sh`）だけ。done/not-done を決めるのは従来どおり **probe（決定的）**。

---

## 3. Tier モデル（2軸）

### 統一原理

ハーネスの核は「**観測可能な挙動は必ず probe で守られる**」。tier はこれを弱めるのではなくスケールさせる:

> **既存 probe が守っていない“新しい観測挙動”を足す変更だけが、新しい red-first probe を要求する。**
> 何も新しい挙動を生まない変更は新 probe 不要 — 既存の probe 群がそのままその変更の spec になる。

判定は 2 軸:

- **needs_probe** = 既存 probe が覆わない新しい観測挙動を足すか
- **needs_adversarial** = done が曖昧 / 契約（00_GOAL 不変条件・既存 AC の Surface）に触るか

| Tier | needs_probe | needs_adversarial | ゲート | 例 |
|---|---|---|---|---|
| **T0 Quick** | no | no | lint + types + 既存テスト + **audit-probes 緑** → merge | typo / リファクタ / dep 更新 / docs / 既存テストで覆える bugfix |
| **T1 Light-probe** | yes | no | red-first probe 1本 + 実装 + light-check + probe live + **Codex レビュー1回** + merge + probe 昇格 | ループ編集の検出、エラー応答の追加、局所的な測定可能改善 |
| **T2 Full loop** | yes | yes | 既存フル milestone ループ（PLAN/BRANCH/GOAL ゲート）、必要なら `replan` | 契約変更 / Non-Goal 見直し / 高リスク / done が曖昧 |

### ルーティング規則（分類器のプロンプト方針）

1. Non-Goal / 00_GOAL 不変条件を変える？ → **必ず T2 + replan**
2. 既存 probe が覆わない新しい観測挙動を足す？ → **T1**（falsifiable で局所）or **T2**（曖昧・高リスク）
3. それ以外 → **T0**

### 調査トラック（research issues）

`type:research` の Issue（例 #3, #7）は**コードを出さない**ので CI も挙動 probe も当たらない。**本ループには乗せない**。成果物 = 必須セクション付きレポートで、done は人間レビューで close。そのレポートが下流 Issue（T1/T2）の受け入れ条件を確定させる。スケジューラは research issue を「人間レビュー待ち」として表示するだけ。

### ゲーミング防止

- **T0 でも audit-probes（出荷済み全 probe）は必ず通す** — 回帰契約はスキップ不可。
- **tier はリスクオーナー（人間）が `tier:` ラベルで上書きできる** — 実装者が楽な tier を選べない。既定は Codex 分類器。
- **誤 tier 検出**: 「触るファイル ∩ 既存 probe の Surface 配下」を機械算出し、T0 のはずが probe 配下に触るなら **T1 へ格上げを強制 or 警告**（§9 で要決定）。
- **バックストップ**: T0 が結果的に未ガードの新挙動を出荷したと後で判明 → `audit-probes` が AC を reopen するのと同じ要領で**上位 tier として再起票**。

---

## 4. 並列実行モデル — product-per-issue（worktree）

### 2 つの実ボトルネックと解消

ひとつのリポジトリで複数 Issue を並列に回すとき、構造上の直列化点が 2 つある:

1. **仕様が単一の追跡ファイル**: `docs/00_GOAL.md` / `docs/01_ACCEPTANCE_CRITERIA.md` / `.claude/acceptance-probes.json` は 1 個ずつの git 追跡ファイル。並列 Issue がどれも自分の AC/probe をこの同じファイルに足したい。spec-freeze は plan-ok 時にこれを丸ごとハッシュするため、別ループの追記でハッシュが崩れ commit ゲートが落ちる + マージ衝突。
2. **port がプロダクト単位のスカラー**: `dl.lock.json` の `port`（例 4300）は 1 個。probe の `serve` は「サーフェスに既に応答があると拒否」するため、2 本が同じ port で serve すると衝突する。

→ **解消 = 1 Issue ごとに「自分の worktree + 自分のスコープ spec + 自分の port」**:

- **worktree**: `git worktree add` で issue ごとの作業ツリー。`.claude/state/` は gitignore 済み → **worktree ごとに milestone 状態が自動分離**。追跡ファイルも各ブランチのチェックアウトとして分離（衝突は merge 時だけ＝マージキューで直列化済み）。
- **スコープ spec**: `MILESTONE_AI_DOCS` で docs ディレクトリを issue 専用パスに差し替え可（[milestone.mjs](../scripts/milestone.mjs) で確認済み）。**ただし probe レジストリのパスは現在ハードコード**（`acceptance-probe.mjs` の `.claude/acceptance-probes.json`）→ **`MILESTONE_PROBES_FILE` env 化が前提小改修**（§7）。
- **ポートプール**: スケジューラが worktree ごとに空き port を割当（`DL_PORT` を上書き）。`dl.lock.json` の単一 port はプロダクト既定として残す。

> 却下案: 「1 プロダクト内に複数アクティブ milestone」。単一の spec ファイルも単一 port も解消しないため不採用。

### 楽観衝突 + 決定的スケジューラ

- **楽観**: とりあえず並列。**ゲートと post-merge probe が悪いマージを必ず捕まえる**設計なので、衝突/回帰したループだけ rebase して再 probe。予測（`touches:` glob 宣言）に投資する前に、まず `area:*` を安価な事前フィルタにして楽観で回し、衝突頻度を実測する。
- **決定的ディスパッチャ + マージキュー**: 依存グラフから ready 集合（依存が全部 merge 済み）を算出 → `area:` 非競合の上位 K 本を起動 → マージは直列キュー、各マージ後に **product GOAL probe + audit-probes**（回帰契約）→ ready 再計算（merge で依存解放）。LLM は使わない。

---

## 5. promotion-on-merge（Layer2 → Layer1 の橋）

product-per-issue だと各 Issue は自分の小さな North Star しか知らない。出荷した機能を**プロダクト全体の回帰契約に登録し直さないと**、次の並列 Issue がうっかり壊しても誰も気づかない。

> **T1/T2 の Issue ループがマージされたら、その probe を product の `.claude/acceptance-probes.json` に昇格し、`01_AC` に `[x]` 済み AC として恒久登録する。** 以後 `audit-probes` が永久に守る。

- **Layer 1（永続・回帰契約）**: product の 00_GOAL + GOAL probe + 全 AC probe。マージ後に必ず再実行。
- **Layer 2（一時・並列）**: 各 Issue のスコープ付きループ。merge と同時に Layer 1 へ昇格して消える。

T0 は新 probe を生まないので昇格なし（回帰契約は既存 probe のまま）。

---

## 6. 各 tier の解決フロー（worktree 内）

### T0 — Quick
```
worktree 作成 → 実装(codex-implement か直接) → light-check(lint/types/test) → audit-probes 緑 → merge → issue close
```
新 AC・red-first・敵対レビュー無し。

### T1 — Light-probe
```
worktree 作成
→ issue の Evidence からスコープ probe を合成（acceptance-probe 形式）
→ RED-FIRST 確認（probe が今は赤）
→ 実装(codex-implement)
→ light-check
→ probe live 通過
→ Codex レビュー1回（codex-review.sh --scope branch）
→ merge（楽観） → probe を product レジストリへ昇格 + AC 追記/tick → issue close
```
フル milestone マシン（04_PRODUCT 導出マッピング必須）の重い儀式は通さない — これが T1 を T2 と分ける点。

### T2 — Full loop
```
issue を product の本 spec に昇格（01_AC に AC 追記 + probe 登録 + 04_PRODUCT 導出行）
→ 既存の milestone start … → PLAN GATE → 実装 → PROBE → BRANCH GATE → merge → (全AC済みなら GOAL GATE)
→ 必要なら milestone replan（00_GOAL の Non-Goal/不変条件を変える場合・例 #8 YouTube）
```
唯一フル儀式を払う tier。`replan` を着手条件に持つ Issue（Non-Goal 衝突）はここに来る。

---

## 7. エンジンへの変更点

新規 / 変更を最小に保ち、各ステップで `npm run selftest`（[harness-selftest.mjs](../scripts/harness-selftest.mjs), 25+ checks）を緑に保つ。

**前提の小改修**
- `acceptance-probe.mjs`: probe レジストリのパスを `MILESTONE_PROBES_FILE`（既定 `.claude/acceptance-probes.json`）で差し替え可能にする。`validate-harness-docs.mjs` の `REGISTRY_REL` も同様に。← issue スコープ spec が product レジストリを汚さないため。

**新規モジュール（`engine/scripts/`）**
- `issues.mjs`（取込・パース、`tea` ラッパ）
- `classify-tier.mjs` + `engine/prompts/classify-tier.md`（Codex 分類器）
- `issue-scheduler.mjs`（依存・競合・ポートプール・マージキュー）
- `feature-loop.sh`（無限運転ドライバ）

**`bin/dl.mjs`**
- `JS_WRAPPERS` に新モジュールを追加（各プロダクトに薄いラッパを生成）
- `switch` に `case "features"`（= `feature-loop.sh` を tmux 起動）、`case "issues"`（取込済み issue + tier ダッシュボード）を登録、help 追記

**selftest 拡張**
- feature-mode の最小経路（T0 1件を取り込み→解決→close、T1 1件を probe 昇格まで）を `harness-selftest.mjs` に追加。

---

## 8. 段階計画（MVP → フル）

各段で engine selftest 緑。`feat/feature-mode` ブランチで小コミット。

- **P0（本書）**: 設計合意。
- **P1（MVP）**: T0 のみ・直列(K=1)・手動起動。`issues.mjs`（取込）+ `classify-tier.mjs`（分類だけ）+ T0 リゾルバ + `dl features` の骨格を **最小リスクで end-to-end** 通す。T1/T2 は分類して人間/既存ループへ。
- **P2**: T1 軽量 probe ループ + promotion-on-merge + `MILESTONE_PROBES_FILE`。
- **P3**: 並列（worktree + ポートプール + マージキュー）+ 依存グラフ + 楽観衝突。K>1。
- **P4**: T2 = フル milestone マシン接続 + replan ハンドリング。

---

## 9. オープン論点 / リスク

1. **誤 tier 検出を「強制」か「警告」か** — 「触るファイル ∩ 既存 probe Surface」を算出して T0→T1 を強制するか、警告止まりか。強制は安全だが決定的判定の精度に依存。
2. **research issue の置き場** — 本ループ非対象で確定だが、ダッシュボード上の扱い（人間レビュー待ちキュー）をどう見せるか。
3. **worktree のライフサイクル** — 失敗ループの worktree 回収、ディスク、孤児 tmux/Codex プロセスの reaping（`interactive-loop.sh` の既存 reaper を流用）。
4. **ポートプール枯渇** — K と base port の関係、衝突時の待機。
5. **エンジン自身の dogfood** — 将来 delivery-loop エンジンを `dl` の product として登録し、本機能開発自体をループで回すか（重いが最良の検証）。
6. **昇格時の AC 番号採番** — 並列マージで AC-NNN を衝突なく採番する規則（マージキューが直列なので採番もキューで）。
