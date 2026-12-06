'use client'

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { MapState, Station, LineGeometry, BackgroundImage, CanvasExpansion } from '@/lib/types'
import { buildLinePoints, linePath, lineRuns } from '@/lib/geometry'
import { type AnimParams, DEFAULT_PARAMS } from '@/lib/params'
import BackgroundImages from './BackgroundImages'
import { StationDot, StationLabel, TransferMarks } from './StationMarks'
import { getMapStyle, CASED_INNER } from '@/lib/mapStyle'
import { stationUnits } from '@/lib/stationGroups'

// ── animation constants ───────────────────────────────────────────────────────

// 速さ・時間などの調整値は AnimParams(画面の「設定」で編集)から受け取る
const MIN_DRAW_MS           = 400    // 短い線でも最低これだけかけて描く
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

function findDistOnPath(path: SVGPathElement, x: number, y: number): number {
  const total = path.getTotalLength()
  const N = 300
  let best = 0, bestSq = Infinity
  for (let i = 0; i <= N; i++) {
    const d = (i / N) * total
    const p = path.getPointAtLength(d)
    const sq = (p.x - x) ** 2 + (p.y - y) ** 2
    if (sq < bestSq) { bestSq = sq; best = d }
  }
  let lo = Math.max(0, best - total / N)
  let hi = Math.min(total, best + total / N)
  for (let i = 0; i < 24; i++) {
    const m1 = lo + (hi - lo) / 3, m2 = hi - (hi - lo) / 3
    const p1 = path.getPointAtLength(m1), p2 = path.getPointAtLength(m2)
    if ((p1.x - x) ** 2 + (p1.y - y) ** 2 < (p2.x - x) ** 2 + (p2.y - y) ** 2) hi = m2
    else lo = m1
  }
  return (lo + hi) / 2
}

function scaleTransform(x: number, y: number, s: number): string {
  return `translate(${x},${y}) scale(${s}) translate(${-x},${-y})`
}

type Range = [number, number]

// 表示する区間の一覧 → stroke-dasharray(それ以外は隠す)
function dashFromIntervals(intervals: Range[]): string {
  const parts: number[] = [0]
  let pos = 0
  for (const [a, b] of [...intervals].sort((p, q) => p[0] - q[0])) {
    if (b <= a) continue
    parts.push(Math.max(0, a - pos), b - a)
    pos = b
  }
  parts.push(99999)
  return parts.map(n => n.toFixed(2)).join(' ')
}

// ── types ─────────────────────────────────────────────────────────────────────

interface Pos { x: number; y: number }

// open / extend: drawn 0→totalLength  |  close: drawn totalLength→0
type AnimKind = 'open' | 'extend' | 'close'

// 枠線(cased)の白抜き部分 1区間が、路線全体のパス上のどこに当たるか
interface RunMetric {
  a: number          // 路線パス上の開始距離
  b: number          // 同 終了距離
  sameDir: boolean   // 区間の向きが路線パスの向きと同じか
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
}

// 駅名変更: カメラがその駅へ移動し、今の駅名を最後の文字から消してから、新しい駅名を1文字目から出す
interface LabelAnim {
  pos: Pos
  started: boolean
  createdAt: number
  arrivedAt?: number
  startTime: number          // 今の段階(phase)を始めた時刻
  phase: 'out' | 'in'        // out = 古い駅名を消している / in = 新しい駅名を出している
  outMs: number
  inMs: number
}

// ghost path rendered while a line is closing
interface ClosingLine {
  animId: string
  lineId: string
  color: string
  pathD: string              // 消去の進む向きに合わせた d(末尾から消える)
  casedDs: string[]          // 枠線区間の白抜き部分
  stationIds: string[]       // stations that disappear
}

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
  // 速さ・時間などの調整値(省略時は既定値)
  animParams?: AnimParams
}

export interface SectionCloseHint {
  lineId: string
  tailLineId?: string            // 廃止区間の先に残る側の路線(新しく現れるが、開業アニメーションはしない)
  eraseFrom: 'start' | 'end'     // 消去の開始側(start = 路線の始点に近い側)
}

