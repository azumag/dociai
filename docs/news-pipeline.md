# ニュースpipeline (issue #186/#194)

多段品質保証パイプラインの構成と運用。実装の正典は `src/news/`、品質評価の再現 fixture は
`src/news/fixtures/` と `scripts/test/news-quality-fixtures.test.mjs`。

## アーキテクチャ

```text
feed / source
   |
   v
acquire (feed取得・safe article fetch)
   |
   v
select (spam gate / dedupe / topic cooldown / source diversity)
   |
   v   candidate ごとにループ
research (headline-only 補強・2 source調査・fact抽出)
   |
   v
generate (prompt構築 -> connector -> marker構造化出力)
   |
   v
quality (parse -> sanitize -> repetition/language/tone/mode/grounding)
   |    失敗時は bounded rewrite (maxRewrites)
   v
deliver (attribution構築・queue congestion/duplicate検査・SpeechQueue投入)
   |
   v
commit (ItemProcessingStore.markRead — delivery成功後にのみ)
```

`NewsPipelineCoordinator` (src/news/news-pipeline-coordinator.js) が全体を制御し、stage は
例外を握り潰さず coordinator だけが retry/skip/commit/UI通知を決定します。

## mode の違い

| mode | targetChars | 方針 |
| --- | --- | --- |
| topic | 200-500 | 短い話題として紹介する。padding (水増し) は warning |
| current | 800-1600 | 時事として丁寧に。単一視点のみの断定は warning、両論併記を期待 |
| simple | 300-800 | 事実のみ。意見・評価 (`simple_mode_opinion`) は rewrite 対象 |

既定は `news.mode` (`topic`)。`resolveModePolicy` (src/news/mode-policy.js) が正典です。

## source / research / quality / delivery flow

- **source**: `news.sources` に RSS/mock。Electron 版は main process 経由の safe fetch、
  Browser 版は capability が制限され degrade します
- **research**: headline-only (本文なし) の候補を補強し、facts/background/sources を持つ
  ResearchBundle を構築。2 source 以上の裏取りを期待
- **quality**: `runNewsQualityGate` が deterministic validator (repetition/language/tone/
  mode/grounding) を実行。rewrite 級の failure があれば bounded rewrite、残れば skip
- **delivery**: attribution required な source の出典表示が不可能な場合は blocking
  (`news.delivery.blockOnUnattributableRequiredSource`、既定true)。queue congestion時は
  `deferWhenQueueAbove` に従って defer

## Electron / Browser capability 差

| 機能 | Electron | Browser |
| --- | --- | --- |
| feed取得 | main process safe fetch | 制限あり (CORS proxy 依存) |
| article取得・research | 利用可能 | 制限あり・degrade 表示 |
| 履歴永続化 | userData へ atomic write + 破損backup | session のみ (memory) |

## performance budget と計測

stage ごとの所要時間は `diagnostics.timingsMs` に記録されます（issue #194）。初期目標:

| 区間 | 目標 |
| --- | --- |
| feed取得 | cache hit 1秒未満、network 通常10秒以内 |
| article/search/research 合計 | 30秒目標・hard timeout 60秒 |
| generation + rewrite | connector 設定に従う |
| 同時 pipeline | 1本まで |

`timingsMs` のキーは `acquire` / `select` / `research` / `generate` / `quality` / `deliver`。
同一 stage が rewrite で複数回実行された場合は累積されます。budget 超過時の強制停止は
なく、計測と diagnostics export での確認が運用手段です。

## retry / commit / history semantics

- retry: `news.retry` (maxAttempts/initialDelaySeconds/maxDelaySeconds、指数 backoff)。
  失敗は skip となり再試行は store の状態に従う
- commit: delivery 成功後にのみ markRead。途中失敗した候補は未読のまま残り、次回 run で
  再度候補になる（重複読み上げは dedupe history が防ぐ）
- history: 配信済み/spam/failed を outcome 別に500件・30日の bounded 保持。
  Electron 版は再起動をまたいで永続化される（issue #245）
