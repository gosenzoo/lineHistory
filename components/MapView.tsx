'use client'

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { MapState, Station, LineGeometry, LineSegmentGeometry, Waypoint, BackgroundImage, CanvasExpansion, CameraMode } from '@/lib/types'
import { buildLinePoints, linePath, lineRuns, segmentTangents } from '@/lib/geometry'
import { type AnimParams, DEFAULT_PARAMS } from '@/lib/params'
import BackgroundImages from './BackgroundImages'
import { StationDot, StationLabel, TransferMarks, TransferMark, LayerPath, MapLineBadge } from './StationMarks'
import { mapBadges, type MapBadge, type BadgeEnd } from '@/lib/badges'
import { getMapStyle, runLayers, type StrokeLayer } from '@/lib/mapStyle'
import { stationUnits, makeGroupKey, type StationUnit } from '@/lib/stationGroups'
import type { LineCue } from './Legend'

// ── animation constants ───────────────────────────────────────────────────────

// 速さ・時間などの調整値は AnimParams(画面の「設定」で編集)から受け取る
const MIN_DRAW_MS           = 400    // 短い線でも最低これだけかけて描く
const TIP_REACH_EPS         = 0.5    // 線の先端が駅に届いたとみなす距離の誤差(SVG座標単位)
const CAMERA_FOLLOW_TAU_MS  = 120    // 先端を追うときのカメラの追従の速さ(小さいほど機敏)
const CAMERA_TRAVEL_TAU_MS  = 300    // 次の開始地点へ移動するとき、着く手前で減速するなめらかさ

// appearance constants
const MAP_BG = '#ffffff'

// ── helpers ───────────────────────────────────────────────────────────────────

// 少し行き過ぎてから戻る(駅の丸が「ポン」と出る動き)
function easeOutBack(t: number): number {
  const c1 = 1.70158, c3 = c1 + 1
  return 1 + c3 * (t - 1) ** 3 + c1 * (t - 1) ** 2
}

// 台形の速度プロファイル: 開始 rampMs で加速 → 等速 → 終了 rampMs で減速。戻り値は進捗 0→1
function trapezoidProgress(elapsedMs: number, totalMs: number, rampMs: number): number {
  if (elapsedMs <= 0) return 0
  if (elapsedMs >= totalMs) return 1
  const r = Math.min(rampMs, totalMs / 2)        // 全体が短い場合は加減速を半分ずつに詰める
  if (r <= 0) return elapsedMs / totalMs
  const v = 1 / (totalMs - r)                    // 等速区間の速度
  if (elapsedMs < r) return v * elapsedMs ** 2 / (2 * r)
  if (elapsedMs > totalMs - r) return 1 - v * (totalMs - elapsedMs) ** 2 / (2 * r)
  return v * (elapsedMs - r / 2)
}

// trapezoidProgress の逆: 進捗が target (0〜1) に達する経過時間
function timeForProgress(target: number, totalMs: number, rampMs: number): number {
  if (target <= 0) return 0
  if (target >= 1) return totalMs
  let lo = 0, hi = totalMs
  for (let i = 0; i < 30; i++) {
    const mid = (lo + hi) / 2
    if (trapezoidProgress(mid, totalMs, rampMs) < target) lo = mid
    else hi = mid
  }
  return (lo + hi) / 2
}

// from: この距離より先だけを探す。線が同じ場所を2回通る場合(環状線など)は、最初に通る位置を返す
function findDistOnPath(path: SVGPathElement, x: number, y: number, from = 0): number {
  const total = path.getTotalLength()
  const N = 300
  const span = Math.max(0, total - from)
  const sqs: number[] = []
  let bestSq = Infinity
  for (let i = 0; i <= N; i++) {
    const p = path.getPointAtLength(from + (i / N) * span)
    const sq = (p.x - x) ** 2 + (p.y - y) ** 2
    sqs.push(sq)
    if (sq < bestSq) bestSq = sq
  }
  // いちばん近い位置とほぼ同じ近さの場所のうち、最初のもの
  const limit = Math.sqrt(bestSq) + span / N
  let bi = sqs.indexOf(bestSq)
  for (let i = 0; i <= N; i++) {
    if (Math.sqrt(sqs[i]) <= limit && sqs[i] <= (sqs[i - 1] ?? Infinity) && sqs[i] <= (sqs[i + 1] ?? Infinity)) { bi = i; break }
  }
  const best = from + (bi / N) * span
  let lo = Math.max(from, best - span / N)
  let hi = Math.min(total, best + span / N)
  for (let i = 0; i < 24; i++) {
    const m1 = lo + (hi - lo) / 3, m2 = hi - (hi - lo) / 3
    const p1 = path.getPointAtLength(m1), p2 = path.getPointAtLength(m2)
    if ((p1.x - x) ** 2 + (p1.y - y) ** 2 < (p2.x - x) ** 2 + (p2.y - y) ** 2) hi = m2
    else lo = m1
  }
  return (lo + hi) / 2
}

// 線種ごとの区間(run)が、路線全体のパス上のどこからどこまでに当たるか(長さの積み上げで求める)
function runSpans(runs: { style: string; d: string }[], totalLength: number): { style: string; a: number; b: number }[] {
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  const lens = runs.map(r => { el.setAttribute('d', r.d); return el.getTotalLength() })
  const sum = lens.reduce((x, y) => x + y, 0)
  const k = sum > 0 ? totalLength / sum : 1
  let at = 0
  return runs.map((r, i) => { const a = at * k; at += lens[i]; return { style: r.style, a, b: at * k } })
}

function scaleTransform(x: number, y: number, s: number): string {
  return `translate(${x},${y}) scale(${s}) translate(${-x},${-y})`
}

const LABEL_MOVE_MS = 700   // 駅名の位置の移動にかける時間
const FADE_MS = 900         // 一括の塗り替えで、元の路線の区間が消えていくのにかける時間
const SWAP_OUTLINE_MS = 450 // 一括の塗り替えで、区間の縁取りが出る・消えるのにかける時間
const CLOSE_GRAY_MS = 450   // 廃止: 線が縮み終わったあと、下の灰色の線が消えるのにかける時間
const CLOSE_GRAY_COLOR = '#b8bec8'
const CAMERA_NEAR_SKIP = 0.3 // 次の開始地点が今の画面の中心からこの割合(画面の短い辺に対して)より近ければ、カメラの移動を省く
const BADGE_MS = 350        // 路線記号が出現するのにかける時間
const BADGE_OUT_MS = 250    // 路線記号が消えるのにかける時間

// ── 線や駅の移動: 元の位置・形から、新しい位置・形へ少しずつ動かした状態を作る ─────────

function lerpStations(stations: Station[], from: Map<string, Pos>, t: number): Station[] {
  return stations.map(s => {
    const f = from.get(s.id)
    return f && (f.x !== s.x || f.y !== s.y) ? { ...s, x: f.x + (s.x - f.x) * t, y: f.y + (s.y - f.y) * t } : s
  })
}

// 曲がり点の数を n 個にそろえる: いちばん長い辺の中点に、線の形を変えない点を足していく
function padWaypoints(list: Waypoint[], n: number, a: Pos, b: Pos): Waypoint[] {
  const out = [...list]
  while (out.length < n) {
    const pts = [a, ...out, b]
    let best = 0, len = -1
    for (let i = 0; i < pts.length - 1; i++) {
      const d = Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y)
      if (d > len) { len = d; best = i }
    }
    out.splice(best, 0, { x: (pts[best].x + pts[best + 1].x) / 2, y: (pts[best].y + pts[best + 1].y) / 2, tension: 0 })
  }
  return out
}

// 駅間の形を、元の形(prev)から今の形(cur)へ t (0→1) だけ動かしたもの。
// posPrev / posCur = 元の・今の駅の位置(曲がり点の数が違うとき、足す点の位置を決めるのに使う)
function lerpGeometries(
  cur: LineGeometry[], prev: LineGeometry[], t: number,
  posPrev: (id: string) => Pos | undefined, posCur: (id: string) => Pos | undefined,
): LineGeometry[] {
  return cur.map(g => {
    const old = prev.find(x => x.lineId === g.lineId)
    if (!old) return g
    const keyOf = (sg: LineSegmentGeometry) => `${sg.fromStationId}|${sg.toStationId}`
    const curKeys = new Set(g.segments.map(keyOf))
    // 曲がり点が無くなった駅間も、動いている間は元の曲がり点から動かす
    const segments = [
      ...g.segments,
      ...old.segments.filter(sg => !curKeys.has(keyOf(sg)) && sg.waypoints.length > 0)
        .map(sg => ({ fromStationId: sg.fromStationId, toStationId: sg.toStationId, waypoints: [] as Waypoint[] })),
    ]
    return {
      ...g,
      segments: segments.map(sg => {
        const o = old.segments.find(x => keyOf(x) === keyOf(sg))
        let a = o?.waypoints ?? [], b = sg.waypoints
        if (a.length === 0 && b.length === 0) return sg
        const n = Math.max(a.length, b.length)
        const pa0 = posPrev(sg.fromStationId), pa1 = posPrev(sg.toStationId)
        const pb0 = posCur(sg.fromStationId), pb1 = posCur(sg.toStationId)
        if (!pa0 || !pa1 || !pb0 || !pb1) return sg
        const padded = b.length < n   // 今の形に足した点は、動き終わったら無くなる
        a = padWaypoints(a, n, pa0, pa1)
        b = padWaypoints(b, n, pb0, pb1)
        return {
          ...sg,
          waypoints: b.map((w, i) => ({
            ...(padded ? {} : w),
            x: a[i].x + (w.x - a[i].x) * t,
            y: a[i].y + (w.y - a[i].y) * t,
            tension: (a[i].tension ?? 1) + ((w.tension ?? 1) - (a[i].tension ?? 1)) * t,
          })),
        }
      }),
    }
  })
}

// 駅間の曲がり点の並び(位置と丸み)。形が変わったかどうかの比較に使う
const shapeSig = (sg: LineSegmentGeometry | undefined) =>
  (sg?.waypoints ?? []).map(w => `${w.x},${w.y},${w.pass ? 'p' : w.tension ?? 1}`).join(' ')

// ── カメラの追跡経路: 先端の移動経路を一定の間隔で拾い、その点をなめらかにつないだ線 ──────

interface CamPath { lo: number; hi: number; pts: Pos[] }

function buildCamPath(path: SVGPathElement, lo: number, hi: number, step: number): CamPath {
  const n = Math.max(1, Math.min(400, Math.round((hi - lo) / Math.max(1e-6, step))))
  const pts: Pos[] = []
  for (let i = 0; i <= n; i++) {
    const p = path.getPointAtLength(lo + (hi - lo) * i / n)
    pts.push({ x: p.x, y: p.y })
  }
  return { lo, hi, pts }
}

// 先端が路線パス上の距離 dist にあるときの、カメラの位置(拾った点を通るなめらかな曲線の上)
function camPathPoint(cp: CamPath, dist: number): Pos {
  const n = cp.pts.length - 1
  const u = cp.hi > cp.lo ? Math.max(0, Math.min(1, (dist - cp.lo) / (cp.hi - cp.lo))) * n : 0
  const i = Math.min(n - 1, Math.floor(u))
  const t = u - i
  const p1 = cp.pts[i], p2 = cp.pts[i + 1]
  const p0 = cp.pts[i - 1] ?? p1, p3 = cp.pts[i + 2] ?? p2
  // Catmull-Rom
  const f = (a: number, b: number, c: number, d: number) =>
    0.5 * (2 * b + (c - a) * t + (2 * a - 5 * b + 4 * c - d) * t * t + (3 * b - a - 3 * c + d) * t * t * t)
  return { x: f(p0.x, p1.x, p2.x, p3.x), y: f(p0.y, p1.y, p2.y, p3.y) }
}

type Range = [number, number]

// 線の一部だけを表示する: 表示する区間(その線自身の長さでの位置)の一覧を stroke-dasharray にする。
// 表示する区間が無ければ線ごと隠す(丸い線端では、長さ 0 の破線も点として見えてしまうため)
function setDash(el: SVGPathElement, intervals: Range[]) {
  const list = intervals.filter(([a, b]) => b > a).sort((p, q) => p[0] - q[0])
  if (list.length === 0) { el.style.visibility = 'hidden'; return }
  const parts: number[] = []
  list.forEach(([a, b], i) => {
    if (i > 0) parts.push(Math.max(0, a - list[i - 1][1]))
    parts.push(b - a)
  })
  parts.push(99999)
  el.style.visibility = ''
  el.style.strokeDasharray  = parts.map(n => n.toFixed(2)).join(' ')
  el.style.strokeDashoffset = (-list[0][0]).toFixed(2)   // 破線の並びを、最初の区間の開始位置から始める
}

// ── types ─────────────────────────────────────────────────────────────────────

interface Pos { x: number; y: number }

// open / extend: drawn 0→totalLength  |  close: drawn totalLength→0
// restyle: 路線タイプの変更。区間の始点から終点へ、新しい見た目が古い見た目を塗り替えていく
//   (restyle = 新しい見た目の線 / restyleOld = その下で消えていく古い見た目の線)
type AnimKind = 'open' | 'extend' | 'close' | 'restyle' | 'restyleOld'

// 画面から消えていく線(ゴースト)のアニメーションか
const isGhostKind = (k: AnimKind) => k === 'close' || k === 'restyleOld'

// 実際に見える線(路線タイプごとに分けた1本ずつ)が、路線全体のパス上のどこに当たるか
interface RunMetric {
  a: number          // 路線パス上の開始距離
  b: number          // 同 終了距離
  len: number        // その線自身の長さ(中心軸からずらした線は、路線パス上の長さと少し違う)
  sameDir: boolean   // 線の向きが路線パスの向きと同じか
}

interface LineAnim {
  kind: AnimKind
  lineId: string
  started: boolean           // カメラが開始地点に着いて(一拍置いて)アニメーションが始まったか
  arrivedAt?: number         // カメラが開始地点に着いた時刻
  upgradeStationIds: Set<string>   // この線が届くことで通常駅 → 乗換駅に変わる駅
  createdAt: number
  startTime: number          // 描画を始めた時刻(started 後に有効)
  totalLength: number
  durationMs: number         // 線を描く(消す)のにかける時間
  forwardPathD: string
  reversed: boolean          // path was reversed at setup
  existingLen: number        // extend only: すでに描かれている部分の長さ
  extAnimFrom: 'junction' | 'tip'  // only meaningful for 'extend'
  // phase A: start/tip station appears before line draws (open/extend)
  startStationId: string
  phaseAMs: number           // 0 if start station is not new (or close)
  beatMs: number             // 始点駅の出現が終わってから線が動き出すまでの間
  stationArriveAt: Map<string, number>   // 線が動き出してから、先端が各駅に届くまでの時間 (open/extend)
  stationPositions: Map<string, Pos>
  affectedStationIds: Set<string>     // new stations (open/extend) or disappearing (close)
  stationDistances: Map<string, number>
  stationAppearTimes: Map<string, number>
  startPoint: Pos            // 描画が始まる地点(カメラの移動先)
  runs: Map<number, RunMetric>
  range?: Range              // restyle のみ: 路線タイプが変わる区間(路線パス上の距離)
  // 環状線で、区間が線の始点・終点(継ぎ目)をまたぐ場合の、線の全長。
  // このとき range は、継ぎ目の先を「全長 + 距離」として1続きに表す(0〜全長×2 の間)
  wrapT?: number
  cued?: boolean             // 動き出したことを、凡例に知らせたか
  camPath?: CamPath          // カメラが追う経路(先端の移動経路をなめらかにしたもの)
}

// 駅ごとのアニメーション(駅の開業・廃止・変更)の始め方。
// - focus: カメラの行き先。同時に変化する駅が複数あるときは、全部が画面に収まる位置と拡大率になる
// - trigger: 同時に動く線のアニメーションがある場合。カメラは動かさず、線の先端がその駅に届いたときに始める
interface StationAnimBase {
  pos: Pos
  started: boolean
  createdAt: number
  arrivedAt?: number
  startTime: number          // 始めた時刻(駅名変更では、今の段階を始めた時刻)
  focus: { x: number; y: number; z: number }
  // dist = 線のパス上での駅の位置。at = 線の上にある駅の座標(dist をあとで求める場合)
  trigger?: { animKey: string; dist?: number; seen?: boolean; at?: Pos }
}

