import type { LineGeometry, LineStyleKind } from './types'
import { LINE_WIDTH_BASE } from './mapStyle'

// wp=true: 中間点(線は通らず、ここで曲がる) / それ以外: 駅・通過点(線が必ず通る)
// pass=true: 通過点(廃止された駅の跡など。駅と同じように線が通る)
// on=true: 線の上に置かれた駅(線の形は変えず、元の形の上に乗っている。路線タイプの境目にはなる)
// style: この点から先の線種(駅 = その駅間の始点側の線種、中間点・通過点 = 指定があれば切り替え)
type Pt = { x: number; y: number; tension?: number; wp?: boolean; pass?: boolean; on?: boolean; style?: LineStyleKind }

// 中間点の tension=1 のとき、角の手前・先それぞれこの距離から曲がり始める(SVG座標単位)
const CORNER_BASE = 20

export function buildLinePoints(
  stationIds: string[],
  stationMap: Map<string, { x: number; y: number }>,
  geo?: LineGeometry
): Pt[] {
  const pts: Pt[] = []
  const segOf = (i: number) => (i >= 0 && i < stationIds.length - 1
    ? geo?.segments.find(g => g.fromStationId === stationIds[i] && g.toStationId === stationIds[i + 1])
    : undefined)
  for (let i = 0; i < stationIds.length; i++) {
    const s = stationMap.get(stationIds[i])
    if (!s) continue
    const seg = segOf(i)
    // 手前の駅間が「形を次の駅間へ続ける」設定なら、この駅は線の上に乗っているだけ(路線の端では通常の駅)
    const on = pts.length > 0 && i < stationIds.length - 1 && !!segOf(i - 1)?.through
    pts.push({ x: s.x, y: s.y, style: seg?.style ?? 'normal', ...(on ? { on: true } : {}) })
    if (seg) {
      for (const wp of seg.waypoints) {
        pts.push(wp.pass
          ? { x: wp.x, y: wp.y, pass: true, style: wp.style }
          : { x: wp.x, y: wp.y, tension: wp.tension, wp: true, style: wp.style })
      }
    }
  }
  return pts
}

const f = (n: number) => String(Math.round(n * 100) / 100)

interface P { x: number; y: number }
// パスを作る部品(直線・2次ベジェ・3次ベジェ)。中心軸からずらした線を作るために覚えておく
type Prim =
  | { k: 'L'; a: P; b: P }
  | { k: 'Q'; a: P; c: P; b: P }
  | { k: 'C'; a: P; c1: P; c2: P; b: P }

// 部品の並びを細かい点の列にする(各点の進行方向つき)
function samplePrims(prims: Prim[]): { x: number; y: number; tx: number; ty: number }[] {
  const out: { x: number; y: number; tx: number; ty: number }[] = []
  let last = { x: 1, y: 0 }
  for (const pr of prims) {
    const steps = pr.k === 'L' ? 1 : 16
    for (let i = 0; i <= steps; i++) {
      const t = i / steps, u = 1 - t
      let x: number, y: number, dx: number, dy: number
      if (pr.k === 'L') {
        x = pr.a.x + (pr.b.x - pr.a.x) * t; y = pr.a.y + (pr.b.y - pr.a.y) * t
        dx = pr.b.x - pr.a.x; dy = pr.b.y - pr.a.y
      } else if (pr.k === 'Q') {
        x = u * u * pr.a.x + 2 * u * t * pr.c.x + t * t * pr.b.x
        y = u * u * pr.a.y + 2 * u * t * pr.c.y + t * t * pr.b.y
        dx = 2 * u * (pr.c.x - pr.a.x) + 2 * t * (pr.b.x - pr.c.x)
        dy = 2 * u * (pr.c.y - pr.a.y) + 2 * t * (pr.b.y - pr.c.y)
      } else {
        x = u ** 3 * pr.a.x + 3 * u * u * t * pr.c1.x + 3 * u * t * t * pr.c2.x + t ** 3 * pr.b.x
        y = u ** 3 * pr.a.y + 3 * u * u * t * pr.c1.y + 3 * u * t * t * pr.c2.y + t ** 3 * pr.b.y
        dx = 3 * u * u * (pr.c1.x - pr.a.x) + 6 * u * t * (pr.c2.x - pr.c1.x) + 3 * t * t * (pr.b.x - pr.c2.x)
        dy = 3 * u * u * (pr.c1.y - pr.a.y) + 6 * u * t * (pr.c2.y - pr.c1.y) + 3 * t * t * (pr.b.y - pr.c2.y)
      }
      const len = Math.hypot(dx, dy)
      if (len > 1e-9) last = { x: dx / len, y: dy / len }   // 向きが決まらない点は、直前の向きを使う
      out.push({ x, y, tx: last.x, ty: last.y })
    }
  }
  return out
}

