import type { LineGeometry, LineRestyle, LineStyleKind } from './types'
import { LINE_WIDTH_BASE } from './mapStyle'

// wp=true: 中間点(線は通らず、ここで曲がる) / それ以外: 駅・通過点(線が必ず通る)
// pass=true: 通過点(廃止された駅の跡など。駅と同じように線が通る)
// on=true: 線の上に置かれた駅(線の形は変えず、元の形の上に乗っている。路線タイプの境目にはなる)
// style: この点から先の線種(駅 = その駅間の始点側の線種、中間点・通過点 = 指定があれば切り替え)
// tOut / tIn: この駅を出る・この駅へ入る曲線の接線(指定があれば、隣の点から決まる向きの代わりに使う)
type Pt = { x: number; y: number; tension?: number; wp?: boolean; pass?: boolean; on?: boolean; style?: LineStyleKind
  tOut?: { x: number; y: number }; tIn?: { x: number; y: number } }

// 路線の点の並び。restyles = 線の上の2点の間だけ路線タイプを上書きする指定(lineRuns が使う)
export type LinePts = Pt[] & { restyles?: LineRestyle[] }

// 中間点の tension=1 のとき、角の手前・先それぞれこの距離から曲がり始める(SVG座標単位)
const CORNER_BASE = 20