// 駅の変更: カメラがその駅へ移動し、今の駅名を最後の文字から消してから、新しい駅名を1文字目から出す。
// 駅の状態(営業・休止)だけが変わる場合は、カメラが着いてから色だけを切り替える
interface LabelAnim extends StationAnimBase {
  stateOnly: boolean         // 駅名は変わらず、状態だけが変わる
  phase: 'out' | 'in'        // out = 古い駅名を消している / in = 新しい駅名を出している
  outMs: number
  inMs: number
  // 同じイベントで駅名の位置も変わる場合の、新しい位置から見た元の位置へのずれ。
  // 古い駅名は元の位置のまま消し、新しい駅名を新しい位置に出す
  oldShift?: { dx: number; dy: number }
}

// 駅開業(路線の途中に駅ができる)・廃駅: カメラがその駅へ移動し、着いてから駅を出現させる(消す)
interface DotAnim extends StationAnimBase {
  isNew: boolean             // 駅そのものが新しい(丸と駅名を出現させる)
  upgrade: boolean           // 乗換駅になる(乗換駅の印を出現させる)
  leaving?: boolean          // 廃駅: 出現の逆で消す
}

// ghost path rendered while a line is closing
interface ClosingLine {
  animId: string
  lineId: string
  color: string
  pathD: string              // 消去の進む向きに合わせた d(末尾から消える)
  layers: StrokeLayer[]      // 実際に見える線(路線タイプごと)
  grayLayers?: StrokeLayer[] // 廃止: 消える区間の全体を灰色にした線(色の線がこの上で縮み、最後に薄くなって消える)
  stationIds: string[]       // stations that disappear
  pathStationIds?: string[]  // 消える線が通っていた駅すべて(残る駅も含む。乗換駅の解除の検出用)
  restyle?: { a: number; b: number; wrap?: boolean }   // 路線タイプ変更で消えていく古い見た目の線(塗り替える範囲。路線パス上の距離)
  // 別の路線に置き換えられる区間の、元の線。置き換える路線(値 = その路線 id)が上をなぞって伸び終わるまで、下に出しておく
  holdFor?: string
  fade?: boolean             // 一括の塗り替え: 元の線を、新しい線の上でだんだん薄くして消す
  // 置き換えられる区間の駅の、元の見た目(元の路線の色の丸)。今の駅の上に重ねておき、
  // なぞる場合は線の先端が届いたとき、一括の場合は元の線と一緒に薄くして消す
  oldDots?: { sid: string; x: number; y: number; color: string }[]
  oldUnits?: StationUnit[]   // 同: 元の乗換駅の印(一括の場合のみ)
}

// 廃止で解除される乗換駅の、古い印。消去の先端がその駅に来たら、出現の逆のアニメーションで消す。
// 消えたあと、残った駅がまだ乗換駅なら、新しい印を出現させる
interface TransferGhost {
  id: string
  unit: StationUnit          // 廃止前のまとまり
  animId: string             // きっかけになる、消えていく線
  atStationId: string        // 消えていく線が通っていた駅(ここに先端が来たら始める)
  nextMember?: string        // 残った駅(まだ乗換駅の場合)。古い印が消えたあと、新しい印を出現させる
  // 乗換駅に路線が加わるとき: 新しい印が出現し終わるまで、元の印をその下に出しておく
  // (値は、出現を受け持つアニメーション。路線 id、または `dot:駅id`)
  holdFor?: string
}

// 駅の表示内容(駅名・読み・休止中か)
interface StationShown { name: string; reading?: string; suspended?: boolean }

// ── component ─────────────────────────────────────────────────────────────────

interface Props {
  stations: Station[]
  mapState: MapState
  geometries: LineGeometry[]
  backgrounds?: BackgroundImage[]
  canvas?: CanvasExpansion
  styleScale?: number
  animated?: boolean
  // この mapState への変化に伴うアニメーションがすべて終わったとき(何もなければすぐ)に呼ばれる
  onAnimationsDone?: () => void
  // 右上に路線網全体のミニマップを出す(線は本体の描画に合わせて伸び縮みする)
  showMinimap?: boolean
  // 今回の変化に含まれる「一部区間の廃止」。無くなった区間だけを消去アニメーションで消す
  sectionCloses?: SectionCloseHint[]
  // 今回の変化に含まれる「路線タイプの変更」。その区間を、新しい見た目で塗り替えるアニメーションをする
  styleChanges?: StyleChangeHint[]
  // 今回の変化に含まれる「区間の置き換え(塗り替え)」
  sectionSwaps?: SectionSwapHint[]
  // アニメーションが終わったあとの状態の切り替え(同じ路線の線を1本にまとめる等)。動きなしで、カメラもそのままにして反映する
  settle?: boolean
  // 今回の変化に含まれる「路線名の変更」の対象の路線。路線全体を縁取って見せ、色が変わるなら縁取っている間に変える
  lineRenames?: string[]
  // 路線記号の位置(「路線ID|start」「路線ID|end」→ 既定の位置からのずらし量)
  badgeOffsets?: Record<string, { dx: number; dy: number }>
  // 路線記号を表示する端(「路線ID|start」「路線ID|end」→ true)。無い端には出さない
  badgeShown?: Record<string, boolean>
  // カメラ: follow = 動いている場所を拡大して追跡 / overview = 全体表示のまま
  cameraMode?: CameraMode
  // 速さ・時間などの調整値(省略時は既定値)
  animParams?: AnimParams
  // 同じイベントの「線や駅の移動」に続く本体のアニメーションか。移動が終わったら、間を置かずに始める
  continued?: boolean
  // 凡例を地図の動きに合わせるための合図(路線が現れ始めた・無くなった・色の切り替えが始まった)
  onLineCue?: (cue: LineCue) => void
}

// 路線 lineId の区間が、路線 byLineId に置き換わる
export interface SectionSwapHint {
  lineId: string
  tailLineId?: string            // 元の路線の、区間の先に残る側の路線
  byLineId: string
  instant?: boolean              // 一括の塗り替え(線をなぞらず、全体を一度に切り替える)
}

export interface StyleChangeHint {
  lineId: string
  fromStationId: string
  toStationId: string
  // 区間の端が線の途中の点の場合の位置(指定があれば駅より優先)
  fromPoint?: Pos
  toPoint?: Pos
  wrap?: boolean   // 環状線で、線の始点・終点(継ぎ目)をまたぐ側の区間
  sectionStationIds?: string[]   // 区間の中の駅(全体表示で映す範囲)
}

export interface SectionCloseHint {
  lineId: string
  tailLineId?: string            // 廃止区間の先に残る側の路線(新しく現れるが、開業アニメーションはしない)
  eraseFrom: 'start' | 'end'     // 消去の開始側(start = 路線の始点に近い側)
}