export default function MapView({
  stations, mapState, geometries, backgrounds, canvas, styleScale, animated = false, onAnimationsDone, showMinimap = false, sectionCloses, animParams,
}: Props) {
  const st = getMapStyle(styleScale)
  const P = animParams ?? DEFAULT_PARAMS
  const stationMap = new Map(stations.map(s => [s.id, s]))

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
  const prevNamesRef      = useRef<Map<string, { name: string; reading?: string }>>(new Map())   // 直前の駅名(駅名変更の検出用)
  const prevUnitSigRef    = useRef<Map<string, string>>(new Map())     // 直前の乗換駅のまとまり(unit key → 構成)
  const labelAnimRef      = useRef<Map<string, LabelAnim>>(new Map())  // stationId → 駅名変更アニメーション
  const rafRef        = useRef<number | null>(null)
  const lastFrameRef  = useRef(0)
  const onDoneRef     = useRef(onAnimationsDone)

  const [closingLines, setClosingLines] = useState<ClosingLine[]>([])
  // 駅名変更のアニメーション中、古い駅名を表示しておく駅(stationId → 古い駅名)
  const [oldNames, setOldNames] = useState<Record<string, { name: string; reading?: string }>>({})

  const cameraGroupRef = useRef<SVGGElement>(null)
  const camRef         = useRef({ x: 0, y: 0, z: 1 })   // カメラの中心(SVG座標)と拡大率
  const vbRef          = useRef({ vbX: 0, vbY: 0, vbW: 800, vbH: 550 })

  useEffect(() => { onDoneRef.current = onAnimationsDone })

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
    const mark = cameraGroupRef.current?.querySelector<SVGGElement>(
      `[data-transfer][data-members~="${sid.replace(/["\\]/g, '\\$&')}"]`)
    if (!mark) return
    const fill = mark.querySelector<SVGElement>('[data-transfer-fill]')
    const ring = mark.querySelector<SVGElement>('[data-transfer-ring]')
    if (t >= 1) {
      if (fill) fill.style.opacity = ''
      if (ring) ring.style.strokeDasharray = ''
      return
    }
    const tt = Math.max(0, t)
    if (fill) fill.style.opacity = String(tt)
    if (ring) ring.style.strokeDasharray = `${tt.toFixed(4)} 1`   // 一周 = 1 (pathLength)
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

  // ── 枠線の白抜き区間を、線の描画の進み具合に合わせて表示する ─────────────────

  function measureRuns(mainEl: SVGPathElement, els: Map<number, SVGPathElement> | undefined): Map<number, RunMetric> {
    const out = new Map<number, RunMetric>()
    if (!els) return out
    for (const [i, el] of els) {
      const len = el.getTotalLength()
      const p0 = el.getPointAtLength(0)
      const p1 = el.getPointAtLength(len)
      const d0 = findDistOnPath(mainEl, p0.x, p0.y)
      const d1 = findDistOnPath(mainEl, p1.x, p1.y)
      out.set(i, { a: Math.min(d0, d1), b: Math.max(d0, d1), sameDir: d0 <= d1 })
    }
    return out
  }

  function applyRuns(anim: LineAnim, els: Map<number, SVGPathElement> | undefined, visible: Range[]) {
    if (!els) return
    for (const [i, m] of anim.runs) {
      const el = els.get(i)
      if (!el) continue
      const local: Range[] = []
      for (const [lo, hi] of visible) {
        const x0 = Math.max(lo, m.a), x1 = Math.min(hi, m.b)
        if (x1 > x0) local.push(m.sameDir ? [x0 - m.a, x1 - m.a] : [m.b - x1, m.b - x0])
      }
      el.style.strokeDasharray = dashFromIntervals(local)
    }
  }

  function clearRuns(els: Map<number, SVGPathElement> | undefined) {
    if (!els) return
    for (const el of els.values()) el.style.strokeDasharray = ''
  }

  // 路線パス上で現在見えている範囲と、描画の先端の位置
  function visibleState(anim: LineAnim, progress: number): { visible: Range[]; tip: number } {
    const total = anim.totalLength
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

  function applyLine(pathEl: SVGPathElement, anim: LineAnim, progress: number) {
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
      const { vbW } = vbRef.current
      const cam = camRef.current

      let anyActive = false
      let anyWaiting = false
      const targets: Pos[] = []   // カメラが向かう先(描画の先端、または次の開始地点)

      // カメラが point に着き、一拍置いたら開始する。開始したら true
      const tryStart = (a: { started: boolean; createdAt: number; arrivedAt?: number; startTime: number }, point: Pos) => {
        const dist = Math.hypot(cam.x - point.x, cam.y - point.y)
        const arrived = dist < 0.04 * (vbW / cam.z) && Math.abs(cam.z - P.cameraZoom) < 0.08 * P.cameraZoom
        if (a.arrivedAt === undefined && (arrived || now - a.createdAt > P.cameraTravelMaxMs)) a.arrivedAt = now
        if (a.arrivedAt !== undefined && now - a.arrivedAt >= P.eventStartDelayMs) {
          a.started = true
          a.startTime = now
          return true
        }
        return false
      }

      for (const [elemId, anim] of lineAnimRef.current) {
        const pathEl = anim.kind === 'close'
          ? closingPathRefs.current.get(elemId)
          : pathRefs.current.get(elemId)
        const runEls = anim.kind === 'close'
          ? closingRunRefs.current.get(elemId)
          : runRefs.current.get(elemId)

        // ── 開始待ち: カメラが開始地点に着くまで描き始めない ───────────────────
        if (!anim.started && !tryStart(anim, anim.startPoint)) {
          targets.push(anim.startPoint)
          anyActive = true
          anyWaiting = true
          continue
        }

        const elapsed  = now - anim.startTime
        const leadMs   = anim.phaseAMs + anim.beatMs   // 始点駅の出現 + 一拍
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

        if (pathEl) {
          applyLine(pathEl, anim, progress)
          applyRuns(anim, runEls, visible)
          try {
            const pt = pathEl.getPointAtLength(Math.max(0, Math.min(tip, anim.totalLength)))
            targets.push({ x: pt.x, y: pt.y })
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

        // ── 通常駅 → 乗換駅: 線の先端が届く瞬間に変わり終わる(駅の出現と同じタイミング) ──
        for (const sid of anim.upgradeStationIds) {
          if (sid === anim.startStationId && anim.phaseAMs > 0) continue   // 始点駅は Phase A で済ませる
          const at = anim.stationArriveAt.get(sid)
          if (at === undefined) continue
          setTransferT(sid, 1 - (at - lineElapsedRaw) / Math.max(1, P.stationArriveMs))
        }

        // ── Completion ────────────────────────────────────────────────────────
        if (elapsed >= TOTAL_MS) {
          if (pathEl) {
            if (anim.reversed) pathEl.setAttribute('d', anim.forwardPathD)
            pathEl.style.strokeDasharray  = ''
            pathEl.style.strokeDashoffset = ''
          }
          clearRuns(runEls)
          if (anim.kind === 'close') {
            // remove ghost (消える駅も一緒に描画対象から外れる)
            setClosingLines(prev => prev.filter(cl => cl.animId !== elemId))
          } else {
            for (const sid of anim.affectedStationIds) setStationT(sid, 1, undefined)
          }
          for (const sid of anim.upgradeStationIds) setTransferT(sid, 1)
          lineAnimRef.current.delete(elemId)
        } else {
          anyActive = true
        }
      }

      // ── 駅名変更: カメラが駅に着いたら、新しい駅名を1文字ずつ出す ──────────
      for (const [sid, la] of labelAnimRef.current) {
        targets.push(la.pos)
        if (!la.started && !tryStart(la, la.pos)) {
          anyActive = true
          anyWaiting = true
          continue
        }
        if (la.phase === 'out') {
          // 古い駅名を、最後の文字から順に消す(出現の逆)
          const p = la.outMs > 0 ? (now - la.startTime) / la.outMs : 1
          setLabelT(sid, Math.max(0, 1 - p))
          if (p >= 1) {
            la.phase = 'in'
            la.startTime = now
            // 新しい駅名に差し替える(差し替え直後は useLayoutEffect で隠す)
            setOldNames(prev => { const next = { ...prev }; delete next[sid]; return next })
          }
          anyActive = true
        } else {
          const t = la.inMs > 0 ? (now - la.startTime) / la.inMs : 1
          setLabelT(sid, t)
          if (t >= 1) labelAnimRef.current.delete(sid)
          else anyActive = true
        }
      }

      // ── Camera: 拡大したまま、描画の先端(または次の開始地点)を追う ──────────
      if (targets.length > 0) {
        const tx = targets.reduce((s, p) => s + p.x, 0) / targets.length
        const ty = targets.reduce((s, p) => s + p.y, 0) / targets.length
        const kz = 1 - Math.exp(-dt / CAMERA_TRAVEL_TAU_MS)
        if (anyWaiting) {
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
        cam.z += (P.cameraZoom - cam.z) * kz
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

  function stopRaf() {
    if (rafRef.current !== null) { cancelAnimationFrame(rafRef.current); rafRef.current = null }
  }

  // 線を描く時間: 画面に映る範囲に対して一定の速さ(路線スケールに比例)になるようにする
  function drawDurationMs(length: number): number {
    const unitsPerMs = P.drawSpeed * (vbRef.current.vbW / P.cameraZoom) * st.scale / 1000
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
    const currentNames = new Map(stations.filter(s => currentStationIds.has(s.id)).map(s => [s.id, { name: s.name, reading: s.reading }]))
    // 乗換駅のまとまりと、その構成(どの駅で成り立っているか)
    const su = stationUnits(stations, mapState.activeLines)
    const unitSig = new Map(su.units.map(u => [u.key, u.isTransfer ? u.memberIds.join('|') : '']))
    const remember = () => {
      prevLinesRef.current      = currentLines
      prevStationIdsRef.current = new Set(currentStationIds)
      prevNamesRef.current      = currentNames
      prevUnitSigRef.current    = unitSig
    }

    if (!animated) {
      // 再生していないとき: アニメーションを打ち切り、全体表示に戻す
      stopRaf()
      resetCamera()
      for (const [elemId, anim] of lineAnimRef.current) {
        const p = anim.kind === 'close' ? closingPathRefs.current.get(elemId) : pathRefs.current.get(elemId)
        if (p) {
          if (anim.reversed) p.setAttribute('d', anim.forwardPathD)
          p.style.strokeDasharray  = ''
          p.style.strokeDashoffset = ''
        }
        clearRuns(anim.kind === 'close' ? closingRunRefs.current.get(elemId) : runRefs.current.get(elemId))
        for (const sid of anim.affectedStationIds) setStationT(sid, 1, undefined)
        for (const sid of anim.upgradeStationIds) setTransferT(sid, 1)
      }
      for (const sid of labelAnimRef.current.keys()) setLabelT(sid, 1)
      labelAnimRef.current = new Map()
      setOldNames({})
      lineAnimRef.current = new Map()
      setClosingLines([])
      remember()
      syncMinimap()
      return
    }

    const newStationIds = new Set([...currentStationIds].filter(id => !prevStationIdsRef.current.has(id)))
    const now = performance.now()

    // 今回、乗換駅になる(または乗換駅のまとまりに新しい座標が加わる)駅。乗換駅の印を出現アニメーションで描く
    const upgradesOn = (ids: Iterable<string>) =>
      new Set([...ids].filter(sid => {
        const u = su.unitOf(sid)
        return !!u && u.isTransfer && prevUnitSigRef.current.get(u.key) !== unitSig.get(u.key)
      }))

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

    // 一部区間の廃止に関わる路線は、開業・延伸・廃線の判定から外して専用に扱う
    const partialCloses   = sectionCloses ?? []
    const partialLineIds  = new Set(partialCloses.map(s => s.lineId))
    const partialTailIds  = new Set(partialCloses.map(s => s.tailLineId).filter((id): id is string => !!id))

    // ── New lines (open) ──────────────────────────────────────────────────────
    for (const al of mapState.activeLines) {
      const lineId = al.line.id
      if (prevLinesRef.current.has(lineId) || partialTailIds.has(lineId)) continue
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
      const stationDistances = new Map<string, number>()
      for (const sid of al.stationIds) {
        const s = stationMap.get(sid)
        if (s) stationDistances.set(sid, findDistOnPath(pathEl, s.x, s.y))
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
      lineAnimRef.current.set(lineId, anim)
    }

    // ── Extended lines ────────────────────────────────────────────────────────
    for (const al of mapState.activeLines) {
      const lineId = al.line.id
      const prevIds = prevLinesRef.current.get(lineId)?.stationIds
      // new line / 駅が増えていない(変化なし・駅の廃止など) / 一部区間の廃止 は延伸ではない
      if (!prevIds || al.stationIds.length <= prevIds.length || partialLineIds.has(lineId)) continue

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
      const existingLen = junctionSt ? findDistOnPath(pathEl, junctionSt.x, junctionSt.y) : 0

      // station distances from the animation start point
      const stationDistances = new Map<string, number>()
      for (const sid of newStIds) {
        const s = stationMap.get(sid)
        if (!s) continue
        const distOnPath = findDistOnPath(pathEl, s.x, s.y)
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
      lineAnimRef.current.set(lineId, anim)
    }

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
              casedDs: lineRuns(pts, st.scale).filter(r => r.style === 'cased').map(r => r.d),
              stationIds: sectionIds.filter(sid => !currentStationIds.has(sid)),
            })
          }
          k = e
        }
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
        casedDs: lineRuns(pts, st.scale).filter(r => r.style === 'cased').map(r => r.d),
        stationIds: prev.stationIds.filter(sid => !currentStationIds.has(sid)),
      })
    }
    if (newClosingLines.length > 0) setClosingLines(prev => [...prev, ...newClosingLines])

    // ── 駅名変更: 前からある駅の名前が変わった ──────────────────────────────
    const renamed: Record<string, { name: string; reading?: string }> = {}
    for (const [sid, cur] of currentNames) {
      const before = prevNamesRef.current.get(sid)
      const s = stationMap.get(sid)
      // 駅名を出している駅だけが対象(座標違いの乗換駅では、まとまりの中の1駅だけが駅名を持つ)
      if (before === undefined || before.name === cur.name || !s || !su.showsLabel(sid)) continue
      labelAnimRef.current.set(sid, {
        pos: { x: s.x, y: s.y }, started: false, createdAt: now, startTime: 0, phase: 'out',
        outMs: Math.max(400, 110 * [...before.name].length),
        inMs:  Math.max(500, 130 * [...cur.name].length),
      })
      renamed[sid] = before   // まず古い駅名を表示しておき、消すアニメーションをする
    }
    if (Object.keys(renamed).length > 0) setOldNames(prev => ({ ...prev, ...renamed }))

    remember()
    syncMinimap()

    if (lineAnimRef.current.size > 0 || labelAnimRef.current.size > 0) runRaf()
    else if (newClosingLines.length === 0) {
      // 動かすものが何もない → すぐ完了を知らせる
      queueMicrotask(() => { if (lineAnimRef.current.size === 0 && labelAnimRef.current.size === 0) onDoneRef.current?.() })
    }
  }, [mapState, animated])

  // ── useLayoutEffect: set up closing line animations after mount ───────────
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    if (!animated) return
    const now = performance.now()

    for (const cl of closingLines) {
      if (lineAnimRef.current.has(cl.animId)) continue  // already set up
      const pathEl = closingPathRefs.current.get(cl.animId)
      if (!pathEl) continue

      const totalLength = pathEl.getTotalLength()
      const stationPositions = new Map<string, Pos>()
      const stationDistances = new Map<string, number>()
      for (const sid of cl.stationIds) {
        const s = stationMap.get(sid)
        if (!s) continue
        stationPositions.set(sid, { x: s.x, y: s.y })
        stationDistances.set(sid, findDistOnPath(pathEl, s.x, s.y))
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
  }, [closingLines, animated])

  // 駅名変更: 古い駅名から新しい駅名に差し替えた直後は、画面に出る前に隠しておく(そのあと1文字ずつ出す)
  useLayoutEffect(() => {
    for (const [sid, la] of labelAnimRef.current) {
      if (la.phase === 'in') setLabelT(sid, Math.min(1, la.inMs > 0 ? (performance.now() - la.startTime) / la.inMs : 1))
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

  const su = stationUnits(stations, mapState.activeLines)   // 乗換駅のまとまり(座標違いの乗換駅を含む)
  const stationColor = (sid: string) =>
    su.color(sid)
    ?? closingLines.find(cl => cl.stationIds.includes(sid))?.color
    ?? '#334155'
  // 廃線アニメーション中は、消えていく駅も描く
  const closingStationIds = new Set(closingLines.flatMap(cl => cl.stationIds))
  const visibleStations = stations.filter(s => mapState.activeStationIds.has(s.id) || closingStationIds.has(s.id))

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

        {/* Active lines */}
        {mapState.activeLines.map(({ line, stationIds }) => {
          const geo = geometries.find(g => g.lineId === line.id)
          const pts = buildLinePoints(stationIds, stationMap, geo)
          const cased = lineRuns(pts, st.scale).filter(r => r.style === 'cased')
          return (
            <g key={line.id}>
              <path
                ref={el => setRef(pathRefs.current, line.id, el)}
                d={linePath(pts, st.scale)} fill="none"
                stroke={line.color} strokeWidth={st.lineWidth}
                strokeLinecap="round" strokeLinejoin="round" />
              {/* 枠線区間: 中を白抜きにする */}
              {cased.map((run, i) => (
                <path key={i}
                  ref={el => setRunRef(runRefs.current, line.id, i, el)}
                  d={run.d} fill="none"
                  stroke={CASED_INNER} strokeWidth={st.casedInnerWidth}
                  strokeLinecap="butt" strokeLinejoin="round" />
              ))}
            </g>
          )
        })}

        {/* Closing line ghosts */}
        {closingLines.map(cl => (
          <g key={cl.animId}>
            <path
              ref={el => setRef(closingPathRefs.current, cl.animId, el)}
              d={cl.pathD} fill="none"
              stroke={cl.color} strokeWidth={st.lineWidth}
              strokeLinecap="round" strokeLinejoin="round" />
            {cl.casedDs.map((d, i) => (
              <path key={i}
                ref={el => setRunRef(closingRunRefs.current, cl.animId, i, el)}
                d={d} fill="none"
                stroke={CASED_INNER} strokeWidth={st.casedInnerWidth}
                strokeLinecap="butt" strokeLinejoin="round" />
            ))}
          </g>
        ))}

        {/* Stations */}
        {visibleStations.map(station => {
          const transfer = su.isTransfer(station.id)
          // 駅名変更のアニメーション中は、古い駅名を出しておく
          const shown = oldNames[station.id] ?? station
          return (
            <g key={station.id}
              ref={el => { if (el) stationRefs.current.set(station.id, el); else stationRefs.current.delete(station.id) }}>
              {/* 通常駅の丸。乗換駅ではこの上に乗換の印が重なる(印だけを出し入れできるよう、丸は常に描いておく) */}
              <g data-dot>
                <StationDot x={station.x} y={station.y} color={stationColor(station.id)} style={st} />
              </g>
              {su.showsLabel(station.id) && (
                <g data-label>
                  <StationLabel x={station.x} y={station.y} name={shown.name} reading={shown.reading} transfer={transfer} style={st} shift={station.labelOffset} />
                </g>
              )}
            </g>
          )
        })}

        {/* 乗換駅の印(駅のまとまりごとに1つ。座標が複数あれば、それらをつないだ形) */}
        <TransferMarks units={su.units} stationMap={stationMap} style={st} />
      </g>
    </svg>

    {/* ミニマップ(右上): 路線網の全体。線の描画範囲は syncMinimap で本体にそろえる */}
    {showMinimap && (mapState.activeLines.length > 0 || closingLines.length > 0) && (
      <div className="absolute top-3 right-3 w-44 bg-white/85 backdrop-blur-sm rounded-xl shadow-md p-1.5 pointer-events-none">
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
          {closingLines.map(cl => (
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
