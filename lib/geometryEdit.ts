import type { LineSegmentGeometry, LineStyleKind } from './types'

interface P { x: number; y: number }

// 点 p から線分 a–b までの距離
function distToSegment(p: P, a: P, b: P): number {
  const dx = b.x - a.x, dy = b.y - a.y
  const len2 = dx * dx + dy * dy
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2))
  return Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t))
}

// 駅間 from–to の途中(pos)に新しい駅 newId を入れる。
// その駅間に中間点があれば、新しい駅の手前・先の駅間に振り分ける(線の形と線種をなるべく保つ)
export function splitSegment(
  segments: LineSegmentGeometry[],
  from: string, to: string, newId: string, pos: P,
  posOf: (id: string) => P | undefined,
): LineSegmentGeometry[] {
  const seg = segments.find(s => s.fromStationId === from && s.toStationId === to)
  if (!seg) return segments
  const a = posOf(from), b = posOf(to)
  let k = 0
  if (a && b) {
    // 折れ線 from → 中間点… → to のうち、pos にいちばん近い辺を探す。その辺の手前までが前半
    const pts = [a, ...seg.waypoints, b]
    let best = Infinity
    for (let i = 0; i < pts.length - 1; i++) {
      const d = distToSegment(pos, pts[i], pts[i + 1])
      if (d < best) { best = d; k = i }
    }
  }
  const left = seg.waypoints.slice(0, k)
  const right = seg.waypoints.slice(k)
  // 後半の始点側の線種: 前半の終わりの時点の線種を引き継ぐ
  let style: LineStyleKind | undefined = seg.style
  for (const w of left) if (w.style) style = w.style
  return [
    ...segments.filter(s => s !== seg),
    { fromStationId: from, toStationId: newId, waypoints: left, style: seg.style },
    { fromStationId: newId, toStationId: to, waypoints: right, style },
  ]
}

// 路線(lineStationIds の並び)から駅 removedId を外す。両隣の駅間を1つにまとめ、中間点はそのままつなぐ
export function mergeSegments(
  segments: LineSegmentGeometry[],
  lineStationIds: string[],
  removedId: string,
): LineSegmentGeometry[] {
  const idx = lineStationIds.indexOf(removedId)
  if (idx === -1) return segments
  const prev = lineStationIds[idx - 1]
  const next = lineStationIds[idx + 1]
  const before = prev ? segments.find(s => s.fromStationId === prev && s.toStationId === removedId) : undefined
  const after  = next ? segments.find(s => s.fromStationId === removedId && s.toStationId === next) : undefined
  const rest = segments.filter(s => s !== before && s !== after)
  if (!prev || !next || (!before && !after)) return rest
  return [
    ...rest,
    {
      fromStationId: prev, toStationId: next,
      waypoints: [...(before?.waypoints ?? []), ...(after?.waypoints ?? [])],
      style: before?.style,
    },
  ]
}