// 線の中心軸から、進行方向の右側へ幅 reach ぶんの範囲を囲む多角形(切り抜き用)。
// 境目は中心軸そのもの。両端は線端の丸みが入るよう、進行方向へ reach ぶん延ばす
function sideRegion(prims: Prim[], reach: number): string {
  const sp = samplePrims(prims)
  if (sp.length === 0) return ''
  const h = sp[0], e = sp[sp.length - 1]
  const pts = [
    { ...h, x: h.x - h.tx * reach, y: h.y - h.ty * reach },
    ...sp,
    { ...e, x: e.x + e.tx * reach, y: e.y + e.ty * reach },
  ]
  // 画面の座標(y が下向き)で、進行方向の右 = (-ty, tx)
  const center = pts.map(q => `${f(q.x)} ${f(q.y)}`)
  const outer  = pts.map(q => `${f(q.x - q.ty * reach)} ${f(q.y + q.tx * reach)}`).reverse()
  return `M ${[...center, ...outer].join(' L ')} Z`
}


// 駅 p における接線ベクトル(Catmull-Rom の (next - prev) / 2 相当)。
// 隣が中間点の場合は、その直線区間と滑らかにつながるよう直線の向きに合わせる。
function stationTangent(pts: Pt[], i: number, chord: number): { x: number; y: number } {
  const p = pts[i]
  const prev = pts[i - 1]
  const next = pts[i + 1]
  const straight = prev?.wp ? { from: prev, to: p } : next?.wp ? { from: p, to: next } : null
  if (straight) {
    const dx = straight.to.x - straight.from.x
    const dy = straight.to.y - straight.from.y
    const len = Math.hypot(dx, dy)
    if (len > 0) return { x: dx / len * chord / 2, y: dy / len * chord / 2 }
  }
  const a = prev ?? p
  const b = next ?? p
  return { x: (b.x - a.x) / 2, y: (b.y - a.y) / 2 }
}

export interface LineRun {
  style: LineStyleKind
  d: string
  // 部分開業線(partial)のみ: 中心軸の片側を囲む多角形(路線色は、線のうちこの範囲に入る部分だけに塗る)
  side?: string
}

// 線を作る部品の並び。sw = ここで線種を切り替える
type Item = { prim: Prim } | { sw: LineStyleKind | undefined }

const lerp = (a: P, b: P, t: number): P => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t })

function primPoint(pr: Prim, t: number): P {
  const u = 1 - t
  if (pr.k === 'L') return lerp(pr.a, pr.b, t)
  if (pr.k === 'Q') return {
    x: u * u * pr.a.x + 2 * u * t * pr.c.x + t * t * pr.b.x,
    y: u * u * pr.a.y + 2 * u * t * pr.c.y + t * t * pr.b.y,
  }
  return {
    x: u ** 3 * pr.a.x + 3 * u * u * t * pr.c1.x + 3 * u * t * t * pr.c2.x + t ** 3 * pr.b.x,
    y: u ** 3 * pr.a.y + 3 * u * u * t * pr.c1.y + 3 * u * t * t * pr.c2.y + t ** 3 * pr.b.y,
  }
}

// 部品を t の位置で2つに分ける(形は変わらない)
function splitPrim(pr: Prim, t: number): [Prim, Prim] {
  if (pr.k === 'L') {
    const m = lerp(pr.a, pr.b, t)
    return [{ k: 'L', a: pr.a, b: m }, { k: 'L', a: m, b: pr.b }]
  }
  if (pr.k === 'Q') {
    const p0 = lerp(pr.a, pr.c, t), p1 = lerp(pr.c, pr.b, t), m = lerp(p0, p1, t)
    return [{ k: 'Q', a: pr.a, c: p0, b: m }, { k: 'Q', a: m, c: p1, b: pr.b }]
  }
  const p0 = lerp(pr.a, pr.c1, t), p1 = lerp(pr.c1, pr.c2, t), p2 = lerp(pr.c2, pr.b, t)
  const q0 = lerp(p0, p1, t), q1 = lerp(p1, p2, t), m = lerp(q0, q1, t)
  return [{ k: 'C', a: pr.a, c1: p0, c2: q0, b: m }, { k: 'C', a: m, c1: q1, c2: p2, b: pr.b }]
}