export function buildLinePoints(
  stationIds: string[],
  stationMap: Map<string, { x: number; y: number }>,
  geo?: LineGeometry
): LinePts {
  const pts: LinePts = []
  if (geo?.restyles?.length) pts.restyles = geo.restyles
  const segOf = (i: number) => (i >= 0 && i < stationIds.length - 1
    ? geo?.segments.find(g => g.fromStationId === stationIds[i] && g.toStationId === stationIds[i + 1])
    : undefined)
  for (let i = 0; i < stationIds.length; i++) {
    const s = stationMap.get(stationIds[i])
    if (!s) continue
    const seg = segOf(i)
    // 手前の駅間が「形を次の駅間へ続ける」設定なら、この駅は線の上に乗っているだけ(路線の端では通常の駅)
    const on = pts.length > 0 && i < stationIds.length - 1 && !!segOf(i - 1)?.through
    const tOut = seg?.fromTangent, tIn = segOf(i - 1)?.toTangent
    pts.push({ x: s.x, y: s.y, style: seg?.style ?? 'normal', ...(on ? { on: true } : {}), ...(tOut ? { tOut } : {}), ...(tIn ? { tIn } : {}) })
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
// step: 直線をこの長さごとに区切る(省略時は区切らない)
function samplePrims(prims: Prim[], step?: number): { x: number; y: number; tx: number; ty: number }[] {
  const out: { x: number; y: number; tx: number; ty: number }[] = []
  let last = { x: 1, y: 0 }
  for (const pr of prims) {
    const steps = pr.k !== 'L' ? 16
      : step ? Math.max(1, Math.min(64, Math.ceil(Math.hypot(pr.b.x - pr.a.x, pr.b.y - pr.a.y) / step))) : 1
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
// 境目は中心軸そのもの。両端は線端の丸みが入るよう、進行方向へ reach ぶん延ばす。
// taperStart / taperEnd: その端で通常の線とつながる。端では線の全幅を囲み、そこから中心軸まで
// 境目をなめらかに寄せていく(通常の線が、片側だけの細い線へ細くなっていくように見える)
// which: 'right' = 路線色を塗る側 / 'left' = 灰色を塗る側(残りの側。境目で隙間が出ないよう、少しだけ重ねる)
function sideRegion(prims: Prim[], reach: number, taperStart = false, taperEnd = false, which: 'right' | 'left' = 'right'): string {
  const taper = taperStart || taperEnd
  const sp = samplePrims(prims, taper ? reach / 3 : undefined)
  if (sp.length === 0) return ''
  // 各点までの道のり
  const dist: number[] = [0]
  for (let i = 1; i < sp.length; i++) dist.push(dist[i - 1] + Math.hypot(sp[i].x - sp[i - 1].x, sp[i].y - sp[i - 1].y))
  const total = dist[dist.length - 1]
  // 細くなっていく長さ(両端で細くなる短い線では、半分ずつ分け合う)
  const len = Math.min(reach * 3, taperStart && taperEnd ? total / 2 : total)
  const full = reach * 0.6   // 線の半分の太さより少し広く(全幅を確実に囲む)
  const smooth = (t: number) => { const u = Math.max(0, Math.min(1, t)); return u * u * (3 - 2 * u) }
  // 境目を、中心軸から進行方向の左へどれだけ寄せるか
  const left = (i: number) => {
    if (len <= 0) return 0
    const a = taperStart ? 1 - smooth(dist[i] / len) : 0
    const b = taperEnd ? 1 - smooth((total - dist[i]) / len) : 0
    return full * Math.max(a, b)
  }
  const h = sp[0], e = sp[sp.length - 1]
  const pts = [
    { ...h, x: h.x - h.tx * reach, y: h.y - h.ty * reach, l: left(0) },
    ...sp.map((q, i) => ({ ...q, l: left(i) })),
    { ...e, x: e.x + e.tx * reach, y: e.y + e.ty * reach, l: left(sp.length - 1) },
  ]
  // 画面の座標(y が下向き)で、進行方向の右 = (-ty, tx)、左 = (ty, -tx)
  // 灰色の側は、境目を少しだけ路線色の側へ食い込ませる(路線色が上に重なるので見えない)
  const overlap = which === 'left' ? reach * 0.05 : 0
  const center = pts.map(q => `${f(q.x + q.ty * (q.l - overlap))} ${f(q.y - q.tx * (q.l - overlap))}`)
  const side = which === 'left' ? -reach : reach
  const outer  = pts.map(q => `${f(q.x - q.ty * side)} ${f(q.y + q.tx * side)}`).reverse()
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

// 駅間 stationIds[k]〜stationIds[k+1] の、始点の駅を出る曲線・終点の駅へ入る曲線の接線
// (その端が直線(中間点へ向かう線)なら無し)。区間を別の路線へ移しても形が変わらないようにするのに使う
export function segmentTangents(
  stationIds: string[],
  stationMap: Map<string, { x: number; y: number }>,
  geo: LineGeometry | undefined,
  k: number,
): { from?: { x: number; y: number }; to?: { x: number; y: number } } {
  if (stationIds.some(id => !stationMap.has(id))) return {}
  const pts = buildLinePoints(stationIds, stationMap, geo)
  const stationPts = pts.filter(p => !p.wp && !p.pass)
  const shape = pts.filter(p => !p.on)
  const a = shape.indexOf(stationPts[k]), b = shape.indexOf(stationPts[k + 1])
  const out: { from?: { x: number; y: number }; to?: { x: number; y: number } } = {}
  if (a !== -1 && shape[a + 1] && !shape[a + 1].wp) {
    const n = shape[a + 1]
    out.from = shape[a].tOut ?? stationTangent(shape, a, Math.hypot(n.x - shape[a].x, n.y - shape[a].y))
  }
  if (b > 0 && !shape[b - 1].wp) {
    const q = shape[b - 1]
    out.to = shape[b].tIn ?? stationTangent(shape, b, Math.hypot(shape[b].x - q.x, shape[b].y - q.y))
  }
  return out
}

// 駅間 stationIds[k]〜stationIds[k+1] だけを取り出した点の並び。路線全体の中で描かれるのと同じ形になる
// (駅を通る曲線の向きは隣の駅間によって決まるので、2駅だけで作ると実際の線とずれる)
export function segmentPoints(
  stationIds: string[],
  stationMap: Map<string, { x: number; y: number }>,
  geo: LineGeometry | undefined,
  k: number,
): LinePts {
  const a = stationIds[k], b = stationIds[k + 1]
  const seg = geo?.segments.find(g => g.fromStationId === a && g.toStationId === b)
  const tan = segmentTangents(stationIds, stationMap, geo, k)
  return buildLinePoints([a, b], stationMap, {
    lineId: geo?.lineId ?? '',
    segments: [{ ...(seg ?? { fromStationId: a, toStationId: b, waypoints: [] }), fromTangent: tan.from, toTangent: tan.to }],
  })
}

export interface LineRun {
  style: LineStyleKind
  d: string
  // 部分開業線(partial)のみ: 中心軸の片側を囲む多角形(路線色は、線のうちこの範囲に入る部分だけに塗る)
  side?: string
  // 同: 残りの側を囲む多角形(灰色は、線のうちこの範囲に入る部分だけに塗る。
  // 路線色の下に灰色を敷かないので、通常の線との境目で灰色が縁から覗かない)
  rest?: string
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
        const m1 = prev.tOut ?? stationTangent(shape, i - 1, chord)
        const m2 = p.tIn ?? stationTangent(shape, i, chord)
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
export function lineRuns(input: LinePts, scale = 1): LineRun[] {
  let pts: Pt[] = input
  for (;;) {
    const res = tryLineRuns(pts, scale, input.restyles)
    if (res.off.size === 0) return res.runs
    // 線から離れてしまった「線の上の駅」は、線が通る通常の駅に戻してやり直す
    pts = pts.map(p => (res.off.has(p) ? { ...p, on: undefined } : p))
  }
}

function tryLineRuns(pts: Pt[], scale: number, restyles?: LineRestyle[]): { runs: LineRun[]; off: Set<Pt> } {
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

  // 部品ごとの線種にする
  const sp: { prim: Prim; style: LineStyleKind }[] = []
  let style: LineStyleKind = shape[0].style ?? 'normal'
  for (const it of items) {
    if ('prim' in it) sp.push({ prim: it.prim, style })
    else if (it.sw) style = it.sw
  }

  // 路線タイプの上書き: 線の上の2点の間の部品だけ線種を差し替える(部品を分けるだけなので、形は変わらない)
  if (restyles && sp.length > 0) {
    const first = sp[0].prim.a, last = sp[sp.length - 1].prim.b
    const near = 3 * tol
    // 点にいちばん近い線上の位置。線から離れている点(この線に含まれない部分を指す点)は、近い方の線端とみなす
    const locate = (p: P): { idx: number; t: number } => {
      let best = { idx: 0, t: 0, dist: Infinity }
      sp.forEach((x, idx) => {
        const n = nearestOnPrim(x.prim, p)
        if (n.dist < best.dist) best = { idx, t: n.t, dist: n.dist }
      })
      if (best.dist <= near) return best
      return Math.hypot(p.x - first.x, p.y - first.y) <= Math.hypot(p.x - last.x, p.y - last.y)
        ? { idx: 0, t: 0 } : { idx: sp.length - 1, t: 1 }
    }
    // 部品 idx を t の位置で分け、境目の位置(その位置から始まる部品の番号)を返す
    const splitAt = (idx: number, t: number): number => {
      if (t <= 1e-6) return idx
      if (t >= 1 - 1e-6) return idx + 1
      const [x, y] = splitPrim(sp[idx].prim, t)
      sp.splice(idx, 1, { prim: x, style: sp[idx].style }, { prim: y, style: sp[idx].style })
      return idx + 1
    }
    for (const r of restyles) {
      let lo = locate(r.a), hi = locate(r.b)
      if (lo.idx + lo.t > hi.idx + hi.t) [lo, hi] = [hi, lo]
      if (hi.idx + hi.t - (lo.idx + lo.t) < 1e-6) continue
      // 継ぎ目をまたぐ側の指定: ふつうは2点の外側。線が切れて並びが変わり、区間の中の点(via)が2点の間に来ていれば、内側
      let inside = false
      if (r.wrap && r.via) {
        const v = locate(r.via), pv = v.idx + v.t
        inside = pv > lo.idx + lo.t + 1e-6 && pv < hi.idx + hi.t - 1e-6
      }
      // 先の方から分ける(同じ部品の中に両方ある場合は、手前の位置を分けた後の部品での位置に直す)
      const loT = lo.idx === hi.idx && hi.t < 1 - 1e-6 && hi.t > 1e-6 ? lo.t / hi.t : lo.t
      let end = splitAt(hi.idx, hi.t)
      const before = sp.length
      const start = splitAt(lo.idx, loT)
      end += sp.length - before
      if (r.wrap && !inside) { for (let k = 0; k < sp.length; k++) if (k < start || k >= end) sp[k].style = r.style }
      else for (let k = start; k < end; k++) sp[k].style = r.style
    }
  }

  // 同じ線種が続く部品をまとめて run にする
  const runs: LineRun[] = []
  const runPrims: Prim[][] = []
  let i = 0
  while (i < sp.length) {
    const st = sp[i].style
    const prims: Prim[] = []
    let d = `M ${f(sp[i].prim.a.x)} ${f(sp[i].prim.a.y)}`
    for (; i < sp.length && sp[i].style === st; i++) {
      const pr = sp[i].prim
      if (pr.k === 'L') d += ` L ${f(pr.b.x)},${f(pr.b.y)}`
      else if (pr.k === 'Q') d += ` Q ${f(pr.c.x)},${f(pr.c.y)} ${f(pr.b.x)},${f(pr.b.y)}`
      else d += ` C ${f(pr.c1.x)},${f(pr.c1.y)} ${f(pr.c2.x)},${f(pr.c2.y)} ${f(pr.b.x)},${f(pr.b.y)}`
      prims.push(pr)
    }
    runs.push({ style: st, d })
    runPrims.push(prims)
  }
  // 部分開業線: 路線色を塗る側の範囲。通常の線とつながる端では、通常の線から細くなっていく形にする
  runs.forEach((run, k) => {
    if (run.style !== 'partial') return
    const w = LINE_WIDTH_BASE * scale
    const ts = runs[k - 1]?.style === 'normal', te = runs[k + 1]?.style === 'normal'
    run.side = sideRegion(runPrims[k], w, ts, te)
    run.rest = sideRegion(runPrims[k], w, ts, te, 'left')
  })
  if (runs.length === 0) runs.push({ style, d: `M ${f(shape[0].x)} ${f(shape[0].y)}` })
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

// 路線の線の上で、点 p にいちばん近い位置と、その位置が何番目の駅の直後にあるか(after)。
// 駅は pts の中の駅(中間点・通過点を除く)を先頭から数える。路線の途中に駅を置くときの挿入位置に使う
export function locateOnLine(pts: Pt[], p: { x: number; y: number }, scale = 1): { x: number; y: number; after: number } {
  const q = nearestOnLine(pts, p, scale)
  const shape = pts.filter(o => !o.on)
  const stations = pts.filter(o => !o.wp && !o.pass)
  if (shape.length < 2 || stations.length < 2) return { ...q, after: 0 }
  // 線を細かい折れ線にして、線に沿った道のりで位置を比べる
  const poly: { x: number; y: number; d: number }[] = []
  for (const it of buildItems(shape, scale).items) {
    if (!('prim' in it)) continue
    const n = it.prim.k === 'L' ? 1 : 24
    for (let i = poly.length === 0 ? 0 : 1; i <= n; i++) {
      const o = primPoint(it.prim, i / n)
      const last = poly[poly.length - 1]
      poly.push({ x: o.x, y: o.y, d: last ? last.d + Math.hypot(o.x - last.x, o.y - last.y) : 0 })
    }
  }
  // 点にいちばん近い位置の道のり(from より先だけを探す)
  const along = (o: { x: number; y: number }, from: number): number => {
    let best = from, bestDist = Infinity
    for (let i = 1; i < poly.length; i++) {
      const a = poly[i - 1], b = poly[i]
      if (b.d < from) continue
      const dx = b.x - a.x, dy = b.y - a.y
      const len2 = dx * dx + dy * dy
      let u = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((o.x - a.x) * dx + (o.y - a.y) * dy) / len2))
      if (a.d + (b.d - a.d) * u < from) u = (from - a.d) / Math.max(1e-9, b.d - a.d)
      const dist = Math.hypot(o.x - (a.x + dx * u), o.y - (a.y + dy * u))
      if (dist < bestDist - 1e-6) { bestDist = dist; best = a.d + (b.d - a.d) * u }
    }
    return best
  }
  const at = along(q, 0)
  let after = 0, walked = 0
  stations.forEach((st, i) => {
    walked = along(st, walked)
    if (walked <= at + 1e-6) after = i
  })
  return { ...q, after: Math.min(after, stations.length - 2) }
}
