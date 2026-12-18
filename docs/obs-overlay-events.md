# OBS演出（overlay-cue）利用ガイド (issue #204)

Twitch チャネルポイントの引き換えなどをきっかけに、画像・効果音・フェード/スライド/スケール
演出を OBS の透明ウィンドウへ再生する機能の利用手順です。実装の全体構成は epic #197、
protocol 仕様は `src/obs/overlay-protocol.js` 冒頭のコメントを参照してください。

## 機能概要

- Event Rule（Twitch連携タブ）に `OBS演出` action を追加すると、rule がマッチしたイベントで
  overlay-cue が発火します
- 初期の主な用途はチャネルポイント引き換え（`reward-redemption`）ですが、rule の条件を
  組めば他の StreamEvent（cheer / subscription 等）でも利用できます
- 画像と効果音はアプリ管理の asset ライブラリに登録して使います。config には assetId だけが
  保存され、ファイルパスや URL は保存されません
- cue は短命です。OBS ウィンドウの再接続・reload・generation 変更で再生中のものは即座に
  消え、再演されません（配信映像の一貫性優先の仕様）

## reward rule の作成手順

1. Twitch連携 → Event Rule で rule を作成
2. 条件に `data.rewardId` が引き換え対象の報酬 ID と一致する条件を追加
   （reward selector から選択すると ID が入ります）
3. action に `OBS演出` を追加
4. 画像・音声・位置・サイズ・transition・timing・連続実行 policy を設定
5. 「この演出をプレビュー」で本番イベントなしに再生確認（Electron 版のみ）
6. 保存して適用

## 画像/音声の登録

- editor の「画像を登録」「効果音を登録」から native dialog でファイルを取り込みます
- 対応 format: 画像 PNG / JPEG / WebP / GIF（SVG・HTML は非対応）、音声 WAV / MP3 / OGG Vorbis
- 上限: 画像寸法 3840x2160 まで、cue 全体の再生時間 5分まで
- asset の実体はアプリ管理ディレクトリに保管されます（概念上の場所であり、
  **手動編集は非推奨**です。移行・backup はアプリの export 経路を使ってください）

## 位置・サイズの編集

16:9 canvas 上で画像の矩形を drag して配置します。

- x/y は base canvas 1920x1080 上の正規化座標（0..1）で、数値入力でも編集できます
- 9点 anchor selector で基準点を変更できます（center が既定）
- width/height を空にすると画像の natural size が使われます
- aspect ratio lock を ON にすると width/height が比例して変更されます
- safe area guide は配信で切れにくい内側 90% の目安です

## transition / timing

- enter/exit それぞれに none / fade / slide-up / slide-down / scale を選択できます
- 時間は enter/hold/exit 個別に ms 指定（0ms も可）
- 音声には volume / start delay / fade in/out を設定できます

## 連続実行 policy（チャネルポイント連打時の挙動）

| mode | 挙動 |
| --- | --- |
| queue | 同じ channel の cue を順番に再生。maxQueue を超えると捨てる |
| replace | 再生中・待機中を止めて新しい cue をすぐ開始 |
| drop-if-busy | 再生中または待機中なら新しい cue を捨てる |
| parallel | 同時に再生（全体で hard cap あり） |

「バースト preview」で 3件連続発火したときの挙動を事前に確認できます。

## OBS への取り込み

1. アプリの OBS 透明ウィンドウを開く（Electron 版では自動で開きます）
2. OBS で「ウィンドウキャプチャ」または「ゲームキャプチャ」に透過設定で取り込む
3. 音声を配信へ乗せるには OS 側でアプリ音声を OBS へ取り込む必要があります:
   - Windows: OBS の「アプリケーション音声キャプチャ」でアプリを指定
   - macOS: OBS 28+ のアプリケーション音声キャプチャ、または仮想オーディオデバイス経由

## 診断（Integration Health）

連携ヘルスに「OBS演出」行があります。asset repository の状態、直近の失敗理由
（stable code）、dispatched/queued/completed のカウンタを確認できます。

## Troubleshooting

| 症状 | 確認すること |
| --- | --- |
| 引き換えても発火しない | rule が enabled か、reward ID が一致しているか（health の Event Trigger 行も確認） |
| reward ID が unknown | 報酬を Twitch 側で削除/作り直していないか。rule editor の警告表示を確認 |
| 画像が表示されない | asset が missing になっていないか（editor の ⚠ 表示）、preview で再生されるか |
| 音が出ない | 効果音 asset の形式が対応内か、OBS 側でアプリ音声を取り込んでいるか |
| 連打で消える/溜まる | policy が意図どおりか。queue の maxQueue、drop-if-busy の仕様を確認 |
| config 再読込で停止した | 仕様です。generation 変更で短命 cue は再生されず破棄されます |
| protocol incompatible | アプリと OBS ウィンドウの version が一致しているか。ウィンドウを reload |