// 部品の上で、点 p にいちばん近い位置(t)とその距離
function nearestOnPrim(pr: Prim, p: P): { t: number; dist: number; pt: P } {
  const n = pr.k === 'L' ? 1 : 24
  let best = { t: 0, dist: Infinity, pt: pr.a as P }
  let a = primPoint(pr, 0)
  for (let i = 1; i <= n; i++) {
    const b = primPoint(pr, i / n)
    const dx = b.x - a.x, dy = b.y - a.y
    const len2 = dx * dx + dy * dy
    const u = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2))
    const q = { x: a.x + dx * u, y: a.y + dy * u }
    const dist = Math.hypot(p.x - q.x, p.y - q.y)
    if (dist < best.dist) {
      const t = (i - 1 + u) / n
      best = { t, dist, pt: pr.k === 'L' ? q : primPoint(pr, t) }
    }
    a = b
  }
  return best
}

// 線の上に置かれた駅(on)が、線からこの距離より離れていたら、線が通る通常の駅として扱う
const onTolerance = (scale: number) => Math.max(0.2, 0.6 * scale)

// 線の形を決める点(on 以外)から、部品の並びを作る。
// bounds[i] = i 番目の駅(中間点・通過点を除く)に着いた時点の部品の数
function buildItems(shape: Pt[], scale: number): { items: Item[]; bounds: number[] } {
  const items: Item[] = []
  const bounds: number[] = [0]
  let cur: P = { x: shape[0].x, y: shape[0].y }
  const lineTo = (b: P) => { items.push({ prim: { k: 'L', a: cur, b } }); cur = b }
  const quadTo = (c: P, b: P) => { items.push({ prim: { k: 'Q', a: cur, c, b } }); cur = b }
  const cubicTo = (c1: P, c2: P, b: P) => { items.push({ prim: { k: 'C', a: cur, c1, c2, b } }); cur = b }
  const switchTo = (sw: LineStyleKind | undefined) => { if (sw) items.push({ sw }) }

  for (let i = 1; i < shape.length; i++) {
    const prev = shape[i - 1]
    const p = shape[i]
    const next = shape[i + 1]

    if (p.wp && next) {
      // 丸めた角: 手前 ta まで直線 → p を制御点にした2次ベジェ → 先 tb
      const legIn  = Math.hypot(p.x - prev.x, p.y - prev.y)
      const legOut = Math.hypot(next.x - p.x, next.y - p.y)
      const want = Math.max(0, p.tension ?? 1.0) * CORNER_BASE * scale
      // 隣も中間点なら、その辺は半分ずつ分け合う
      const dIn  = Math.min(want, prev.wp ? legIn / 2 : legIn)
      const dOut = Math.min(want, next.wp ? legOut / 2 : legOut)
      if (dIn <= 0 || dOut <= 0) {
        lineTo({ x: p.x, y: p.y })
        switchTo(p.style)
        continue
      }
      const ta = { x: p.x + (prev.x - p.x) * dIn / legIn,  y: p.y + (prev.y - p.y) * dIn / legIn }
      const tb = { x: p.x + (next.x - p.x) * dOut / legOut, y: p.y + (next.y - p.y) * dOut / legOut }
      lineTo(ta)
      if (p.style) {
        // 線種が変わる: 2次ベジェを中央 (t = 0.5) で2つに分け、そこを境目にする
        const c1 = { x: (ta.x + p.x) / 2, y: (ta.y + p.y) / 2 }
        const c2 = { x: (p.x + tb.x) / 2, y: (p.y + tb.y) / 2 }
        const m  = { x: (c1.x + c2.x) / 2, y: (c1.y + c2.y) / 2 }
        quadTo(c1, m)
        switchTo(p.style)
        quadTo(c2, tb)
      } else {
        quadTo({ x: p.x, y: p.y }, tb)
      }
    } else {
      if (prev.wp) {
        // 中間点 → 駅: 直線
        lineTo({ x: p.x, y: p.y })
      } else {
        // 駅 → 駅: 滑らかな曲線
        const chord = Math.hypot(p.x - prev.x, p.y - prev.y)
        const m1 = stationTangent(shape, i - 1, chord)
        const m2 = stationTangent(shape, i, chord)
        cubicTo(
          { x: prev.x + m1.x / 3, y: prev.y + m1.y / 3 },
          { x: p.x - m2.x / 3, y: p.y - m2.y / 3 },
          { x: p.x, y: p.y })
      }
      if (!p.wp && !p.pass) bounds.push(items.length)
      // 駅・通過点: 次の駅間の線種へ(終点では切り替えない)
      if (next) switchTo(p.style)
    }
  }
  return { items, bounds }
}

