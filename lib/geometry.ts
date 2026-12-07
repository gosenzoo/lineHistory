import type { LineGeometry, LineStyleKind } from './types'
import { LINE_WIDTH_BASE } from './mapStyle'

// wp=true: 中間点(線は通らず、ここで曲がる) / それ以外: 駅(線が必ず通る)
// style: この点から先の線種(駅 = その駅間の始点側の線種、中間点 = 指定があれば切り替え)
type Pt = { x: number; y: number; tension?: number; wp?: boolean; style?: LineStyleKind }

// 中間点の tension=1 のとき、角の手前・先それぞれこの距離から曲がり始める(SVG座標単位)
const CORNER_BASE = 20

export function buildLinePoints(
  stationIds: string[],
  stationMap: Map<string, { x: number; y: number }>,
  geo?: LineGeometry
): Pt[] {
  const pts: Pt[] = []
  for (let i = 0; i < stationIds.length; i++) {
    const s = stationMap.get(stationIds[i])
    if (!s) continue
    const seg = i < stationIds.length - 1
      ? geo?.segments.find(g => g.fromStationId === stationIds[i] && g.toStationId === stationIds[i + 1])
      : undefined
    pts.push({ x: s.x, y: s.y, style: seg?.style ?? 'normal' })
    if (seg) {
      for (const wp of seg.waypoints) {
        pts.push({ x: wp.x, y: wp.y, tension: wp.tension, wp: true, style: wp.style })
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

// 部品の並びを、進行方向の左(off > 0)または右(off < 0)へ |off| だけずらした折れ線のパスにする
function offsetPath(prims: Prim[], off: number): string {
  const out: string[] = []
  let last = { x: 1, y: 0 }
  for (const pr of prims) {
    const steps = pr.k === 'L' ? 1 : 12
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
      // 画面の座標(y が下向き)で、進行方向の左 = (ty, -tx)
      out.push(`${out.length === 0 ? 'M' : 'L'} ${f(x + last.y * off)} ${f(y - last.x * off)}`)
    }
  }
  return out.join(' ')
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
  // 部分開業線(partial)のみ: 中心軸から片側へずらした線(太さは路線の半分。ここを路線色で塗る)
  side?: string
}

// 路線を線種ごとの連続区間(run)に分けた SVG パスを作る。
// - 駅どうしが直接つながる区間: 駅を必ず通る滑らかな曲線 (Catmull-Rom → 3次ベジェ)
// - 中間点を含む区間: 隣の点から中間点へ向かう直線を引き、中間点の位置で丸く曲がる
//   (線は中間点そのものは通らない。tension が丸みの大きさで、0 なら角になる)
// - 線種の境目: 駅、または線種を指定した中間点(丸めた角の中央)
// scale: 路線全体のスケール(丸みの基準の大きさに掛かる)
export function lineRuns(pts: Pt[], scale = 1): LineRun[] {
  if (pts.length === 0) return []
  const runs: LineRun[] = []
  let style: LineStyleKind = pts[0].style ?? 'normal'
  let cur: P = { x: pts[0].x, y: pts[0].y }
  let d = `M ${f(cur.x)} ${f(cur.y)}`
  let prims: Prim[] = []

  const lineTo = (b: P) => {
    d += ` L ${f(b.x)},${f(b.y)}`
    prims.push({ k: 'L', a: cur, b }); cur = b
  }
  const quadTo = (c: P, b: P) => {
    d += ` Q ${f(c.x)},${f(c.y)} ${f(b.x)},${f(b.y)}`
    prims.push({ k: 'Q', a: cur, c, b }); cur = b
  }
  const cubicTo = (c1: P, c2: P, b: P) => {
    d += ` C ${f(c1.x)},${f(c1.y)} ${f(c2.x)},${f(c2.y)} ${f(b.x)},${f(b.y)}`
    prims.push({ k: 'C', a: cur, c1, c2, b }); cur = b
  }
  const flush = () => {
    const run: LineRun = { style, d }
    if (style === 'partial') {
      run.side = offsetPath(prims, -LINE_WIDTH_BASE * scale / 4)
    }
    runs.push(run)
  }
  // 現在位置で線種を切り替える
  const switchTo = (next: LineStyleKind | undefined) => {
    if (!next || next === style) return
    flush()
    style = next
    d = `M ${f(cur.x)} ${f(cur.y)}`
    prims = []
  }

  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1]
    const p = pts[i]
    const next = pts[i + 1]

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
      if (p.style && p.style !== style) {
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
        const m1 = stationTangent(pts, i - 1, chord)
        const m2 = stationTangent(pts, i, chord)
        cubicTo(
          { x: prev.x + m1.x / 3, y: prev.y + m1.y / 3 },
          { x: p.x - m2.x / 3, y: p.y - m2.y / 3 },
          { x: p.x, y: p.y })
      }
      // 駅: 次の駅間の線種へ(終点では切り替えない)
      if (next) switchTo(p.style)
    }
  }
  flush()
  return runs
}

// 路線全体を1本につないだ SVG パス(線種の区別なし)
export function linePath(pts: Pt[], scale = 1): string {
  return lineRuns(pts.map(p => ({ ...p, style: undefined })), scale)[0]?.d ?? ''
}