export default function MapView({
  stations: stationsNow, mapState, geometries: geometriesNow, backgrounds, canvas, styleScale, animated = false, onAnimationsDone, showMinimap = false,
  sectionCloses, styleChanges, sectionSwaps, lineRenames, badgeOffsets, badgeShown, settle, cameraMode = 'follow', animParams, continued, onLineCue,
}: Props) {
  const st = getMapStyle(styleScale)
  const P = animParams ?? DEFAULT_PARAMS
  // 再生中のカメラの拡大率: 路線スケールに反比例させ、線の見た目の太さをそろえる(キャンバス全体より引くことはしない)
  const zoom = Math.max(1, P.cameraZoom / st.scale)

  // 線や駅の移動中: 元の位置・形(from, geos)から、今の位置・形へ t (0→1) だけ動かした状態を描く
  const [morph, setMorph] = useState<{ from: Map<string, Pos>; geos: LineGeometry[]; t: number } | null>(null)
  const stations = morph ? lerpStations(stationsNow, morph.from, morph.t) : stationsNow
  const geometries = morph
    ? lerpGeometries(geometriesNow, morph.geos, morph.t, id => morph.from.get(id), id => stationsNow.find(s => s.id === id))
    : geometriesNow
  const stationMap = new Map(stations.map(s => [s.id, s]))
  // 路線記号(路線の両端のそばに出す)
  const badges = mapBadges(mapState.activeLines, stationMap, geometries, badgeOffsets ?? {}, st.scale, badgeShown ?? {})

  const pathRefs         = useRef<Map<string, SVGPathElement>>(new Map())
  const runRefs          = useRef<Map<string, Map<number, SVGPathElement>>>(new Map())   // lineId → 枠線の白抜き区間
  const closingPathRefs  = useRef<Map<string, SVGPathElement>>(new Map())
  const closingRunRefs   = useRef<Map<string, Map<number, SVGPathElement>>>(new Map())
  const stationRefs      = useRef<Map<string, SVGGElement>>(new Map())
  const miniRefs         = useRef<Map<string, SVGPathElement>>(new Map())   // ミニマップの線(lineId →)
  const miniClosingRefs  = useRef<Map<string, SVGPathElement>>(new Map())   // 同 消えていく線(animId →)

  const lineAnimRef   = useRef<Map<string, LineAnim>>(new Map())
  // 直前の状態(路線ごとの色と駅の並び)。廃線時はここから消える線を作る
  const prevLinesRef  = useRef<Map<string, { color: string; stationIds: string[] }>>(new Map())
  const prevStationIdsRef = useRef<Set<string>>(new Set())
  const prevNamesRef      = useRef<Map<string, StationShown>>(new Map())   // 直前の駅名・状態(駅の変更の検出用)
  const prevGeometriesRef = useRef<LineGeometry[]>([])                     // 直前の路線の形・路線タイプ
  const prevUnitSigRef    = useRef<Map<string, string>>(new Map())     // 直前の乗換駅のまとまり(unit key → 構成)
  const labelAnimRef      = useRef<Map<string, LabelAnim>>(new Map())  // stationId → 駅名変更アニメーション
  const dotAnimRef        = useRef<Map<string, DotAnim>>(new Map())    // stationId → 駅開業アニメーション
  // stationId → 駅名の位置の移動(dx, dy = 新しい位置から見た、元の位置へのずれ。0 へ向かって動く)
  const labelMoveRef      = useRef<Map<string, { dx: number; dy: number; start: number }>>(new Map())
  const prevOffsetsRef    = useRef<Map<string, { dx: number; dy: number }>>(new Map())   // 直前の駅名の位置
  const prevPosRef        = useRef<Map<string, Pos>>(new Map())                          // 直前の駅の位置
  // 線や駅の移動の進み具合(カメラが着いてから動かし始める)
  const morphRef = useRef<{ started: boolean; createdAt: number; arrivedAt?: number; startTime: number; focus: { x: number; y: number; z: number } } | null>(null)
  // 一括の塗り替えで消えていく元の線(animId → 進み具合)
  // upgrades = この塗り替えで乗換駅になる(印が変わる)駅。元の線が消えるのに合わせて、新しい印を出す
  const fadeRef = useRef<Map<string, { started: boolean; createdAt: number; arrivedAt?: number; startTime: number; upgrades?: string[]; cued?: boolean }>>(new Map())
  // 全体表示のカメラ: この回に変化するもの全体が収まる位置と拡大率(無ければキャンバス全体)
  const overviewFitRef = useRef<{ x: number; y: number; z: number } | null>(null)
  const cameraModeRef = useRef(cameraMode)
  const rafRef        = useRef<number | null>(null)
  const lastFrameRef  = useRef(0)
  const onDoneRef     = useRef(onAnimationsDone)
  const onCueRef      = useRef(onLineCue)
  // 「線や駅の移動」に続く本体のアニメーションを作った時刻(このとき作ったものは、間を置かずに始める)
  const quickAtRef    = useRef(-Infinity)
  const closingLinesRef = useRef<ClosingLine[]>([])

  const [closingLines, setClosingLines] = useState<ClosingLine[]>([])
  // 路線記号: 出現を待っている(出現中の)記号と、消えていく古い記号
  const badgeRefs      = useRef<Map<string, SVGGElement>>(new Map())
  const prevBadgesRef  = useRef<Map<string, MapBadge>>(new Map())
  const badgeAnimRef   = useRef<Map<string, { lineId: string; end: BadgeEnd; started: boolean; startTime: number }>>(new Map())
  // swap = 一括の塗り替え・路線名の変更で入れ替わる記号(色の切り替えに合わせて消す)
  const badgeGhostRef  = useRef<Map<string, { createdAt: number; swap: boolean }>>(new Map())
  const [badgeGhosts, setBadgeGhosts] = useState<(MapBadge & { id: string })[]>([])
  const [transferGhosts, setTransferGhosts] = useState<TransferGhost[]>([])
  // 廃駅のアニメーション中、まだ描いておく駅(今の路線図にはもう無い)
  const [leavingStations, setLeavingStations] = useState<{ id: string; color: string }[]>([])
  const dropHolds = (holdFor: string) =>
    setTransferGhosts(prev => (prev.some(g => g.holdFor === holdFor) ? prev.filter(g => g.holdFor !== holdFor) : prev))
  // 古い乗換駅の印の進み具合(dist = 消えていく線のパス上での駅の位置。startedAt = 消し始めた時刻)
  const ghostRunRef   = useRef<Map<string, { animId: string; dist: number; startedAt?: number; nextMember?: string }>>(new Map())
  const prevUnitsRef  = useRef<ReturnType<typeof stationUnits> | null>(null)   // 直前の乗換駅のまとまり
  // 駅の変更のアニメーション中、古い駅名・状態を表示しておく駅(stationId → 古い内容)
  const [oldNames, setOldNames] = useState<Record<string, StationShown>>({})

  const cameraGroupRef = useRef<SVGGElement>(null)
  const camRef         = useRef({ x: 0, y: 0, z: 1 })   // カメラの中心(SVG座標)と拡大率
  const vbRef          = useRef({ vbX: 0, vbY: 0, vbW: 800, vbH: 550 })

  useEffect(() => { onDoneRef.current = onAnimationsDone; onCueRef.current = onLineCue })
  useLayoutEffect(() => { cameraModeRef.current = cameraMode })

  // 路線記号の出現の進み具合(0 = 見えない → 1 = 出現し終わった)。少し小さい状態から、広がりながら濃くなる
  function setBadgeT(key: string, t: number) {
    const el = badgeRefs.current.get(key)
    if (!el) return
    if (t >= 1) { el.style.opacity = ''; el.removeAttribute('transform'); return }
    const u = Math.max(0, t)
    const k = 0.5 + 0.5 * (1 - (1 - u) ** 3)
    const cx = Number(el.dataset.cx), cy = Number(el.dataset.cy)
    el.style.opacity = String(u)
    el.setAttribute('transform', `translate(${cx} ${cy}) scale(${k}) translate(${-cx} ${-cy})`)
  }

  function setRef<K>(map: Map<K, SVGPathElement>, key: K, el: SVGPathElement | null) {
    if (el) map.set(key, el); else map.delete(key)
  }
  function setRunRef(store: Map<string, Map<number, SVGPathElement>>, id: string, i: number, el: SVGPathElement | null) {
    let m = store.get(id)
    if (!m) { m = new Map(); store.set(id, m) }
    if (el) m.set(i, el)
    else { m.delete(i); if (m.size === 0) store.delete(id) }
  }

  // ── station appearance (t: 0 = 見えない → 1 = 完全に表示) ──────────────────

  function setStationT(sid: string, t: number, pos: Pos | undefined) {
    const el = stationRefs.current.get(sid)
    if (!el) return
    const dot = el.querySelector<SVGGElement>('[data-dot]')
    if (t >= 1 || !pos) {
      dot?.removeAttribute('transform')
      setLabelT(sid, 1)
      return
    }
    const tt = Math.max(0, t)
    dot?.setAttribute('transform', scaleTransform(pos.x, pos.y, Math.max(0, easeOutBack(tt))))   // 丸は「ポン」と出る
    setLabelT(sid, tt)                                                                            // 駅名は1文字ずつ
  }

  // 駅名を、本来の位置から (dx, dy) だけずらして見せる(位置の移動アニメーション用)。0, 0 で元に戻す
  function setLabelShift(sid: string, dx: number, dy: number) {
    const label = stationRefs.current.get(sid)?.querySelector<SVGGElement>('[data-label]')
    if (!label) return
    if (dx === 0 && dy === 0) label.removeAttribute('transform')
    else label.setAttribute('transform', `translate(${dx.toFixed(2)} ${dy.toFixed(2)})`)
  }

  // 駅名を1文字目から順にフェードインさせる(t: 0 = 見えない → 1 = 全部表示)
  function setLabelT(sid: string, t: number) {
    const label = stationRefs.current.get(sid)?.querySelector<SVGGElement>('[data-label]')
    if (!label) return
    const chars   = label.querySelectorAll<SVGElement>('[data-ch]')
    const reading = label.querySelector<SVGElement>('[data-reading]')
    const setOpacity = (el: SVGElement, v: number | null) => {
      el.style.fillOpacity   = v === null ? '' : String(v)
      el.style.strokeOpacity = v === null ? '' : String(v)
    }
    if (t >= 1) {
      chars.forEach(c => setOpacity(c, null))
      if (reading) setOpacity(reading, null)
      return
    }
    const clamp = (v: number) => Math.min(1, Math.max(0, v))
    const n = chars.length
    const overlap = 2   // 1文字が出きるまでに、次の何文字ぶん先まで出始めるか
    chars.forEach((c, i) => setOpacity(c, clamp((t * (n - 1 + overlap) - i) / overlap)))
    if (reading) setOpacity(reading, clamp(t * 1.5 - 0.5))   // 読みは後半で出る
  }

  // 乗換駅の印だけを出し入れする: 外枠を真上から時計回りに描き、同時に中の色をフェードインさせる。
  // 下には通常駅の丸があるので、t = 0 なら通常駅に見える
  function setTransferT(sid: string, t: number) {
    // 乗換駅の印は駅のまとまりごとに1つ。data-members に含まれる駅 id から探す
    // (消えていく古い印・下に出しておく元の印は対象外)
    const mark = [...(cameraGroupRef.current?.querySelectorAll<SVGGElement>(
      `[data-transfer][data-members~="${sid.replace(/["\\]/g, '\\$&')}"]`) ?? [])]
      .find(el => !el.closest('[data-transfer-ghost],[data-transfer-hold]'))
    if (!mark) return
    const fill = mark.querySelector<SVGElement>('[data-transfer-fill]')
    const rings = mark.querySelectorAll<SVGElement>('[data-transfer-ring]')   // まとまり(サブグループ)ごとに1つ
    if (t >= 1) {
      if (fill) fill.style.opacity = ''
      for (const ring of rings) ring.style.strokeDasharray = ''
      return
    }
    const tt = Math.max(0, t)
    if (fill) fill.style.opacity = String(tt)
    for (const ring of rings) ring.style.strokeDasharray = `${tt.toFixed(4)} 1`   // 一周 = 1 (pathLength)
  }

  // 古い乗換駅の印(廃止で解除されるもの)を出し入れする。setTransferT と同じ見た目
  function setGhostT(id: string, t: number) {
    const mark = cameraGroupRef.current?.querySelector<SVGGElement>(`[data-transfer-ghost="${id}"]`)
    if (!mark) return
    const tt = Math.max(0, Math.min(1, t))
    const fill = mark.querySelector<SVGElement>('[data-transfer-fill]')
    if (fill) fill.style.opacity = String(tt)
    for (const ring of mark.querySelectorAll<SVGElement>('[data-transfer-ring]')) ring.style.strokeDasharray = `${tt.toFixed(4)} 1`
  }

  // 古い印が消え終わった: 取り除き、残った駅がまだ乗換駅なら新しい印を出現させる
  function finishGhost(id: string, now: number) {
    const g = ghostRunRef.current.get(id)
    ghostRunRef.current.delete(id)
    setTransferGhosts(prev => prev.filter(x => x.id !== id))
    const s = g?.nextMember ? stationMap.get(g.nextMember) : undefined
    if (g?.nextMember && s && !dotAnimRef.current.has(g.nextMember)) {
      dotAnimRef.current.set(g.nextMember, {
        pos: { x: s.x, y: s.y }, isNew: false, upgrade: true, started: true, createdAt: now, startTime: now,
        focus: { x: s.x, y: s.y, z: zoom },
        trigger: { animKey: '' },   // カメラは動かさない(すでに始まっている)
      })
    }
  }

  // ── camera ───────────────────────────────────────────────────────────────────

  function applyCamera() {
    const g = cameraGroupRef.current
    if (!g) return
    const { vbX, vbY, vbW, vbH } = vbRef.current
    const { x, y, z } = camRef.current
    g.setAttribute('transform',
      `translate(${(vbX + vbW / 2).toFixed(2)} ${(vbY + vbH / 2).toFixed(2)}) scale(${z.toFixed(4)}) translate(${(-x).toFixed(2)} ${(-y).toFixed(2)})`)
  }

  function resetCamera() {
    const { vbX, vbY, vbW, vbH } = vbRef.current
    camRef.current = { x: vbX + vbW / 2, y: vbY + vbH / 2, z: 1 }
    cameraGroupRef.current?.removeAttribute('transform')
  }

  // ── 実際に見える線(路線タイプごと)を、描画の進み具合に合わせて表示する ─────────

  function measureRuns(mainEl: SVGPathElement, els: Map<number, SVGPathElement> | undefined): Map<number, RunMetric> {
    const out = new Map<number, RunMetric>()
    if (!els || els.size === 0) return out
    // 見える線は、路線全体のパスを順に区切ったもの。位置は長さの積み上げで求める
    // (線上の点から位置を探す方法だと、同じ場所を2回通る環状線などで区間を取り違える)
    const list = [...els].sort((p, q) => p[0] - q[0])
    const spans: { i: number; len: number; start: number }[] = []
    let sum = 0, prevD: string | null = null, prevStart = 0
    for (const [i, el] of list) {
      const len = el.getTotalLength()
      const d = el.getAttribute('d')
      // 同じ d が続くのは、同じ区間に重ねた線(枠線の内側など)
      const start = d === prevD ? prevStart : sum
      if (d !== prevD) sum += len
      prevD = d; prevStart = start
      spans.push({ i, len, start })
    }
    const total = mainEl.getTotalLength()
    const k = sum > 0 ? total / sum : 1
    // 路線全体のパスが逆向き(終点側から描く場合など)か: 始点から少し進んだ位置が、最初の線の始点側と最後の線の終点側のどちらに近いか
    const firstEl = list[0][1], lastEl = list[list.length - 1][1]
    const delta = Math.min(2, total / 4)
    const m = mainEl.getPointAtLength(delta)
    const f0 = firstEl.getPointAtLength(delta)
    const l0 = lastEl.getPointAtLength(Math.max(0, lastEl.getTotalLength() - delta))
    const sameDir = Math.hypot(m.x - f0.x, m.y - f0.y) <= Math.hypot(m.x - l0.x, m.y - l0.y)
    for (const { i, len, start } of spans) {
      const a = start * k, b = (start + len) * k
      out.set(i, sameDir ? { a, b, len, sameDir } : { a: total - b, b: total - a, len, sameDir })
    }
    return out
  }

  function applyRuns(anim: LineAnim, els: Map<number, SVGPathElement> | undefined, visible: Range[]) {
    if (!els) return
    for (const [i, m] of anim.runs) {
      const el = els.get(i)
      if (!el) continue
      const span = m.b - m.a
      const local: Range[] = []
      if (span > 0) {
        for (const [lo, hi] of visible) {
          const x0 = Math.max(lo, m.a), x1 = Math.min(hi, m.b)
          if (x1 <= x0) continue
          // 路線パス上の位置 → その線自身の長さでの位置
          const u0 = (x0 - m.a) / span * m.len, u1 = (x1 - m.a) / span * m.len
          local.push(m.sameDir ? [u0, u1] : [m.len - u1, m.len - u0])
        }
      }
      setDash(el, local)
    }
  }

  function clearRuns(els: Map<number, SVGPathElement> | undefined) {
    if (!els) return
    for (const el of els.values()) {
      el.style.strokeDasharray  = ''
      el.style.strokeDashoffset = ''
      el.style.visibility       = ''
    }
  }

  // 路線パス上で現在見えている範囲と、描画の先端の位置
  function visibleState(anim: LineAnim, progress: number): { visible: Range[]; tip: number } {
    const total = anim.totalLength
    if (anim.range) {
      // 路線タイプの変更: 区間 [a, b] を a から b へ塗り替える
      const [a, b] = anim.range
      const tip = a + (b - a) * progress
      // まだ塗り替えていない範囲(先端〜終点)。線の向きと逆に進む場合(a > b)は、先端のほうが後ろにある
      const lo = Math.min(tip, b), hi = Math.max(tip, b)
      if (anim.wrapT) {
        // 継ぎ目をまたぐ区間: 全長を超えた部分は、線の始めに戻る
        const T = anim.wrapT
        const rest: Range[] = []
        if (hi > T) rest.push([Math.max(lo, T) - T, hi - T])
        if (lo < T) rest.push([lo, Math.min(hi, T)])
        if (anim.kind === 'restyleOld') return { visible: rest, tip }
        const shown: Range[] = []
        let at = 0
        for (const [x, y] of rest) { if (x > at) shown.push([at, x]); at = Math.max(at, y) }
        if (at < T) shown.push([at, T])
        return { visible: shown, tip }
      }
      return anim.kind === 'restyleOld'
        ? { visible: [[lo, hi]], tip }
        : { visible: [[0, lo], [hi, total]], tip }
    }
    if (anim.kind === 'close') {
      const drawn = total * (1 - progress)
      return { visible: [[0, drawn]], tip: drawn }
    }
    if (anim.kind === 'extend') {
      const drawn = (total - anim.existingLen) * progress
      return anim.extAnimFrom === 'tip'
        ? { visible: [[0, anim.existingLen], [total - drawn, total]], tip: total - drawn }
        : { visible: [[0, anim.existingLen + drawn]], tip: anim.existingLen + drawn }
    }
    return { visible: [[0, total * progress]], tip: total * progress }
  }

  // 路線全体のパス(目に見えない基準線。ミニマップはこの描画範囲を写す)の描画範囲
  function applyLine(pathEl: SVGPathElement, anim: LineAnim, progress: number) {
    if (anim.range) return   // 路線タイプの変更では、線の範囲は変わらない
    const total = anim.totalLength
    if (anim.kind === 'extend') {
      const drawn = (total - anim.existingLen) * progress
      pathEl.style.strokeDashoffset = '0'
      pathEl.style.strokeDasharray = anim.extAnimFrom === 'tip'
        // existing | gap shrinking from junction | new segment growing from tip
        ? `${anim.existingLen} ${Math.max(0, total - anim.existingLen - drawn)} ${drawn}`
        : `${anim.existingLen + drawn} 99999`
    } else {
      const drawn = anim.kind === 'close' ? total * (1 - progress) : total * progress
      pathEl.style.strokeDasharray  = String(total)
      pathEl.style.strokeDashoffset = String(total - drawn)
    }
  }

  // ── ミニマップ: 本体の線と同じ形・同じ描画範囲にそろえる ─────────────────────

  function syncMinimap() {
    const copy = (from: SVGPathElement, to: SVGPathElement | undefined) => {
      if (!to) return
      const d = from.getAttribute('d') ?? ''
      if (to.getAttribute('d') !== d) to.setAttribute('d', d)
      to.style.strokeDasharray  = from.style.strokeDasharray
      to.style.strokeDashoffset = from.style.strokeDashoffset
    }
    for (const [id, el] of pathRefs.current) copy(el, miniRefs.current.get(id))
    for (const [id, el] of closingPathRefs.current) copy(el, miniClosingRefs.current.get(id))
  }

  // ── RAF ──────────────────────────────────────────────────────────────────────

  function runRaf() {
    if (rafRef.current !== null) return
    lastFrameRef.current = performance.now()

    function frame() {
      const now = performance.now()
      const dt = Math.min(100, now - lastFrameRef.current)
      lastFrameRef.current = now
      const { vbX, vbY, vbW, vbH } = vbRef.current
      const cam = camRef.current
      // 全体表示: カメラは、変化するもの全体が収まる位置に固定する
      const overview = cameraModeRef.current === 'overview'
      const center = { x: vbX + vbW / 2, y: vbY + vbH / 2 }
      const fit = overviewFitRef.current ?? { ...center, z: 1 }

      let anyActive = false
      let anyWaiting = false
      const targets: Pos[] = []   // カメラが向かう先(描画の先端、または次の開始地点)
      let zTarget = zoom          // カメラの拡大率(複数の駅を同時に見せるときは、全部が収まるまで引く)
      // 線の先端の今の位置(線のパス上の距離)と進む向き。駅の変化を「先端が届いたとき」に始めるために使う
      // ahead(ms) = いまから ms 後の先端の位置(伸びる線のみ。消えていく線は今の位置)
      const tips = new Map<string, { tip: number; dir: number; moving: boolean; ahead?: (ms: number) => number }>()

      // カメラが point に着き、一拍置いたら開始する。開始したら true
      const tryStart = (a: { started: boolean; createdAt: number; arrivedAt?: number; startTime: number; nearChecked?: boolean }, point: Pos, z = zoom) => {
        if (overview) { point = fit; z = fit.z }
        // 同じイベントの「線や駅の移動」に続くアニメーション: カメラが着いて拡大率がそろったら、一拍を置かずに始める
        // (一拍は移動の前に済んでいる。移動が終わってから本体が始まるまでに、何も動かない時間を作らない)
        const quick = a.createdAt >= quickAtRef.current && a.createdAt - quickAtRef.current < 300
        const dist = Math.hypot(cam.x - point.x, cam.y - point.y)
        let arrived = dist < 0.04 * (vbW / cam.z) && Math.abs(cam.z - z) < 0.08 * z
        // 追跡: 前のイベントが終わった位置から次の開始地点が近ければ、カメラの移動を省き、今の位置からそのまま追い始める
        if (!a.nearChecked) {
          a.nearChecked = true
          if (!overview && dist < CAMERA_NEAR_SKIP * Math.min(vbW, vbH) / cam.z && Math.abs(cam.z - z) < 0.25 * z) arrived = true
        }
        if (a.arrivedAt === undefined && (arrived || now - a.createdAt > P.cameraTravelMaxMs)) a.arrivedAt = now
        if (a.arrivedAt !== undefined && now - a.arrivedAt >= (quick ? 0 : P.eventStartDelayMs)) {
          a.started = true
          a.startTime = now
          return true
        }
        return false
      }

      // 駅ごとのアニメーションを始めてよいか。
      // 線に付いたもの: 伸びる線では、先端が駅に届く瞬間にちょうど終わるように leadMs 前から始める
      //   (新規開業の駅の出現と同じ)。消えていく線では、先端が駅に届いたら始める
      // それ以外: カメラが着いたら始める
      const stationAnimReady = (a: StationAnimBase, leadMs = 0): boolean => {
        if (a.trigger) {
          if (a.started) return true
          const tp = tips.get(a.trigger.animKey)
          let fire = false
          if (tp) {
            a.trigger.seen = true
            const tip = tp.ahead ? tp.ahead(leadMs) : tp.tip
            // 区間の終点の駅は、位置の求め方のわずかな誤差で先端が届かない扱いにならないよう、少し手前で届いたとみなす
            fire = tp.moving && a.trigger.dist !== undefined && (tip - a.trigger.dist) * tp.dir >= -TIP_REACH_EPS
          } else {
            // 線のアニメーションが終わった(または始まらなかった) → すぐ始める
            fire = !!a.trigger.seen || now - a.createdAt > 800
          }
          if (fire) { a.started = true; a.startTime = now; return true }
          anyActive = true
          return false
        }
        targets.push(a.focus)
        zTarget = Math.min(zTarget, a.focus.z)
        if (!a.started && !tryStart(a, a.focus, a.focus.z)) {
          anyActive = true
          anyWaiting = true
          return false
        }
        return true
      }

      for (const [elemId, anim] of lineAnimRef.current) {
        const ghost = isGhostKind(anim.kind)
        const pathEl = ghost ? closingPathRefs.current.get(elemId) : pathRefs.current.get(elemId)
        const runEls = ghost ? closingRunRefs.current.get(elemId) : runRefs.current.get(elemId)

        // ── 開始待ち: カメラが開始地点に着くまで描き始めない ───────────────────
        if (!anim.started && !tryStart(anim, anim.startPoint)) {
          tips.set(elemId, { tip: 0, dir: 1, moving: false })   // まだ動いていない(駅の変化は始めない)
          targets.push(anim.startPoint)
          anyActive = true
          anyWaiting = true
          continue
        }

        const elapsed  = now - anim.startTime
        const leadMs   = anim.phaseAMs + anim.beatMs   // 始点駅の出現 + 一拍
        // 凡例: 路線のものが地図に現れ始めた
        if (!anim.cued) { anim.cued = true; if (!ghost) onCueRef.current?.({ kind: 'appear', lineId: anim.lineId }) }
        // 廃止では、最後の駅が消え終わるまで待つ
        const TOTAL_MS = leadMs + anim.durationMs + (anim.kind === 'close' ? P.stationArriveMs : 0)

        // ── Phase A: start station appears (open/extend) ──────────────────────
        if (anim.phaseAMs > 0) {
          const tA = Math.min(1, elapsed / anim.phaseAMs)
          if (anim.affectedStationIds.has(anim.startStationId)) {
            setStationT(anim.startStationId, tA, anim.stationPositions.get(anim.startStationId))
          }
          // 始点駅が乗換駅になる場合も、ここで乗換駅の出現アニメーションをする
          if (anim.upgradeStationIds.has(anim.startStationId)) setTransferT(anim.startStationId, tA)
        }

        // ── Line animation ─────────────────────────────────────────────────────
        const lineElapsedRaw = elapsed - leadMs          // 線が動き出してからの時間(動き出す前は負)
        const lineElapsed    = Math.max(0, lineElapsedRaw)
        const progress       = trapezoidProgress(lineElapsed, anim.durationMs, P.animRampMs)  // 0→1
        const { visible, tip } = visibleState(anim, progress)
        tips.set(elemId, {
          tip, moving: anim.kind === 'close' ? lineElapsedRaw >= 0 : elapsed >= 0,
          ahead: anim.kind === 'close' ? undefined
            : ms => visibleState(anim, trapezoidProgress(Math.max(0, lineElapsedRaw + ms), anim.durationMs, P.animRampMs)).tip,
          dir: anim.range ? Math.sign(anim.range[1] - anim.range[0]) || 1
            : anim.kind === 'close' || (anim.kind === 'extend' && anim.extAnimFrom === 'tip') ? -1 : 1,
        })

        if (pathEl) {
          applyLine(pathEl, anim, progress)
          applyRuns(anim, runEls, visible)
          try {
            const at = Math.max(0, Math.min(anim.wrapT && tip > anim.wrapT ? tip - anim.wrapT : tip, anim.totalLength))
            // カメラは、先端そのものではなく、先端の移動経路をなめらかにした線の上を動く
            // (継ぎ目をまたぐ区間は経路が1続きにならないので、先端そのものを追う)
            const smooth = anim.wrapT ? 0 : P.cameraSmoothStep * vbW / zoom
            if (smooth > 0 && !anim.camPath) {
              const [lo, hi] = anim.range ? [Math.min(...anim.range), Math.max(...anim.range)]
                : anim.kind === 'extend' ? [anim.existingLen, anim.totalLength] : [0, anim.totalLength]
              anim.camPath = buildCamPath(pathEl, lo, hi, smooth)
            }
            if (smooth > 0 && anim.camPath) targets.push(camPathPoint(anim.camPath, at))
            else { const pt = pathEl.getPointAtLength(at); targets.push({ x: pt.x, y: pt.y }) }
          } catch { /* ignore */ }
        }

        // ── Station animations ────────────────────────────────────────────────
        for (const [sid, dist] of anim.stationDistances) {
          if (sid === anim.startStationId && anim.phaseAMs > 0) continue
          if (!anim.affectedStationIds.has(sid)) continue

          if (anim.kind === 'close') {
            // disappear when erase front reaches station
            if (tip < dist && !anim.stationAppearTimes.has(sid)) anim.stationAppearTimes.set(sid, now)
            const t = anim.stationAppearTimes.get(sid)
            if (t !== undefined) setStationT(sid, 1 - (now - t) / Math.max(1, P.stationArriveMs), anim.stationPositions.get(sid))
          } else {
            // 線の先端が駅に届く瞬間に、ちょうど出現し終わるようにする(届く stationArriveMs 前から出現を始める)
            const at = anim.stationArriveAt.get(sid)
            if (at !== undefined) {
              setStationT(sid, 1 - (at - lineElapsedRaw) / Math.max(1, P.stationArriveMs), anim.stationPositions.get(sid))
            }
          }
        }

        // ── なぞって塗り替え: 先端が届いた駅から、元の路線の色の丸を消す(今の路線の色の駅が見える) ──
        if (!ghost) {
          for (const el of cameraGroupRef.current?.querySelectorAll<SVGGElement>(`[data-old-dot="${elemId.replace(/["\\]/g, '\\$&')}"]`) ?? []) {
            const at = anim.stationArriveAt.get(el.dataset.sid ?? '')
            if (at === undefined || lineElapsedRaw >= at) el.style.display = 'none'
          }
        }

        // ── 乗換駅の解除(廃止): 消去の先端が駅に来たら、古い印を出現の逆で消す ──────
        if (anim.kind === 'close') {
          for (const [gid, g] of ghostRunRef.current) {
            if (g.animId !== elemId) continue
            if (g.startedAt === undefined && (tip < g.dist || elapsed >= TOTAL_MS)) g.startedAt = now
            if (g.startedAt === undefined) continue
            const t = 1 - (now - g.startedAt) / Math.max(1, P.stationArriveMs)
            setGhostT(gid, t)
            if (t <= 0) finishGhost(gid, now)
          }
        }

        // ── 通常駅 → 乗換駅: 線の先端が届く瞬間に変わり終わる(駅の出現と同じタイミング) ──
        for (const sid of anim.upgradeStationIds) {
          if (sid === anim.startStationId && anim.phaseAMs > 0) continue   // 始点駅は Phase A で済ませる
          const at = anim.stationArriveAt.get(sid)
          if (at === undefined) continue
          setTransferT(sid, 1 - (at - lineElapsedRaw) / Math.max(1, P.stationArriveMs))
        }

        // ── 廃止: 線が縮み終わったら、下の灰色の線を薄くして消す ──────────────────
        const grayEl = anim.kind === 'close'
          ? cameraGroupRef.current?.querySelector<SVGGElement>(`[data-closing="${CSS.escape(elemId)}"] [data-close-gray]`) : null
        if (grayEl && elapsed >= TOTAL_MS) grayEl.style.opacity = String(Math.max(0, 1 - (elapsed - TOTAL_MS) / CLOSE_GRAY_MS))

        // ── Completion ────────────────────────────────────────────────────────
        if (elapsed >= TOTAL_MS && grayEl && elapsed < TOTAL_MS + CLOSE_GRAY_MS) {
          for (const el of runEls?.values() ?? []) el.style.visibility = 'hidden'
          anyActive = true
        } else if (elapsed >= TOTAL_MS) {
          if (ghost) {
            // 消えていく線は、このあと描画対象から外れる。外れるまでの間に線の全体がもう一度見えてしまわないよう、
            // 描画範囲は戻さずに隠したままにする
            for (const el of runEls?.values() ?? []) el.style.visibility = 'hidden'
          } else {
            if (pathEl) {
              if (anim.reversed) pathEl.setAttribute('d', anim.forwardPathD)
              pathEl.style.strokeDasharray  = ''
              pathEl.style.strokeDashoffset = ''
            }
            clearRuns(runEls)
          }
          if (ghost) {
            // remove ghost (消える駅も一緒に描画対象から外れる)
            setClosingLines(prev => prev.filter(cl => cl.animId !== elemId))
            // 凡例: 線が消え終わった
            if (anim.kind === 'close') onCueRef.current?.({ kind: 'gone', lineId: anim.lineId })
          } else {
            for (const sid of anim.affectedStationIds) setStationT(sid, 1, undefined)
          }
          for (const sid of anim.upgradeStationIds) setTransferT(sid, 1)
          dropHolds(elemId)
          // この路線がなぞり終えた、元の路線の区間を取り除く
          if (!ghost) {
            // 凡例: 元の路線の区間が、すべて上塗りされた
            for (const id of new Set(closingLinesRef.current.filter(cl => cl.holdFor === elemId).map(cl => cl.lineId))) {
              onCueRef.current?.({ kind: 'gone', lineId: id })
            }
            setClosingLines(prev => (prev.some(cl => cl.holdFor === elemId) ? prev.filter(cl => cl.holdFor !== elemId) : prev))
          }
          lineAnimRef.current.delete(elemId)
        } else {
          anyActive = true
        }
      }

      // ── 線や駅の移動: カメラが着いたら、元の位置・形から新しい位置・形へ動かす ────────
      const mo = morphRef.current
      if (mo) {
        targets.push(mo.focus)
        zTarget = Math.min(zTarget, mo.focus.z)
        if (!mo.started && !tryStart(mo, mo.focus, mo.focus.z)) {
          anyActive = true
          anyWaiting = true
        } else {
          const t = P.moveMs > 0 ? Math.min(1, (now - mo.startTime) / P.moveMs) : 1
          if (t >= 1) {
            morphRef.current = null
            setMorph(null)
          } else {
            const k = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2   // ease-in-out
            setMorph(m => (m ? { ...m, t: k } : m))
            anyActive = true
          }
        }
      }

      // ── 一括の塗り替え: 区間を縁取る → 元の路線の区間を、新しい線の上でだんだん薄くして消す → 縁取りを消す ──
      // 同時に塗り替える区間は、すべて同じタイミングで進める
      // 色の切り替えの進み具合(一括の塗り替え・路線名の変更が無ければ null)
      let swapPhase: number | null = fadeRef.current.size > 0 ? 0 : null
      const lead = fadeRef.current.values().next().value
      if (lead) {
        if (!lead.started && !tryStart(lead, center, 1)) {
          targets.push(center)
          zTarget = 1
          anyActive = true
          anyWaiting = true
        } else {
          const clamp = (v: number) => Math.max(0, Math.min(1, v))
          const el = now - lead.startTime
          const tIn = clamp(el / SWAP_OUTLINE_MS)
          const t = clamp((el - SWAP_OUTLINE_MS) / FADE_MS)
          const tOut = clamp((el - SWAP_OUTLINE_MS - FADE_MS) / SWAP_OUTLINE_MS)
          const outline = String(tIn * (1 - tOut))
          swapPhase = t
          // 凡例: 色の切り替えが始まった
          if (el >= SWAP_OUTLINE_MS && !lead.cued) { lead.cued = true; onCueRef.current?.({ kind: 'swap' }) }
          const root = cameraGroupRef.current
          for (const [id, fa] of fadeRef.current) {
            fa.started = true
            fa.startTime = lead.startTime
            for (const g of root?.querySelectorAll<SVGGElement>(`[data-swap-outline="${id}"]`) ?? []) g.style.opacity = outline
            // 元の線と、元の駅の見た目を一緒に薄くし、新しい乗換駅の印を出す
            for (const g of root?.querySelectorAll<SVGGElement>(`[data-closing="${id}"]`) ?? []) g.style.opacity = String(1 - t)
            for (const sid of fa.upgrades ?? []) setTransferT(sid, t)
          }
          if (tOut >= 1) {
            const ids = new Set(fadeRef.current.keys())
            fadeRef.current = new Map()
            setClosingLines(prev => prev.filter(cl => !ids.has(cl.animId)))
          } else anyActive = true
        }
      }

      // ── 路線記号: 線の先端が端の駅に届く瞬間に、ちょうど出現し終わる ──────────
      const erasing = [...lineAnimRef.current.values()].some(a => a.kind === 'close')
      for (const [key, ba] of badgeAnimRef.current) {
        anyActive = true
        if (!ba.started) {
          const la = lineAnimRef.current.get(ba.lineId)
          if (la && (la.kind === 'open' || la.kind === 'extend')) {
            // 伸びていく線: 先端が向かう側の端の記号は、届く BADGE_MS 前から出し始める。
            // 反対側(線が出ていく側)の記号は、線が動き出すときに出す
            if (!la.started) continue
            const tp = tips.get(ba.lineId)
            const forward = (tp?.dir ?? 1) > 0
            if (ba.end === (forward !== la.reversed ? 'end' : 'start')) {
              const at = tp?.ahead ? tp.ahead(BADGE_MS) : tp?.tip ?? 0
              if (forward ? at < la.totalLength - TIP_REACH_EPS : at > TIP_REACH_EPS) continue
            }
          } else if (swapPhase !== null) {
            // 一括の塗り替え・路線名の変更: 色の切り替えに合わせて出す
            setBadgeT(key, swapPhase)
            if (swapPhase >= 1) badgeAnimRef.current.delete(key)
            continue
          } else if (erasing) continue   // 線が消え終わってから出す
          ba.started = true
          ba.startTime = now
        }
        const t = (now - ba.startTime) / BADGE_MS
        setBadgeT(key, t)
        if (t >= 1) badgeAnimRef.current.delete(key)
      }
      // 消えていく古い路線記号(線が伸びる・消える前に、先に消える)
      for (const [id, g] of badgeGhostRef.current) {
        const t = g.swap ? swapPhase ?? 1 : (now - g.createdAt) / BADGE_OUT_MS
        const el = cameraGroupRef.current?.querySelector<SVGGElement>(`[data-badge-ghost="${id.replace(/["\\]/g, '\\$&')}"]`)
        if (el) el.style.opacity = String(Math.max(0, 1 - t))
        if (t >= 1) {
          badgeGhostRef.current.delete(id)
          setBadgeGhosts(prev => prev.filter(x => x.id !== id))
        } else anyActive = true
      }

      // ── 駅名変更: カメラが駅に着いたら、新しい駅名を1文字ずつ出す ──────────
      for (const [sid, la] of labelAnimRef.current) {
        // 状態だけの変更は始まった瞬間に色が変わるので、先端が届いたときに始める
        if (!stationAnimReady(la, la.stateOnly ? 0 : la.outMs + la.inMs)) continue
        if (la.phase === 'out') {
          // 古い駅名を、最後の文字から順に消す(出現の逆)
          const p = la.outMs > 0 ? (now - la.startTime) / la.outMs : 1
          if (!la.stateOnly) setLabelT(sid, Math.max(0, 1 - p))
          if (p >= 1) {
            la.phase = 'in'
            la.startTime = now
            if (la.oldShift) setLabelShift(sid, 0, 0)   // 新しい駅名は、新しい位置に出す
            // 新しい駅名に差し替える(差し替え直後は useLayoutEffect で隠す)
            setOldNames(prev => { const next = { ...prev }; delete next[sid]; return next })
          }
          anyActive = true
        } else {
          const t = la.inMs > 0 ? (now - la.startTime) / la.inMs : 1
          if (!la.stateOnly) setLabelT(sid, t)
          if (t >= 1) labelAnimRef.current.delete(sid)
          else anyActive = true
        }
      }

      // 消えていく線が先に終わっても、古い乗換駅の印が消え終わるまで続ける
      for (const [gid, g] of ghostRunRef.current) {
        if (lineAnimRef.current.has(g.animId)) continue
        if (g.startedAt === undefined) g.startedAt = now
        const t = 1 - (now - g.startedAt) / Math.max(1, P.stationArriveMs)
        setGhostT(gid, t)
        if (t <= 0) finishGhost(gid, now)
        else anyActive = true
      }

      // ── 駅開業: カメラが駅に着いたら、駅を出現させる ────────────────────────
      for (const [sid, da] of dotAnimRef.current) {
        if (!stationAnimReady(da, P.stationArriveMs)) continue
        const t = (now - da.startTime) / Math.max(1, P.stationArriveMs)
        if (da.leaving) setStationT(sid, 1 - t, da.pos)   // 廃駅: 出現の逆
        if (da.isNew) setStationT(sid, t, da.pos)
        if (da.upgrade) setTransferT(sid, t)
        if (t >= 1) {
          dotAnimRef.current.delete(sid)
          dropHolds(`dot:${sid}`)
          if (da.leaving) setLeavingStations(prev => prev.filter(x => x.id !== sid))
        } else anyActive = true
      }

      // ── 駅名の位置の移動: イベントの始めに、新しい位置へなめらかに動かす ──────
      for (const [sid, mv] of labelMoveRef.current) {
        const t = Math.min(1, (now - mv.start) / LABEL_MOVE_MS)
        const k = 1 - (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2)   // ease-in-out
        setLabelShift(sid, mv.dx * k, mv.dy * k)
        if (t >= 1) labelMoveRef.current.delete(sid)
        else anyActive = true
      }

      // ── Camera: 拡大したまま、描画の先端(または次の開始地点)を追う ──────────
      if (targets.length > 0) {
        const tx = overview ? fit.x : targets.reduce((s, p) => s + p.x, 0) / targets.length
        const ty = overview ? fit.y : targets.reduce((s, p) => s + p.y, 0) / targets.length
        if (overview) zTarget = fit.z
        const kz = 1 - Math.exp(-dt / CAMERA_TRAVEL_TAU_MS)
        if (anyWaiting || overview) {
          // 次の開始地点への移動: 一定の速さ(路線スケールに比例)で進み、着く手前でなめらかに減速する
          const dx = tx - cam.x, dy = ty - cam.y
          const dist = Math.hypot(dx, dy)
          const maxStep = P.cameraTravelSpeed * (vbW / P.cameraZoom) * st.scale * dt / 1000
          const step = Math.min(dist * (1 - Math.exp(-dt / CAMERA_TRAVEL_TAU_MS)) * 3, maxStep)
          if (dist > 0) { cam.x += dx / dist * step; cam.y += dy / dist * step }
        } else {
          // 描画中: 線の先端に張り付く
          const k = 1 - Math.exp(-dt / CAMERA_FOLLOW_TAU_MS)
          cam.x += (tx - cam.x) * k
          cam.y += (ty - cam.y) * k
        }
        cam.z += (zTarget - cam.z) * kz
        applyCamera()
      }

      syncMinimap()

      if (anyActive) {
        rafRef.current = requestAnimationFrame(frame)
      } else {
        rafRef.current = null
        onDoneRef.current?.()
      }
    }

    rafRef.current = requestAnimationFrame(frame)
  }

  // 動いているアニメーションがあるか
  const busyNow = () => lineAnimRef.current.size > 0 || labelAnimRef.current.size > 0 || dotAnimRef.current.size > 0
    || labelMoveRef.current.size > 0 || !!morphRef.current || fadeRef.current.size > 0
    || badgeAnimRef.current.size > 0 || badgeGhostRef.current.size > 0

  function stopRaf() {
    if (rafRef.current !== null) { cancelAnimationFrame(rafRef.current); rafRef.current = null }
  }

  // 線を描く時間: 画面に映る範囲に対して一定の速さ(路線スケールに比例)になるようにする
  function drawDurationMs(length: number): number {
    const followSpeed = P.drawSpeed * (vbRef.current.vbW / P.cameraZoom) * st.scale / 1000
    // 全体表示では、画面に映る範囲の横幅に対して同じ割合の速さにする
    const unitsPerMs = cameraMode === 'overview'
      ? Math.max(followSpeed, P.drawSpeed * vbRef.current.vbW / (overviewFitRef.current?.z ?? 1) / 1000) : followSpeed
    return Math.max(MIN_DRAW_MS, length / unitsPerMs + P.animRampMs)
  }

  // 線が動き出してから、先端が各駅(始点からの距離 dist)に届くまでの時間
  function arrivalTimes(distances: Map<string, number>, drawLength: number, durationMs: number): Map<string, number> {
    const out = new Map<string, number>()
    for (const [sid, dist] of distances) {
      out.set(sid, timeForProgress(drawLength > 0 ? dist / drawLength : 0, durationMs, P.animRampMs))
    }
    return out
  }

  // 始点駅が新しく出現する(または乗換駅に変わる)場合: それにかける時間と、そのあと線が動き出すまでの一拍
  const leadFor = (startAnimates: boolean) =>
    startAnimates ? { phaseAMs: P.stationAppearMs, beatMs: P.lineStartDelayMs } : { phaseAMs: 0, beatMs: 0 }

  // ── useLayoutEffect: detect open / extend / close ─────────────────────────
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    const currentLines = new Map(mapState.activeLines.map(al => [al.line.id, { color: al.line.color, stationIds: [...al.stationIds] }]))
    const currentStationIds = mapState.activeStationIds
    const currentNames = new Map(stations.filter(s => currentStationIds.has(s.id))
      .map(s => [s.id, { name: s.name, reading: s.reading, suspended: !!s.suspended } as StationShown]))
    const prevGeometries = prevGeometriesRef.current
    const prevBadges = prevBadgesRef.current
    // 乗換駅のまとまりと、その構成(どの駅で成り立っているか)
    const su = stationUnits(stations, mapState.activeLines)
    const unitSig = new Map(su.units.map(u => [u.key, u.isTransfer ? u.sig : '']))
    const currentOffsets = new Map(stations.filter(s => currentStationIds.has(s.id))
      .map(s => [s.id, s.labelOffset ?? { dx: 0, dy: 0 }]))
    const currentPos = new Map(stationsNow.filter(s => currentStationIds.has(s.id)).map(s => [s.id, { x: s.x, y: s.y }]))
    const remember = () => {
      prevPosRef.current        = currentPos
      prevUnitsRef.current      = su
      prevOffsetsRef.current    = currentOffsets
      prevLinesRef.current      = currentLines
      prevStationIdsRef.current = new Set(currentStationIds)
      prevNamesRef.current      = currentNames
      prevUnitSigRef.current    = unitSig
      prevGeometriesRef.current = geometriesNow
      prevBadgesRef.current     = new Map(badges.map(b => [b.key, b]))
    }

    if (!animated) {
      // 再生していないとき: アニメーションを打ち切り、全体表示に戻す
      stopRaf()
      resetCamera()
      for (const [elemId, anim] of lineAnimRef.current) {
        const ghost = isGhostKind(anim.kind)
        const p = ghost ? closingPathRefs.current.get(elemId) : pathRefs.current.get(elemId)
        if (p) {
          if (anim.reversed) p.setAttribute('d', anim.forwardPathD)
          p.style.strokeDasharray  = ''
          p.style.strokeDashoffset = ''
        }
        clearRuns(ghost ? closingRunRefs.current.get(elemId) : runRefs.current.get(elemId))
        for (const sid of anim.affectedStationIds) setStationT(sid, 1, undefined)
        for (const sid of anim.upgradeStationIds) setTransferT(sid, 1)
      }
      for (const sid of labelAnimRef.current.keys()) { setLabelT(sid, 1); setLabelShift(sid, 0, 0) }
      labelAnimRef.current = new Map()
      for (const sid of dotAnimRef.current.keys()) { setStationT(sid, 1, undefined); setTransferT(sid, 1) }
      dotAnimRef.current = new Map()
      for (const sid of labelMoveRef.current.keys()) setLabelShift(sid, 0, 0)
      labelMoveRef.current = new Map()
      for (const g of ghostRunRef.current.values()) if (g.nextMember) setTransferT(g.nextMember, 1)
      ghostRunRef.current = new Map()
      setTransferGhosts([])
      setLeavingStations([])
      setOldNames({})
      lineAnimRef.current = new Map()
      setClosingLines([])
      for (const fa of fadeRef.current.values()) for (const sid of fa.upgrades ?? []) setTransferT(sid, 1)
      fadeRef.current = new Map()
      for (const key of badgeAnimRef.current.keys()) setBadgeT(key, 1)
      badgeAnimRef.current = new Map()
      badgeGhostRef.current = new Map()
      setBadgeGhosts([])
      overviewFitRef.current = null
      morphRef.current = null
      setMorph(null)
      remember()
      syncMinimap()
      return
    }
    if (settle && !busyNow()) {
      // アニメーションが終わったあとの切り替え: 今の状態をそのまま覚えるだけ
      remember()
      syncMinimap()
      return
    }

    const newStationIds = new Set([...currentStationIds].filter(id => !prevStationIdsRef.current.has(id)))
    const now = performance.now()
    if (continued) quickAtRef.current = now

    // 今回、乗換駅になる(または乗換駅のまとまりに新しい座標が加わる)駅。乗換駅の印を出現アニメーションで描く
    const upgradesOn = (ids: Iterable<string>) =>
      new Set([...ids].filter(sid => {
        const u = su.unitOf(sid)
        return !!u && u.isTransfer && prevUnitSigRef.current.get(u.key) !== unitSig.get(u.key)
      }))

    // 乗換駅に路線(や座標)が加わる場合: 新しい印が出現し終わるまで、元の印をその下に出しておく
    // (乗換駅が、アニメーションの始めにいったん外れて見えないようにする)
    const holds: TransferGhost[] = []
    const heldKeys = new Set<string>()
    const holdOld = (sids: Iterable<string>, holdFor: (sid: string) => string) => {
      for (const sid of sids) {
        const u = su.unitOf(sid)
        if (!u) continue
        const old = u.memberIds.map(m => prevUnitsRef.current?.unitOf(m)).find(o => o?.isTransfer)
        if (!old || heldKeys.has(old.key)) continue
        heldKeys.add(old.key)
        holds.push({ id: `hold-${old.key}-${Math.round(now)}`, unit: old, animId: '', atStationId: '', holdFor: holdFor(sid) })
      }
    }
    // この回に作った、駅ごとのアニメーション(あとで、線に付けるか・カメラの行き先を決める)
    const newStationAnims: StationAnimBase[] = []
    const blankFocus = { x: 0, y: 0, z: zoom }

    const hideStations = (ids: Iterable<string>, positions: Map<string, Pos>) => {
      for (const sid of ids) setStationT(sid, 0, positions.get(sid))
    }
    const positionsOf = (ids: Iterable<string>) => {
      const m = new Map<string, Pos>()
      for (const sid of ids) {
        const s = stationMap.get(sid)
        if (s) m.set(sid, { x: s.x, y: s.y })
      }
      return m
    }

    // ── 線や駅の移動: 前からある駅の位置や、前からある駅間の形が変わった → 元の状態から動かす ──
    const movedPts: Pos[] = []
    {
      const pts = movedPts   // 動くもの(元の位置と新しい位置)。カメラの行き先を決めるのに使う
      for (const [sid, p] of currentPos) {
        const b = prevPosRef.current.get(sid)
        if (b && (b.x !== p.x || b.y !== p.y)) pts.push(b, p)
      }
      for (const al of mapState.activeLines) {
        const prevIds = prevLinesRef.current.get(al.line.id)?.stationIds
        if (!prevIds) continue
        const cur = geometriesNow.find(g => g.lineId === al.line.id), old = prevGeometries.find(g => g.lineId === al.line.id)
        al.stationIds.slice(0, -1).forEach((from, i) => {
          const to = al.stationIds[i + 1]
          const k = prevIds.indexOf(from)
          if (k === -1 || prevIds[k + 1] !== to) return   // 前からある駅間だけ
          const same = (sg: LineSegmentGeometry) => sg.fromStationId === from && sg.toStationId === to
          const a = old?.segments.find(same), b = cur?.segments.find(same)
          if (shapeSig(a) === shapeSig(b)) return
          for (const w of [...(a?.waypoints ?? []), ...(b?.waypoints ?? [])]) pts.push({ x: w.x, y: w.y })
          for (const id of [from, to]) { const p = currentPos.get(id); if (p) pts.push(p) }
        })
      }
      if (pts.length > 0 && !morphRef.current) {
        const xs = pts.map(p => p.x), ys = pts.map(p => p.y)
        const bw = Math.max(...xs) - Math.min(...xs), bh = Math.max(...ys) - Math.min(...ys)
        const pad = 90 * st.scale
        const { vbW, vbH } = vbRef.current
        const z = Math.max(1, Math.min(zoom, vbW / (bw + 2 * pad), vbH / (bh + 2 * pad)))
        morphRef.current = {
          started: false, createdAt: now, startTime: 0,
          focus: { x: (Math.max(...xs) + Math.min(...xs)) / 2, y: (Math.max(...ys) + Math.min(...ys)) / 2, z },
        }
        setMorph({ from: new Map(prevPosRef.current), geos: prevGeometries, t: 0 })
      }
    }

    // ── 全体表示のカメラ: この回に変化するもの(線・駅)全体が収まる位置と拡大率を決める ──────
    if (cameraMode === 'overview') {
      const pts: Pos[] = [...movedPts]
      const add = (id: string) => { const p = stationMap.get(id); if (p) pts.push({ x: p.x, y: p.y }) }
      const pairsOf = (ids: string[]) => new Set(ids.slice(0, -1).map((a, i) => `${a}|${ids[i + 1]}`))
      // 駅間のうち、もう一方の状態に無いもの(できた・無くなった・別の路線になった駅間)
      const addPairs = (ids: string[], other: Set<string> | undefined, geo: LineGeometry | undefined) => {
        ids.slice(0, -1).forEach((a, i) => {
          const b = ids[i + 1]
          if (other?.has(`${a}|${b}`)) return
          add(a); add(b)
          for (const w of geo?.segments.find(sg => sg.fromStationId === a && sg.toStationId === b)?.waypoints ?? []) pts.push({ x: w.x, y: w.y })
        })
      }
      for (const al of mapState.activeLines) {
        const before = prevLinesRef.current.get(al.line.id)
        addPairs(al.stationIds, before && pairsOf(before.stationIds), geometriesNow.find(g => g.lineId === al.line.id))
      }
      for (const [lineId, before] of prevLinesRef.current) {
        const cur = mapState.activeLines.find(al => al.line.id === lineId)
        addPairs(before.stationIds, cur && pairsOf(cur.stationIds), prevGeometries.find(g => g.lineId === lineId))
      }
      for (const sc of styleChanges ?? []) {
        // 区間の駅と、端が線の途中の点ならその点(環状線では、選んだ周りの側)
        for (const sid of sc.sectionStationIds ?? []) add(sid)
        for (const p of [sc.fromPoint, sc.toPoint]) if (p) pts.push({ x: p.x, y: p.y })
      }
      // 路線名の変更: 路線の全区間
      for (const al of mapState.activeLines) {
        if (lineRenames?.includes(al.line.id)) addPairs(al.stationIds, undefined, geometriesNow.find(g => g.lineId === al.line.id))
      }
      for (const sid of newStationIds) add(sid)
      for (const sid of prevStationIdsRef.current) if (!currentStationIds.has(sid)) add(sid)
      for (const [sid, cur] of currentNames) {
        const before = prevNamesRef.current.get(sid)
        if (before && (before.name !== cur.name || !!before.suspended !== !!cur.suspended)) add(sid)
      }
      if (pts.length > 0) {
        const xs = pts.map(p => p.x), ys = pts.map(p => p.y)
        const bw = Math.max(...xs) - Math.min(...xs), bh = Math.max(...ys) - Math.min(...ys)
        const pad = 90 * st.scale   // 駅名や印が切れないための余白
        const { vbX, vbY, vbW, vbH } = vbRef.current
        const z = Math.min(zoom, vbW / (bw + 2 * pad), vbH / (bh + 2 * pad))
        // キャンバス全体より広くは映さない
        overviewFitRef.current = z <= 1 ? { x: vbX + vbW / 2, y: vbY + vbH / 2, z: 1 }
          : { x: (Math.max(...xs) + Math.min(...xs)) / 2, y: (Math.max(...ys) + Math.min(...ys)) / 2, z }
      }
    }

    // 一部区間の廃止に関わる路線は、開業・延伸・廃線の判定から外して専用に扱う
    const partialCloses   = sectionCloses ?? []
    const swaps           = sectionSwaps ?? []
    const partialLineIds  = new Set([...partialCloses, ...swaps].map(s => s.lineId))
    const partialTailIds  = new Set([...partialCloses, ...swaps].map(s => s.tailLineId).filter((id): id is string => !!id))
    // 一括の塗り替えでできる(伸びる)路線は、線を伸ばすアニメーションをしない
    const instantLineIds  = new Set(swaps.filter(s => s.instant).map(s => s.byLineId))

    // ── New lines (open) ──────────────────────────────────────────────────────
    for (const al of mapState.activeLines) {
      const lineId = al.line.id
      if (prevLinesRef.current.has(lineId) || partialTailIds.has(lineId) || instantLineIds.has(lineId)) continue
      const pathEl = pathRefs.current.get(lineId)
      if (!pathEl) continue

      const geo           = geometries.find(g => g.lineId === lineId)
      const animDirection = geo?.animDirection ?? 'start'

      const forwardPathD = pathEl.getAttribute('d') ?? ''
      let reversed = false
      if (animDirection === 'end') {
        const pts = buildLinePoints(al.stationIds, stationMap, geo).reverse()
        pathEl.setAttribute('d', linePath(pts, st.scale))
        reversed = true
      }

      const totalLength = pathEl.getTotalLength()
      // 駅の位置は、パスの向きの順にたどって求める(同じ駅を2回通る環状線でも取り違えない)
      const stationDistances = new Map<string, number>()
      let walked = 0
      for (const sid of reversed ? [...al.stationIds].reverse() : al.stationIds) {
        const s = stationMap.get(sid)
        if (!s) continue
        walked = findDistOnPath(pathEl, s.x, s.y, walked)
        if (!stationDistances.has(sid)) stationDistances.set(sid, walked)
      }

      const lineNewStations  = new Set(al.stationIds.filter(id => newStationIds.has(id)))
      const upgradeStationIds = upgradesOn(al.stationIds)
      const stationPositions = positionsOf([...lineNewStations, ...upgradeStationIds])
      const ids = al.stationIds
      const startStationId = animDirection === 'end' ? ids[ids.length - 1] : ids[0]
      const start = pathEl.getPointAtLength(0)

      const durationMs = drawDurationMs(totalLength)
      const anim: LineAnim = {
        kind: 'open', lineId, started: false, createdAt: now, startTime: 0, upgradeStationIds,
        totalLength, durationMs, forwardPathD, reversed,
        existingLen: 0, extAnimFrom: 'junction', startStationId,
        ...leadFor(lineNewStations.has(startStationId) || upgradeStationIds.has(startStationId)),
        stationArriveAt: arrivalTimes(stationDistances, totalLength, durationMs),
        stationPositions, affectedStationIds: lineNewStations,
        stationDistances, stationAppearTimes: new Map(),
        startPoint: { x: start.x, y: start.y },
        runs: measureRuns(pathEl, runRefs.current.get(lineId)),
      }
      applyLine(pathEl, anim, 0)
      applyRuns(anim, runRefs.current.get(lineId), visibleState(anim, 0).visible)
      hideStations(lineNewStations, stationPositions)
      for (const sid of upgradeStationIds) setTransferT(sid, 0)
      holdOld(upgradeStationIds, () => lineId)
      lineAnimRef.current.set(lineId, anim)
    }

    // ── Extended lines ────────────────────────────────────────────────────────
    for (const al of mapState.activeLines) {
      const lineId = al.line.id
      const prevIds = prevLinesRef.current.get(lineId)?.stationIds
      // new line / 一部区間の廃止 は延伸ではない
      if (!prevIds || partialLineIds.has(lineId) || instantLineIds.has(lineId)) continue
      const added = al.stationIds.filter(id => !prevIds.includes(id))
      // 駅が増えていない(変化なし・駅の廃止など)。
      // 並びが長くなっていれば、既存の駅へつなぐだけの延伸(環状線の最後の区間など)なので、線を伸ばす
      if (added.length === 0 && al.stationIds.length <= prevIds.length) continue

      // 両端が変わらず途中に駅が増えた(または駅の数が増えていない) = 駅開業。線は動かさず、駅だけを出現させる
      if (al.stationIds.length <= prevIds.length
        || (al.stationIds[0] === prevIds[0] && al.stationIds[al.stationIds.length - 1] === prevIds[prevIds.length - 1])) {
        const upgrades = upgradesOn(added)
        for (const sid of added) {
          const s = stationMap.get(sid)
          const isNew = newStationIds.has(sid), upgrade = upgrades.has(sid)
          if (!s || (!isNew && !upgrade) || dotAnimRef.current.has(sid)) continue
          const pos = { x: s.x, y: s.y }
          const da: DotAnim = { pos, isNew, upgrade, started: false, createdAt: now, startTime: 0, focus: blankFocus }
          dotAnimRef.current.set(sid, da)
          newStationAnims.push(da)
          if (isNew) setStationT(sid, 0, pos)
          if (upgrade) { setTransferT(sid, 0); holdOld([sid], x => `dot:${x}`) }
        }
        continue
      }

      const pathEl = pathRefs.current.get(lineId)
      if (!pathEl) continue

      // direction: 'end' if new stations appended, 'start' if prepended
      const extDir = al.stationIds[0] === prevIds[0] ? 'end' : 'start'
      const junctionId = extDir === 'end' ? prevIds[prevIds.length - 1] : prevIds[0]
      const newStIds   = al.stationIds.filter(id => !prevIds.includes(id))
      const tipId      = extDir === 'end' ? al.stationIds[al.stationIds.length - 1] : al.stationIds[0]

      const geo      = geometries.find(g => g.lineId === lineId)
      const animFrom = geo?.extAnimFrom ?? 'junction'

      const forwardPathD = pathEl.getAttribute('d') ?? ''
      let reversed = false
      // Reverse for 'start' extensions so the new segment is always at the path's end.
      if (extDir === 'start') {
        const pts = buildLinePoints(al.stationIds, stationMap, geo).reverse()
        pathEl.setAttribute('d', linePath(pts, st.scale))
        reversed = true
      }

      const totalLength = pathEl.getTotalLength()
      const junctionSt  = stationMap.get(junctionId)
      // 駅の位置は、パスの向きの順にたどって求める。延伸先が同じ路線の駅(環状線や、途中駅への接続)でも、
      // 既存部分にあるその駅の位置と取り違えない
      const orderIds = reversed ? [...al.stationIds].reverse() : al.stationIds
      const addedCount = al.stationIds.length - prevIds.length
      const dists: number[] = []
      let walked = 0
      for (const sid of orderIds) {
        const s = stationMap.get(sid)
        if (s) walked = findDistOnPath(pathEl, s.x, s.y, walked)
        dists.push(walked)
      }
      const junctionIdx = orderIds.length - 1 - addedCount
      const existingLen = junctionSt ? dists[junctionIdx] ?? 0 : 0

      // station distances from the animation start point
      const stationDistances = new Map<string, number>()
      for (const sid of newStIds) {
        const s = stationMap.get(sid)
        if (!s) continue
        const distOnPath = dists[orderIds.lastIndexOf(sid)] ?? 0
        stationDistances.set(sid, animFrom === 'tip' ? totalLength - distOnPath : distOnPath - existingLen)
      }

      const lineNewSts       = new Set(newStIds.filter(id => newStationIds.has(id)))
      const upgradeStationIds = upgradesOn(newStIds)
      const stationPositions = positionsOf([...lineNewSts, ...upgradeStationIds])
      const startStationId   = animFrom === 'tip' ? tipId : junctionId   // junction is never "new", tip might be
      const start = pathEl.getPointAtLength(animFrom === 'tip' ? totalLength : existingLen)

      const durationMs = drawDurationMs(totalLength - existingLen)
      const anim: LineAnim = {
        kind: 'extend', lineId, started: false, createdAt: now, startTime: 0, upgradeStationIds,
        totalLength, durationMs, forwardPathD, reversed,
        existingLen, extAnimFrom: animFrom, startStationId,
        ...leadFor(lineNewSts.has(startStationId) || upgradeStationIds.has(startStationId)),
        stationArriveAt: arrivalTimes(stationDistances, totalLength - existingLen, durationMs),
        stationPositions, affectedStationIds: lineNewSts,
        stationDistances, stationAppearTimes: new Map(),
        startPoint: { x: start.x, y: start.y },
        runs: measureRuns(pathEl, runRefs.current.get(lineId)),
      }
      applyLine(pathEl, anim, 0)
      applyRuns(anim, runRefs.current.get(lineId), visibleState(anim, 0).visible)
      hideStations(lineNewSts, stationPositions)
      for (const sid of upgradeStationIds) setTransferT(sid, 0)
      holdOld(upgradeStationIds, () => lineId)
      lineAnimRef.current.set(lineId, anim)
    }
    // ── 乗換駅の見た目(まとまり)だけが変わった: 新しい印を出現させる(描き終わるまで、元の印を下に出しておく) ──
    for (const u of su.units) {
      const sid = u.labelStationId
      const old = prevUnitsRef.current?.unitOf(sid)
      if (!u.isTransfer || !old?.isTransfer || old.sig === u.sig) continue
      if (old.memberIds.join('|') !== u.memberIds.join('|') || old.colors.join('|') !== u.colors.join('|')) continue
      if (u.memberIds.some(m => dotAnimRef.current.has(m))) continue
      if ([...lineAnimRef.current.values()].some(a => u.memberIds.some(m => a.upgradeStationIds.has(m)))) continue
      const s = stationMap.get(sid)
      if (!s) continue
      const da: DotAnim = { pos: { x: s.x, y: s.y }, isNew: false, upgrade: true, started: false, createdAt: now, startTime: 0, focus: blankFocus }
      dotAnimRef.current.set(sid, da)
      newStationAnims.push(da)
      setTransferT(sid, 0)
      holdOld([sid], x => `dot:${x}`)
    }
    if (holds.length > 0) setTransferGhosts(prev => [...prev, ...holds])

    // ── Closed lines: 直前の状態から、消えていく線(ゴースト)を作る ─────────────
    const newClosingLines: ClosingLine[] = []

    // ── 一部区間の廃止: 直前にあって今は無い「駅と駅のつながり」だけを消す ───────
    if (partialCloses.length > 0) {
      const linkKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`)
      const currentLinks = new Set<string>()
      for (const al of mapState.activeLines) {
        for (let k = 0; k < al.stationIds.length - 1; k++) currentLinks.add(linkKey(al.stationIds[k], al.stationIds[k + 1]))
      }
      for (const sc of partialCloses) {
        const prev = prevLinesRef.current.get(sc.lineId)
        if (!prev) continue
        const P = prev.stationIds
        const geo = geometries.find(g => g.lineId === sc.lineId)
        const gone = (k: number) => !currentLinks.has(linkKey(P[k], P[k + 1]))
        let k = 0
        while (k < P.length - 1) {
          if (!gone(k)) { k++; continue }
          let e = k
          while (e < P.length - 1 && gone(e)) e++
          const sectionIds = P.slice(k, e + 1)   // 消える区間の駅(両端を含む)
          const pts = buildLinePoints(sectionIds, stationMap, geo)
          if (pts.length >= 2) {
            // 消去は d の末尾から進む。始点側から消すなら向きを逆にする
            newClosingLines.push({
              animId: `close-${sc.lineId}-${k}-${Math.round(now)}`,
              lineId: sc.lineId, color: prev.color,
              pathD: linePath(sc.eraseFrom === 'start' ? [...pts].reverse() : pts, st.scale),
              layers: lineRuns(pts, st.scale).flatMap(r => runLayers(r, prev.color, st)),
              grayLayers: lineRuns(pts, st.scale).flatMap(r => runLayers(r, CLOSE_GRAY_COLOR, st)),
              stationIds: sectionIds.filter(sid => !currentStationIds.has(sid)),
              pathStationIds: sectionIds,
            })
          }
          k = e
        }
      }
    }

    // ── 区間の置き換え(塗り替え): 元の路線から外れた区間の線を、しばらく残しておく ──────
    // なぞる場合: 置き換える路線が上をなぞって伸び終わるまで、その下に出しておく
    // 一括の場合: 新しい線の上に重ねて、だんだん薄くして消す
    // 一括の塗り替えは、元の路線ごとにまとめる。同じ路線の複数の区間を同時に塗り替えると、
    // 2つ目からは、同じ変化の中でできた「残り側の路線」の区間として伝わってくるので、元の路線までたどる
    const tailOwner = new Map(swaps.flatMap(sw => (sw.tailLineId ? [[sw.tailLineId, sw.lineId] as const] : [])))
    const swapSource = (id: string) => {
      for (let n = 0; n < 50 && !prevLinesRef.current.has(id) && tailOwner.has(id); n++) id = tailOwner.get(id)!
      return id
    }
    const swapGroups: { lineId: string; own: Set<string>; by: string[]; instant: boolean }[] = []
    for (const sw of swaps) {
      const lineId = sw.instant ? swapSource(sw.lineId) : sw.lineId
      let g = sw.instant ? swapGroups.find(x => x.instant && x.lineId === lineId) : undefined
      if (!g) { g = { lineId, own: new Set([lineId]), by: [], instant: !!sw.instant }; swapGroups.push(g) }
      g.own.add(sw.lineId)
      if (sw.tailLineId) g.own.add(sw.tailLineId)
      g.by.push(sw.byLineId)
    }
    // 路線名の変更: 路線の全区間を、同じ路線の新しい見た目へ切り替える
    for (const id of lineRenames ?? []) {
      if (prevLinesRef.current.has(id) && !lineAnimRef.current.has(id)) swapGroups.push({ lineId: id, own: new Set(), by: [id], instant: true })
    }
    for (const sw of swapGroups) {
      const prev = prevLinesRef.current.get(sw.lineId)
      if (!prev) continue
      if (!sw.instant && lineAnimRef.current.get(sw.by[0])?.createdAt !== now) continue   // なぞる線が無ければ、すぐ切り替える
      const linkKey = (a: string, b: string) => `${a}|${b}`
      const kept = new Set<string>()
      for (const al of mapState.activeLines) {
        if (!sw.own.has(al.line.id)) continue
        for (let k = 0; k < al.stationIds.length - 1; k++) kept.add(linkKey(al.stationIds[k], al.stationIds[k + 1]))
      }
      const ids = prev.stationIds
      const geo = prevGeometries.find(g => g.lineId === sw.lineId)
      const gone = (k: number) => !kept.has(linkKey(ids[k], ids[k + 1]))
      // 一括の塗り替えで乗換駅になる(印が変わる)駅: 新しい印は隠しておき、元の線が消えるのに合わせて出す
      const upgrades = sw.instant
        ? [...upgradesOn(mapState.activeLines.filter(al => sw.by.includes(al.line.id)).flatMap(al => al.stationIds))] : []
      for (const sid of upgrades) setTransferT(sid, 0)
      let k = 0
      while (k < ids.length - 1) {
        if (!gone(k)) { k++; continue }
        let e = k
        while (e < ids.length - 1 && gone(e)) e++
        const sectionIds = ids.slice(k, e + 1)
        // 区間だけを取り出しても、元の路線の中にあったときと同じ形で描く(両端の曲線の向きを引き継ぐ)
        const headT = segmentTangents(ids, stationMap, geo, k).from, tailT = segmentTangents(ids, stationMap, geo, e - 1).to
        const segOf = (i: number) => geo?.segments.find(sg => sg.fromStationId === ids[i] && sg.toStationId === ids[i + 1])
          ?? { fromStationId: ids[i], toStationId: ids[i + 1], waypoints: [] }
        const sectionGeo: LineGeometry = { ...(geo ?? { lineId: sw.lineId }), segments: sectionIds.slice(0, -1).map((_, n) => ({
          ...segOf(k + n),
          ...(n === 0 && headT ? { fromTangent: headT } : {}),
          ...(k + n === e - 1 && tailT ? { toTangent: tailT } : {}),
        })) }
        const pts = buildLinePoints(sectionIds, stationMap, sectionGeo)
        // 区間の駅の、元の見た目(駅の色が、線より先に切り替わって見えないようにする)
        const oldDots: NonNullable<ClosingLine['oldDots']> = []
        const oldUnits: StationUnit[] = []
        for (const sid of new Set(sectionIds)) {
          const pos = stationMap.get(sid)
          const old = prevUnitsRef.current?.unitOf(sid)
          if (!pos) continue
          if (!old?.isTransfer) oldDots.push({ sid, x: pos.x, y: pos.y, color: prev.color })
          else if (sw.instant && !oldUnits.some(u => u.key === old.key)) oldUnits.push(old)
        }
        if (pts.length >= 2) {
          const animId = `swap-${sw.lineId}-${k}-${Math.round(now)}`
          newClosingLines.push({
            animId, lineId: sw.lineId, color: prev.color,
            pathD: linePath(pts, st.scale),
            layers: lineRuns(pts, st.scale).flatMap(r => runLayers(r, prev.color, st)),
            stationIds: [], pathStationIds: sectionIds, oldDots, oldUnits,
            ...(sw.instant ? { fade: true } : { holdFor: sw.by[0] }),
          })
          if (sw.instant) fadeRef.current.set(animId, { started: false, createdAt: now, startTime: 0, upgrades })
        }
        k = e
      }
    }

    for (const [lineId, prev] of prevLinesRef.current) {
      if (currentLines.has(lineId) || partialLineIds.has(lineId)) continue
      const geo = geometries.find(g => g.lineId === lineId)
      const pts = buildLinePoints(prev.stationIds, stationMap, geo)
      if (pts.length < 2) continue
      // 消去は d の末尾から進む。'start' から消すなら向きを逆にする
      const eraseFrom = geo?.closeAnimDirection ?? 'end'
      const pathD = linePath(eraseFrom === 'start' ? [...pts].reverse() : pts, st.scale)
      newClosingLines.push({
        animId: `close-${lineId}-${Math.round(now)}`,
        lineId, color: prev.color, pathD,
        layers: lineRuns(pts, st.scale).flatMap(r => runLayers(r, prev.color, st)),
        grayLayers: lineRuns(pts, st.scale).flatMap(r => runLayers(r, CLOSE_GRAY_COLOR, st)),
        stationIds: prev.stationIds.filter(sid => !currentStationIds.has(sid)),
        pathStationIds: prev.stationIds,
      })
    }
    // ── 路線タイプの変更: 区間の始点から終点へ、新しい見た目で塗り替える ──────────
    for (const sc of styleChanges ?? []) {
      const al = mapState.activeLines.find(l => l.line.id === sc.lineId)
      const prev = prevLinesRef.current.get(sc.lineId)
      const pathEl = pathRefs.current.get(sc.lineId)
      // 同時に開業・延伸などで動いている路線は、そちらのアニメーションに任せる
      if (!al || !prev || !pathEl || lineAnimRef.current.has(sc.lineId) || partialLineIds.has(sc.lineId)) continue
      const from = sc.fromPoint ?? stationMap.get(sc.fromStationId), to = sc.toPoint ?? stationMap.get(sc.toStationId)
      if (!from || !to) continue
      const totalLength = pathEl.getTotalLength()
      const a0 = findDistOnPath(pathEl, from.x, from.y)
      const b0 = findDistOnPath(pathEl, to.x, to.y)
      if (Math.abs(b0 - a0) < 0.01) continue
      // 環状線で、継ぎ目(線の始点 = 終点)をまたぐ側の区間: a0 から b0 へ、b0 のない向きへ進んで継ぎ目を越える。
      // 継ぎ目の先を「全長 + 距離」として、1続きの範囲で表す
      const first = pathEl.getPointAtLength(0), last = pathEl.getPointAtLength(totalLength)
      const wrapT = sc.wrap && Math.hypot(first.x - last.x, first.y - last.y) < st.lineWidth ? totalLength : undefined
      const a1 = wrapT && a0 < b0 ? a0 + wrapT : a0, b1 = wrapT && a0 > b0 ? b0 + wrapT : b0
      const real = (x: number) => (wrapT && x > wrapT ? x - wrapT : x)
      const oldPts = buildLinePoints(prev.stationIds, stationMap, prevGeometries.find(g => g.lineId === sc.lineId))
      const newPts = buildLinePoints(al.stationIds, stationMap, geometries.find(g => g.lineId === sc.lineId))
      const oldRuns = lineRuns(oldPts, st.scale), newRuns = lineRuns(newPts, st.scale)
      // 見た目が変わっていなければ何もしない(同じステップのまま描き直されたときなど)
      const sig = (runs: typeof oldRuns) => runs.map(r => `${r.style}:${r.d}`).join('|')
      if (sig(oldRuns) === sig(newRuns)) continue
      // 区間のすぐ外に部分開業線があると、そこには通常の線へなめらかにつながる境目ができる(または無くなる)。
      // 境目の部分も塗り替えの範囲に含めて、線の進みに合わせて変わるようにする
      let lo = Math.min(a1, b1), hi = Math.max(a1, b1)
      {
        // 境目の長さ(線の太さの3倍) + 線端の丸みのぶん
        const taper = 4 * st.lineWidth
        let extLo = 0, extHi = 0
        for (const runs of [oldRuns, newRuns]) {
          for (const r of runSpans(runs, totalLength)) {
            if (r.style !== 'partial') continue
            if (Math.abs(r.b - real(lo)) < 1) extLo = Math.max(extLo, Math.min(taper, r.b - r.a))
            if (Math.abs(r.a - real(hi)) < 1) extHi = Math.max(extHi, Math.min(taper, r.b - r.a))
          }
        }
        lo = Math.max(0, lo - extLo)
        hi = Math.min(wrapT ? 2 * wrapT : totalLength, hi + extHi)
      }
      const [a, b] = a1 <= b1 ? [lo, hi] : [hi, lo]
      const start = pathEl.getPointAtLength(real(a))
      const anim: LineAnim = {
        kind: 'restyle', lineId: sc.lineId, started: false, createdAt: now, startTime: 0, upgradeStationIds: new Set(),
        totalLength, durationMs: drawDurationMs(Math.abs(b - a)),
        forwardPathD: pathEl.getAttribute('d') ?? '', reversed: false,
        existingLen: 0, extAnimFrom: 'junction',
        startStationId: '', phaseAMs: 0, beatMs: 0, stationArriveAt: new Map(),
        stationPositions: new Map(), affectedStationIds: new Set(),
        stationDistances: new Map(), stationAppearTimes: new Map(),
        startPoint: { x: start.x, y: start.y },
        runs: measureRuns(pathEl, runRefs.current.get(sc.lineId)),
        range: [a, b], wrapT,
      }
      applyRuns(anim, runRefs.current.get(sc.lineId), visibleState(anim, 0).visible)
      lineAnimRef.current.set(sc.lineId, anim)
      // その下に、古い見た目の線を置いておく(塗り替えに合わせて消えていく)
      newClosingLines.push({
        animId: `restyle-${sc.lineId}-${Math.round(now)}`,
        lineId: sc.lineId, color: prev.color,
        pathD: linePath(oldPts, st.scale),
        layers: oldRuns.flatMap(r => runLayers(r, prev.color, st)),
        stationIds: [],
        restyle: { a, b, wrap: !!wrapT },
      })
    }

    if (newClosingLines.length > 0) setClosingLines(prev => [...prev, ...newClosingLines])

    // ── 廃駅: 路線は残り、駅だけが無くなった → 駅を出現の逆で消す ─────────────────
    {
      const closingIds = new Set(newClosingLines.flatMap(cl => cl.stationIds))
      const leaving: { id: string; color: string }[] = []
      for (const sid of prevStationIdsRef.current) {
        if (currentStationIds.has(sid) || closingIds.has(sid) || dotAnimRef.current.has(sid)) continue
        const s = stationMap.get(sid)
        if (!s) continue
        const color = [...prevLinesRef.current.values()].find(l => l.stationIds.includes(sid))?.color ?? '#334155'
        leaving.push({ id: sid, color })
        const da: DotAnim = {
          pos: { x: s.x, y: s.y }, isNew: false, upgrade: false, leaving: true,
          started: false, createdAt: now, startTime: 0, focus: blankFocus,
        }
        dotAnimRef.current.set(sid, da)
        newStationAnims.push(da)
      }
      if (leaving.length > 0) setLeavingStations(prev => [...prev.filter(x => !leaving.some(l => l.id === x.id)), ...leaving])
    }

    // ── 廃止で解除される乗換駅: 古い印を残しておき、消去の先端が来たら消す ──────────
    {
      const prevUnits = prevUnitsRef.current
      const sigOf = (u: StationUnit | undefined) => (u?.isTransfer ? u.sig : '')
      const ghosts: TransferGhost[] = []
      const taken = new Set<string>()
      for (const cl of newClosingLines) {
        if (cl.holdFor || cl.fade) continue   // 置き換えられる区間の線は、消去のアニメーションをしない
        for (const sid of cl.pathStationIds ?? []) {
          const old = prevUnits?.unitOf(sid)
          if (!old?.isTransfer || taken.has(old.key)) continue
          // 残った駅のうち、今もまとまりに入っている駅(あれば、そのまとまりが新しい見た目)
          const rest = old.memberIds.find(m => su.unitOf(m))
          const cur = rest ? su.unitOf(rest) : undefined
          if (sigOf(old) === sigOf(cur)) continue
          taken.add(old.key)
          const nextMember = cur?.isTransfer ? rest : undefined
          ghosts.push({ id: `tg-${old.key}-${Math.round(now)}`, unit: old, animId: cl.animId, atStationId: sid, nextMember })
          if (nextMember) setTransferT(nextMember, 0)   // 新しい印は、古い印が消えるまで隠しておく
        }
      }
      if (ghosts.length > 0) setTransferGhosts(prev => [...prev, ...ghosts])
    }

    // ── 駅の変更: 前からある駅の名前・状態(営業・休止)が変わった ──────────────
    const renamed: Record<string, StationShown> = {}
    for (const [sid, cur] of currentNames) {
      const before = prevNamesRef.current.get(sid)
      const s = stationMap.get(sid)
      // 駅名を出している駅だけが対象(座標違いの乗換駅では、まとまりの中の1駅だけが駅名を持つ)
      if (before === undefined || !s || !su.showsLabel(sid)) continue
      const nameChanged = before.name !== cur.name
      if (!nameChanged && !!before.suspended === !!cur.suspended) continue
      const la: LabelAnim = {
        pos: { x: s.x, y: s.y }, started: false, createdAt: now, startTime: 0, phase: 'out', focus: blankFocus,
        stateOnly: !nameChanged,
        outMs: nameChanged ? Math.max(400, 110 * [...before.name].length) : 0,
        inMs:  nameChanged ? Math.max(500, 130 * [...cur.name].length) : 600,
      }
      labelAnimRef.current.set(sid, la)
      newStationAnims.push(la)
      renamed[sid] = before   // まず古い駅名・状態を表示しておき、カメラが着いてから切り替える
    }
    if (Object.keys(renamed).length > 0) setOldNames(prev => ({ ...prev, ...renamed }))

    // ── 駅の変化(開業・廃止・変更)の始め方を決める ─────────────────────────────
    // 同時に動く線があり、駅がその線の動く範囲の上にあるなら、線の先端が届いたときに始める
    const stationIdOf = new Map<StationAnimBase, string>()
    for (const [sid, a] of dotAnimRef.current) stationIdOf.set(a, sid)
    for (const [sid, a] of labelAnimRef.current) stationIdOf.set(a, sid)
    for (const a of newStationAnims) {
      const sid = stationIdOf.get(a)
      if (!sid) continue
      // 座標違いの乗換駅は、まとまりの中のどの駅がその線の上にあってもよい
      const members = [...new Set([sid, ...(su.unitOf(sid)?.memberIds ?? []), ...(prevUnitsRef.current?.unitOf(sid)?.memberIds ?? [])])]
      for (const [key, la] of lineAnimRef.current) {
        if (la.createdAt !== now || isGhostKind(la.kind)) continue   // この回に動き出す線だけ
        const pathEl = pathRefs.current.get(key)
        const curIds = mapState.activeLines.find(l => l.line.id === la.lineId)?.stationIds
        const oldIds = prevLinesRef.current.get(la.lineId)?.stationIds
        const m = members.find(x => curIds?.includes(x) || oldIds?.includes(x))
        const pos = m ? stationMap.get(m) : undefined
        if (!pathEl || !pos) continue
        const [lo, hi] = la.range ? [Math.min(...la.range), Math.max(...la.range)]
          : la.kind === 'extend' ? [la.existingLen, la.totalLength] : [0, la.totalLength]
        let dist = findDistOnPath(pathEl, pos.x, pos.y, la.kind === 'extend' ? Math.max(0, la.existingLen - 1) : 0)
        const pt = pathEl.getPointAtLength(dist)
        if (la.wrapT && dist < lo - 1) dist += la.wrapT   // 継ぎ目の先にある駅
        if (Math.hypot(pt.x - pos.x, pt.y - pos.y) > st.lineWidth || dist < lo - 1 || dist > hi + 1) continue
        a.trigger = { animKey: key, dist }
        // 駅の変化は、線の先端が届く瞬間にちょうど終わらせる。変化にかかる時間より先端が早く届く駅
        // (区間の始点の駅など)があれば、そのぶん線が動き出すのを遅らせる
        {
          const need = 'outMs' in a ? ((a as LabelAnim).stateOnly ? 0 : (a as LabelAnim).outMs + (a as LabelAnim).inMs) : P.stationArriveMs
          const dir = la.range ? Math.sign(la.range[1] - la.range[0]) || 1 : la.kind === 'extend' && la.extAnimFrom === 'tip' ? -1 : 1
          const reached = (ms: number) => (visibleState(la, trapezoidProgress(ms, la.durationMs, P.animRampMs)).tip - dist) * dir >= -TIP_REACH_EPS
          // 線が動き出してから、先端がこの駅に届くまでの時間
          let lo2 = 0, hi2 = la.durationMs
          if (reached(0)) hi2 = 0
          else for (let n = 0; n < 20; n++) { const mid = (lo2 + hi2) / 2; if (reached(mid)) hi2 = mid; else lo2 = mid }
          const wait = need - hi2 - (la.phaseAMs + la.beatMs)
          if (wait > 0) la.beatMs += wait
        }
        break
      }
      // 消えていく線(廃止)が通る駅: 線の準備ができてから、線の上での位置を求める
      if (!a.trigger) {
        for (const c of newClosingLines) {
          const m = c.restyle || c.holdFor || c.fade ? undefined : members.find(x => c.pathStationIds?.includes(x))
          const pos = m ? stationMap.get(m) : undefined
          if (pos) { a.trigger = { animKey: c.animId, at: { x: pos.x, y: pos.y } }; break }
        }
      }
    }
    // それ以外の駅: カメラを、全部の駅が画面に収まる位置と拡大率にして、同時に変化させる
    {
      const free = newStationAnims.filter(a => !a.trigger)
      if (free.length > 0) {
        const xs = free.map(a => a.pos.x), ys = free.map(a => a.pos.y)
        const bw = Math.max(...xs) - Math.min(...xs), bh = Math.max(...ys) - Math.min(...ys)
        const pad = 90 * st.scale   // 駅名や印が切れないための余白
        const { vbW, vbH } = vbRef.current
        const z = Math.max(1, Math.min(zoom, vbW / (bw + 2 * pad), vbH / (bh + 2 * pad)))
        const focus = { x: (Math.max(...xs) + Math.min(...xs)) / 2, y: (Math.max(...ys) + Math.min(...ys)) / 2, z }
        for (const a of free) a.focus = focus
      }
    }

    // ── 駅名の位置の移動: 前からある駅の駅名の位置が変わった → 元の位置から新しい位置へ動かす ──
    for (const [sid, cur] of currentOffsets) {
      const before = prevOffsetsRef.current.get(sid)
      if (!before || (before.dx === cur.dx && before.dy === cur.dy)) continue
      const dx = (before.dx - cur.dx) * st.scale, dy = (before.dy - cur.dy) * st.scale
      setLabelShift(sid, dx, dy)   // まず元の位置に見せておく
      // 同時に駅名が変わる駅: 位置は動かさず、古い駅名を元の位置で消してから、新しい駅名を新しい位置に出す
      const la = labelAnimRef.current.get(sid)
      if (la && la.createdAt === now && !la.stateOnly) { la.oldShift = { dx, dy }; continue }
      labelMoveRef.current.set(sid, { dx, dy, start: now })
    }

    remember()
    syncMinimap()

    // ── 路線記号: 新しくできた・位置や見た目が変わった記号は、いったん隠して出現させる。古い記号は先に消す ──
    {
      const swapStep = fadeRef.current.size > 0
      const ghosts: (MapBadge & { id: string })[] = []
      for (const b of badges) {
        if (prevBadges.get(b.key)?.sig === b.sig) continue
        badgeAnimRef.current.set(b.key, { lineId: b.lineId, end: b.end, started: false, startTime: 0 })
        setBadgeT(b.key, 0)
      }
      for (const [key, before] of prevBadges) {
        if (badges.find(b => b.key === key)?.sig === before.sig) continue
        const id = `${key}@${Math.round(now)}`
        badgeGhostRef.current.set(id, { createdAt: now, swap: swapStep && !lineAnimRef.current.has(before.lineId) })
        ghosts.push({ ...before, id })
      }
      if (ghosts.length > 0) setBadgeGhosts(prev => [...prev, ...ghosts])
    }

    const busy = () => lineAnimRef.current.size > 0 || labelAnimRef.current.size > 0 || dotAnimRef.current.size > 0
      || labelMoveRef.current.size > 0 || !!morphRef.current || fadeRef.current.size > 0
      || badgeAnimRef.current.size > 0 || badgeGhostRef.current.size > 0
    if (busy()) runRaf()
    else if (newClosingLines.length === 0) {
      // 動かすものが何もない → すぐ完了を知らせる
      queueMicrotask(() => { if (!busy()) onDoneRef.current?.() })
    }
  }, [mapState, animated])

  // ── useLayoutEffect: set up closing line animations after mount ───────────
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    if (!animated) return
    const now = performance.now()

    for (const cl of closingLines) {
      if (lineAnimRef.current.has(cl.animId)) continue  // already set up
      if (cl.holdFor || cl.fade) continue               // 置き換えられる区間の線は、消去のアニメーションをしない
      const pathEl = closingPathRefs.current.get(cl.animId)
      if (!pathEl) continue

      const totalLength = pathEl.getTotalLength()
      // この線の廃止で解除される乗換駅: 消去の先端がその駅に来たら、古い印を消し始める
      for (const g of transferGhosts) {
        if (g.animId !== cl.animId || ghostRunRef.current.has(g.id)) continue
        const s = stationMap.get(g.atStationId)
        ghostRunRef.current.set(g.id, {
          animId: g.animId, nextMember: g.nextMember,
          dist: s ? findDistOnPath(pathEl, s.x, s.y) : totalLength,
        })
      }
      // この線の消去に合わせて変化する駅(残る駅の改称など): 線の上での位置を求める
      if (!cl.restyle) {
        for (const a of [...labelAnimRef.current.values(), ...dotAnimRef.current.values()]) {
          if (a.trigger?.animKey === cl.animId && a.trigger.dist === undefined) {
            const at = a.trigger.at ?? a.pos
            a.trigger.dist = findDistOnPath(pathEl, at.x, at.y)
          }
        }
      }
      const stationPositions = new Map<string, Pos>()
      const stationDistances = new Map<string, number>()
      for (const sid of cl.stationIds) {
        const s = stationMap.get(sid)
        if (!s) continue
        stationPositions.set(sid, { x: s.x, y: s.y })
        stationDistances.set(sid, findDistOnPath(pathEl, s.x, s.y))
      }
      if (cl.restyle) {
        // 路線タイプ変更の、古い見た目の線: 区間の始点から終点へ消えていく
        // 古い線のパスは今の線と同じ形なので、同じ距離がそのまま使える
        const wrapT = cl.restyle.wrap ? totalLength : undefined
        const a = wrapT ? cl.restyle.a : Math.min(cl.restyle.a, totalLength), b = wrapT ? cl.restyle.b : Math.min(cl.restyle.b, totalLength)
        const startPt = pathEl.getPointAtLength(wrapT && a > wrapT ? a - wrapT : a)
        // 新しい見た目の線が動き出すのを待つ場合(始点の駅の変化を先に済ませる)は、同じだけ待つ
        const fresh = lineAnimRef.current.get(cl.lineId)
        const anim: LineAnim = {
          kind: 'restyleOld', lineId: cl.lineId, started: false, createdAt: now, startTime: 0, upgradeStationIds: new Set(),
          totalLength, durationMs: drawDurationMs(Math.abs(b - a)),
          forwardPathD: cl.pathD, reversed: false,
          existingLen: 0, extAnimFrom: 'junction',
          startStationId: '', phaseAMs: 0, beatMs: fresh?.kind === 'restyle' ? fresh.phaseAMs + fresh.beatMs : 0, stationArriveAt: new Map(),
          stationPositions, affectedStationIds: new Set(),
          stationDistances, stationAppearTimes: new Map(),
          startPoint: { x: startPt.x, y: startPt.y },
          runs: measureRuns(pathEl, closingRunRefs.current.get(cl.animId)),
          range: [a, b], wrapT,
        }
        applyRuns(anim, closingRunRefs.current.get(cl.animId), visibleState(anim, 0).visible)
        lineAnimRef.current.set(cl.animId, anim)
        continue
      }
      const start = pathEl.getPointAtLength(totalLength)

      const anim: LineAnim = {
        kind: 'close', lineId: cl.lineId, started: false, createdAt: now, startTime: 0, upgradeStationIds: new Set(),
        totalLength, durationMs: drawDurationMs(totalLength),
        forwardPathD: cl.pathD, reversed: false,
        existingLen: 0, extAnimFrom: 'junction',
        startStationId: '', phaseAMs: 0, beatMs: 0, stationArriveAt: new Map(),
        stationPositions,
        affectedStationIds: new Set(cl.stationIds),
        stationDistances,
        stationAppearTimes: new Map(),
        startPoint: { x: start.x, y: start.y },
        runs: measureRuns(pathEl, closingRunRefs.current.get(cl.animId)),
      }
      applyLine(pathEl, anim, 0)
      lineAnimRef.current.set(cl.animId, anim)
    }
    syncMinimap()

    if (closingLines.length > 0) runRaf()
  }, [closingLines, transferGhosts, animated])

  // 駅名変更: 古い駅名から新しい駅名に差し替えた直後は、画面に出る前に隠しておく(そのあと1文字ずつ出す)
  useLayoutEffect(() => {
    for (const [sid, la] of labelAnimRef.current) {
      if (la.phase === 'in' && !la.stateOnly) setLabelT(sid, Math.min(1, la.inMs > 0 ? (performance.now() - la.startTime) / la.inMs : 1))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [oldNames])

  useEffect(() => stopRaf, [])

  // ── Render ────────────────────────────────────────────────────────────────

  const vbX = -(canvas?.left ?? 0)
  const vbY = -(canvas?.top ?? 0)
  const vbW = 800 + (canvas?.left ?? 0) + (canvas?.right ?? 0)
  const vbH = 550 + (canvas?.top ?? 0) + (canvas?.bottom ?? 0)
  vbRef.current = { vbX, vbY, vbW, vbH }
  closingLinesRef.current = closingLines

  const su = stationUnits(stations, mapState.activeLines)   // 乗換駅のまとまり(座標違いの乗換駅を含む)
  const stationColor = (sid: string) =>
    su.color(sid)
    ?? closingLines.find(cl => cl.stationIds.includes(sid))?.color
    ?? leavingStations.find(l => l.id === sid)?.color
    ?? '#334155'
  // 休止駅か。同じ駅として扱う駅どうしは、駅名を出す駅の状態にそろえる(変更のアニメーション中は古い状態)
  const isSuspended = (sid: string) => {
    const labelId = su.unitOf(sid)?.labelStationId ?? sid
    const old = oldNames[labelId]
    return old ? !!old.suspended : !!(stationMap.get(labelId) ?? stationMap.get(sid))?.suspended
  }
  // 廃線アニメーション中は、消えていく駅も描く
  const closingStationIds = new Set([...closingLines.flatMap(cl => cl.stationIds), ...leavingStations.map(l => l.id)])
  const visibleStations = stations.filter(s => mapState.activeStationIds.has(s.id) || closingStationIds.has(s.id))
  // 駅名を出すか。消えていく駅(今の路線図に無い駅)は、同じ駅として扱う駅がまだ残っていれば出さない
  // (駅名は残る側の駅が出している。まとまりごと消える場合は、その中の1駅だけが出す)
  const groupKeyOf = makeGroupKey(stations)
  const showsLabel = (sid: string) => {
    if (su.unitOf(sid)) return su.showsLabel(sid)
    const key = groupKeyOf(sid)
    const group = visibleStations.filter(x => groupKeyOf(x.id) === key)
    if (stationMap.get(sid)?.ownName) return true
    if (group.some(x => mapState.activeStationIds.has(x.id))) return false
    return (group.find(x => x.id === key) ?? group[0])?.id === sid
  }

  // 乗換駅は路線ごとに別の駅で、座標が同じ駅が重なっている。丸は、同じ位置の駅のうち1つだけ描く
  // (あとから加わった駅の丸が、前からある駅の丸の上に重なって色が変わって見えないようにする)
  const showsDot = (s: Station) => {
    const u = su.unitOf(s.id)
    if (!u) return true
    for (const m of u.memberIds) {
      if (m === s.id) return true
      const o = stationMap.get(m)
      if (o && o.x === s.x && o.y === s.y) return false
    }
    return true
  }

  const miniStroke = vbW / 55

  return (
    <>
    <svg
      viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`}
      className="w-full h-full"
      style={{ background: MAP_BG }}
    >
      {/* Camera-tracked content */}
      <g ref={cameraGroupRef}>
        <BackgroundImages images={backgrounds} />

        {/* 路線タイプ変更の、古い見た目の線。今の線の下に描く
            (新しい見た目の線が、古い線の上をなぞって伸びていくように見える) */}
        {closingLines.filter(cl => cl.restyle || cl.holdFor).map(cl => (
          <g key={cl.animId}>
            <path
              ref={el => setRef(closingPathRefs.current, cl.animId, el)}
              d={cl.pathD} fill="none" stroke="none" />
            {cl.layers.map((l, i) => (
              <LayerPath key={i} layer={l} pathRef={el => setRunRef(closingRunRefs.current, cl.animId, i, el)} />
            ))}
          </g>
        ))}

        {/* 一括の塗り替え: 塗り替える区間の縁取り(線の下に敷く。はじめは見えない) */}
        {closingLines.filter(cl => cl.fade).map(cl => (
          <g key={`ol-${cl.animId}`} data-swap-outline={cl.animId} opacity={0} fill="none" strokeLinecap="round" strokeLinejoin="round">
            <path d={cl.pathD} stroke="#fde047" strokeOpacity={0.7} strokeWidth={st.lineWidth * 2.7} />
            <path d={cl.pathD} stroke="#0f172a" strokeWidth={st.lineWidth * 1.7} />
          </g>
        ))}

        {/* Active lines */}
        {mapState.activeLines.map(({ line, stationIds }) => {
          const geo = geometries.find(g => g.lineId === line.id)
          const pts = buildLinePoints(stationIds, stationMap, geo)
          const layers = lineRuns(pts, st.scale).flatMap(r => runLayers(r, line.color, st))
          return (
            <g key={line.id}>
              {/* 路線全体をつないだ基準線(見えない)。長さの計測・カメラ・ミニマップに使う */}
              <path
                ref={el => setRef(pathRefs.current, line.id, el)}
                d={linePath(pts, st.scale)} fill="none" stroke="none" />
              {/* 実際に見える線(路線タイプごと) */}
              {layers.map((l, i) => (
                <LayerPath key={i} layer={l} pathRef={el => setRunRef(runRefs.current, line.id, i, el)} />
              ))}
            </g>
          )
        })}

        {/* 消えていく線(廃止)。今の線の上に描く */}
        {closingLines.filter(cl => !cl.restyle && !cl.holdFor).map(cl => (
          <g key={cl.animId} data-closing={cl.animId}>
            <path
              ref={el => setRef(closingPathRefs.current, cl.animId, el)}
              d={cl.pathD} fill="none" stroke="none" />
            {/* 一括の塗り替え: 下にある新しい線の色が、縁からにじんで見えないよう、元の色でわずかに太く覆う */}
            {cl.fade && (
              <path d={cl.pathD} fill="none" stroke={cl.color} strokeWidth={st.lineWidth * 1.14} strokeLinecap="round" strokeLinejoin="round" />
            )}
            {/* 廃止: 消える区間の全体を灰色にした線。色の線がこの上で縮む */}
            {cl.grayLayers && (
              <g data-close-gray>
                {cl.grayLayers.map((l, i) => <LayerPath key={i} layer={l} />)}
              </g>
            )}
            {cl.layers.map((l, i) => (
              <LayerPath key={i} layer={l} pathRef={el => setRunRef(closingRunRefs.current, cl.animId, i, el)} />
            ))}
          </g>
        ))}

        {/* Stations */}
        {visibleStations.map(station => {
          const transfer = su.isTransfer(station.id)
          // 駅の変更のアニメーション中は、古い駅名・状態を出しておく
          const shown = oldNames[station.id] ?? station
          const suspended = isSuspended(station.id)
          return (
            <g key={station.id}
              ref={el => { if (el) stationRefs.current.set(station.id, el); else stationRefs.current.delete(station.id) }}>
              {/* 通常駅の丸。乗換駅ではこの上に乗換の印が重なる(印だけを出し入れできるよう、丸は常に描いておく) */}
              <g data-dot>
                {showsDot(station) && <StationDot x={station.x} y={station.y} color={stationColor(station.id)} style={st} suspended={suspended} />}
              </g>
              {showsLabel(station.id) && (
                <g data-label>
                  <StationLabel x={station.x} y={station.y} name={shown.name} reading={shown.reading} transfer={transfer} style={st} shift={station.labelOffset} suspended={suspended} />
                </g>
              )}
            </g>
          )
        })}

        {/* 別の路線に置き換えられる区間の駅の、元の路線の色の丸。今の駅の上に重ねておく */}
        {closingLines.filter(cl => cl.oldDots?.length).map(cl => (
          <g key={`old-${cl.animId}`} data-closing={cl.fade ? cl.animId : undefined} style={{ pointerEvents: 'none' }}>
            {cl.oldDots!.map(d => (
              <g key={d.sid} data-old-dot={cl.holdFor} data-sid={d.sid}>
                <StationDot x={d.x} y={d.y} color={d.color} suspended={isSuspended(d.sid)}
                  // 一括の塗り替えでは、下にある新しい色の丸が縁からにじまないよう、わずかに大きくする
                  style={cl.fade ? { ...st, stationR: st.stationR + st.lineWidth * 0.05 } : st} />
              </g>
            ))}
          </g>
        ))}

        {/* 路線が加わる乗換駅の、元の印。新しい印が出現し終わるまで、その下に出しておく */}
        {transferGhosts.filter(g => g.holdFor).map(g => (
          <g key={g.id} data-transfer-hold style={{ pointerEvents: 'none' }}>
            <TransferMark unit={g.unit} stationMap={stationMap} style={st} suspended={isSuspended(g.unit.labelStationId)} />
          </g>
        ))}
        {/* 乗換駅の印(駅のまとまりごとに1つ。座標が複数あれば、それらをつないだ形) */}
        <TransferMarks units={su.units} stationMap={stationMap} style={st} isSuspended={u => isSuspended(u.labelStationId)} />
        {/* 一括の塗り替えで変わる乗換駅の、元の印。元の線と一緒に薄くなって消える */}
        {closingLines.filter(cl => cl.fade && cl.oldUnits?.length).map(cl => (
          <g key={`oldu-${cl.animId}`} data-closing={cl.animId} data-transfer-hold style={{ pointerEvents: 'none' }}>
            {cl.oldUnits!.map(u => (
              <TransferMark key={u.key} unit={u} stationMap={stationMap} style={st} suspended={isSuspended(u.labelStationId)} />
            ))}
          </g>
        ))}
        {/* 路線記号(路線の両端のそば)。消えていく古い記号を下に、今の記号を上に描く */}
        {badgeGhosts.map(g => (
          <g key={g.id} data-badge-ghost={g.id} style={{ pointerEvents: 'none' }}>
            <MapLineBadge x={g.x} y={g.y} text={g.text} color={g.color} size={g.size} />
          </g>
        ))}
        {badges.map(b => (
          <g key={b.key} data-cx={b.x} data-cy={b.y} style={{ pointerEvents: 'none' }}
            ref={el => { if (el) badgeRefs.current.set(b.key, el); else badgeRefs.current.delete(b.key) }}>
            <MapLineBadge x={b.x} y={b.y} text={b.text} color={b.color} size={b.size} />
          </g>
        ))}
        {/* 廃止で解除される乗換駅の、古い印(消去の先端が来たら消える)。新しい印より後に描く */}
        {transferGhosts.filter(g => !g.holdFor).map(g => (
          <g key={g.id} data-transfer-ghost={g.id} style={{ pointerEvents: 'none' }}>
            <TransferMark unit={g.unit} stationMap={stationMap} style={st} suspended={isSuspended(g.unit.labelStationId)} />
          </g>
        ))}
      </g>
    </svg>

    {/* ミニマップ(右上): 路線網の全体。線の描画範囲は syncMinimap で本体にそろえる */}
    {showMinimap && (mapState.activeLines.length > 0 || closingLines.length > 0) && (
      <div className="absolute top-3 right-3 w-44 portrait:w-28 bg-white/85 backdrop-blur-sm rounded-xl shadow-md p-1.5 pointer-events-none">
        <svg viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`} className="w-full block">
          {mapState.activeLines.map(({ line, stationIds }) => {
            const geo = geometries.find(g => g.lineId === line.id)
            return (
              <path key={line.id}
                ref={el => setRef(miniRefs.current, line.id, el)}
                d={linePath(buildLinePoints(stationIds, stationMap, geo), st.scale)}
                fill="none" stroke={line.color} strokeWidth={miniStroke}
                strokeLinecap="round" strokeLinejoin="round" />
            )
          })}
          {closingLines.filter(cl => !cl.restyle && !cl.holdFor && !cl.fade).map(cl => (
            <path key={cl.animId}
              ref={el => setRef(miniClosingRefs.current, cl.animId, el)}
              d={cl.pathD}
              fill="none" stroke={cl.color} strokeWidth={miniStroke}
              strokeLinecap="round" strokeLinejoin="round" />
          ))}
        </svg>
      </div>
    )}
    </>
  )
}