// 路線を線種ごとの連続区間(run)に分けた SVG パスを作る。
// - 駅どうしが直接つながる区間: 駅を必ず通る滑らかな曲線 (Catmull-Rom → 3次ベジェ)
// - 中間点を含む区間: 隣の点から中間点へ向かう直線を引き、中間点の位置で丸く曲がる
//   (線は中間点そのものは通らない。tension が丸みの大きさで、0 なら角になる)
// - 線の上に置かれた駅(on): 線の形はそのままで、その位置が線種の境目になる
// - 線種の境目: 駅、または線種を指定した中間点(丸めた角の中央)
// scale: 路線全体のスケール(丸みの基準の大きさに掛かる)
export function lineRuns(input: Pt[], scale = 1): LineRun[] {
  let pts = input
  for (;;) {
    const res = tryLineRuns(pts, scale)
    if (res.off.size === 0) return res.runs
    // 線から離れてしまった「線の上の駅」は、線が通る通常の駅に戻してやり直す
    pts = pts.map(p => (res.off.has(p) ? { ...p, on: undefined } : p))
  }
}

function tryLineRuns(pts: Pt[], scale: number): { runs: LineRun[]; off: Set<Pt> } {
  const off = new Set<Pt>()
  const shape = pts.filter(p => !p.on)
  if (shape.length === 0) return { runs: [], off }
  const { items, bounds } = buildItems(shape, scale)

  // 線の上に置かれた駅: 手前・先の駅の間でいちばん近い位置を探し、そこで部品を分けて線種の境目にする
  const tol = onTolerance(scale)
  let stationIdx = -1       // 直前の駅が何番目か
  let searchFrom = 0        // 同じ駅間に複数あるとき、前の駅より先だけを探す
  for (const p of pts) {
    if (!p.on) {
      if (!p.wp && !p.pass) { stationIdx++; searchFrom = bounds[stationIdx] ?? items.length }
      continue
    }
    const hi = bounds[stationIdx + 1] ?? items.length
    let best: { idx: number; t: number; dist: number } | null = null
    for (let k = Math.max(searchFrom, bounds[Math.max(0, stationIdx)] ?? 0); k < hi; k++) {
      const it = items[k]
      if (!('prim' in it)) continue
      const n = nearestOnPrim(it.prim, p)
      if (!best || n.dist < best.dist) best = { idx: k, t: n.t, dist: n.dist }
    }
    if (!best || best.dist > tol) { off.add(p); continue }
    const [a, b] = splitPrim((items[best.idx] as { prim: Prim }).prim, best.t)
    items.splice(best.idx, 1, { prim: a }, { sw: p.style }, { prim: b })
    for (let j = stationIdx + 1; j < bounds.length; j++) bounds[j] += 2
    searchFrom = best.idx + 2
  }
  if (off.size > 0) return { runs: [], off }

  const runs: LineRun[] = []
  let style: LineStyleKind = shape[0].style ?? 'normal'
  let cur: P = { x: shape[0].x, y: shape[0].y }
  let d = `M ${f(cur.x)} ${f(cur.y)}`
  let prims: Prim[] = []
  const flush = () => {
    const run: LineRun = { style, d }
    if (style === 'partial') run.side = sideRegion(prims, LINE_WIDTH_BASE * scale)
    runs.push(run)
  }
  for (const it of items) {
    if ('prim' in it) {
      const pr = it.prim
      if (pr.k === 'L') d += ` L ${f(pr.b.x)},${f(pr.b.y)}`
      else if (pr.k === 'Q') d += ` Q ${f(pr.c.x)},${f(pr.c.y)} ${f(pr.b.x)},${f(pr.b.y)}`
      else d += ` C ${f(pr.c1.x)},${f(pr.c1.y)} ${f(pr.c2.x)},${f(pr.c2.y)} ${f(pr.b.x)},${f(pr.b.y)}`
      prims.push(pr)
      cur = pr.b
    } else if (it.sw && it.sw !== style) {
      // 現在位置で線種を切り替える
      flush()
      style = it.sw
      d = `M ${f(cur.x)} ${f(cur.y)}`
      prims = []
    }
  }
  flush()
  return { runs, off }
}

// 路線全体を1本につないだ SVG パス(線種の区別なし)
export function linePath(pts: Pt[], scale = 1): string {
  return lineRuns(pts.map(p => ({ ...p, style: undefined })), scale)[0]?.d ?? ''
}

// 路線の線の上で、点 p にいちばん近い位置(路線の途中に駅を置くとき、駅を線の上に乗せるのに使う)
export function nearestOnLine(pts: Pt[], p: { x: number; y: number }, scale = 1): { x: number; y: number } {
  const shape = pts.filter(q => !q.on)
  if (shape.length < 2) return p
  let best: { dist: number; pt: P } | null = null
  for (const it of buildItems(shape, scale).items) {
    if (!('prim' in it)) continue
    const n = nearestOnPrim(it.prim, p)
    if (!best || n.dist < best.dist) best = n
  }
  return best ? { x: Math.round(best.pt.x * 100) / 100, y: Math.round(best.pt.y * 100) / 100 } : p
}