- `news.pipeline.enabled: false` で経路だけを停止できる（issue #194 rollout flag）

## attribution / license 運用

- source に license/attributionRequired を設定すると、delivery 時に出典 entry を構築し
  OBS イベントへ添付する
- attribution required なのに表示不能な場合は配信を block（既述）
- attribution URL は http/https のみ許可

## troubleshooting

| 症状 | 確認 |
| --- | --- |
| ニュースが読まれない | `news.enabled` / `news.pipeline.enabled` / trigger 設定 |
| 同じニュースを繰り返す | 履歴が永続化されているか（Browser は session のみ）|
| 品質 failure で読まれない | diagnostics の quality report（rewrite 後も failure なら skip は仕様） |
| 外国語記事が読めない | research capability（Electron 版推奨） |
| 中国語/英語が混入する | quality gate の language validator が rewrite するはず。fixture `chinese-mixed-output` / `english-mixed-output` で回帰確認可能 |

## security model

- raw article 全文・prompt・model response の永続保存は既定で行わない
- diagnostics export は URL/source/title/error code 中心で、API key/token/cookie を含まない
- 外部 source へ配信コメントや画面 context は送信しない
- 詳細は issue #186 の privacy/security review を参照

## legacy 経路の deprecation (issue #194)

### 現状の整理 (2026-12 時点)

- runtime の v1 (pipeline化以前の NewsReader 直接経路) は撤去済み。`news.pipeline.version: 1`
  を指定した旧 config は validation で warning を出し v2 として動作する (error にしないのは
  「既存 news config を変更せず起動できる」要件を守るため)
- `news.pipeline.enabled: false` は多段 pipeline 経路の明示的な opt-out (ニュース生成自体が
  スキップされる)。v1 への rollback 経路ではない — v1 runtime は存在しない
- stage の既定実装は依然として legacy adapter (`src/news/adapters/legacy-news-adapter.js`) へ
  委譲する: acquire (`fetchAll`) / generate (`generate`) / deliver (`deliver`)。専用実装は
  完成・テスト済みだが、coordinator 既定への昇格は行われていない
  (`createNewsPromptGenerateStage` 等、stage 差し替えで個別に試すことは可能)

### legacy 経路の削除条件

legacy adapter の各関数は、対応する専用 stage 実装が coordinator の既定へ昇格し、かつ
以下をすべて満たした時点で削除できる:

1. **generate** (`adapter.generate`): `createNewsPromptGenerateStage` が既定になること。
   前提は (a) mock connector の応答がニュース専用 prompt の構造化出力契約を通ること
   (既に対応済み)、(b) characterization fixture の更新、(c) connector fallback chain の
   動作確認。rollback は `news.pipeline` の config ではなく stage 差し替えの逆適用
   (コードレベル) になる点に注意 — runtime flag による即時 rollback は現状できない
2. **acquire** (`adapter.fetchAll`): feed 取得の専用実装が独立した場合。現状は legacy
   fetchAll が事実上の正典実装であり、分離の必要性は低い (mock/RSS の2 source のみ)
3. **deliver** (`adapter.deliver`): SpeechQueue 投入と attribution 構築が delivery 側
   (`src/news/delivery/`) へ完全に移った場合。現状は queue congestion/duplicate 検査を
   stage 側が持ち、投入自体は adapter 経由

### deprecation 手順

1. 対象 stage の専用実装を coordinator 既定へ昇格する PR を出す (fixture 更新込み)
2. 1 release 以上の運用期間を置き、品質 fixture と実運用の regression がないことを確認する
3. legacy adapter の当該関数と、それを参照する stage の分岐を削除する PR を出す
4. すべての関数が削除された時点で adapter 自体を撤去し、この節を更新する

### rollback 戦略の注意点

v1 runtime は既に存在しないため、「問題が起きたら v1 へ戻す」運用はできない。stage 昇格の
rollback はコード revert で行う。段階導入の安全性は、(a) 品質 gate が配信前に劣化出力を
止めること、(b) `news.pipeline.enabled: false` で pipeline 全体を停止できること、の2点で
担保する設計。
