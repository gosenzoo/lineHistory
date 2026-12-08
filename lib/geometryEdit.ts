import type { LineSegmentGeometry, LineStyleKind, Waypoint } from './types'

interface P { x: number; y: number }

// 点 p から線分 a–b までの距離
function distToSegment(p: P, a: P, b: P): number {
  const dx = b.x - a.x, dy = b.y - a.y
  const len2 = dx * dx + dy * dy
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2))
  return Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t))
}

// 駅間 from–to の途中(pos)に新しい駅 newId を入れる。
// 新しい駅は「線の上に置かれた駅」になり(through)、線の形は元のまま保たれる。
// 中間点は、新しい駅の手前・先の駅間に振り分ける
export function splitSegment(
  segments: LineSegmentGeometry[],
  from: string, to: string, newId: string, pos: P,
  posOf: (id: string) => P | undefined,
): LineSegmentGeometry[] {
  const seg: LineSegmentGeometry = segments.find(s => s.fromStationId === from && s.toStationId === to)
    ?? { fromStationId: from, toStationId: to, waypoints: [] }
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
  const isKey = (s: LineSegmentGeometry, f: string, t: string) => s.fromStationId === f && s.toStationId === t
  return [
    // 同じ駅間の古い形が残っていれば置き換える
    ...segments.filter(s => s !== seg && !isKey(s, from, newId) && !isKey(s, newId, to)),
    { fromStationId: from, toStationId: newId, waypoints: left, style: seg.style, through: true, fromTangent: seg.fromTangent },
    { fromStationId: newId, toStationId: to, waypoints: right, style, through: seg.through, toTangent: seg.toTangent },
  ]
}

// 路線(lineStationIds の並び)から駅 removedId を外す。両隣の駅間を1つにまとめ、中間点はそのままつなぐ。
// keepAt(外す駅の位置)を渡すと、そこに通過点を残して、線の形が変わらないようにする(廃駅)
export function mergeSegments(
  segments: LineSegmentGeometry[],
  lineStationIds: string[],
  removedId: string,
  keepAt?: P,
): LineSegmentGeometry[] {
  const idx = lineStationIds.indexOf(removedId)
  if (idx === -1) return segments
  const prev = lineStationIds[idx - 1]
  const next = lineStationIds[idx + 1]
  const before = prev ? segments.find(s => s.fromStationId === prev && s.toStationId === removedId) : undefined
  const after  = next ? segments.find(s => s.fromStationId === removedId && s.toStationId === next) : undefined
  const rest = segments.filter(s => s !== before && s !== after)
  if (!prev || !next || (!before && !after && !keepAt)) return rest
  // 手前の駅間の終わりの時点の線種
  let style: LineStyleKind = before?.style ?? 'normal'
  for (const w of before?.waypoints ?? []) if (w.style) style = w.style
  const afterStyle = after?.style ?? 'normal'
  const middle: Waypoint[] =
    keepAt && !before?.through
      // 線が通っていた駅: 通過点を残す(線種が変わる駅だった場合は、境目も残す)
      ? [{ x: keepAt.x, y: keepAt.y, pass: true, style: afterStyle !== style ? afterStyle : undefined }]
      : []
  return [
    ...rest,
    {
      fromStationId: prev, toStationId: next,
      waypoints: [...(before?.waypoints ?? []), ...middle, ...(after?.waypoints ?? [])],
      style: before?.style,
      through: after?.through,
      fromTangent: before?.fromTangent, toTangent: after?.toTangent,
    },
  ]
}

// 連続する駅間 s0→s1→…→sk の形を、逆向き sk→…→s0 の形に直す(線の形・路線タイプの付き方は変えない)
export function reverseChain(chain: LineSegmentGeometry[]): LineSegmentGeometry[] {
  const out: LineSegmentGeometry[] = []
  for (let k = chain.length - 1; k >= 0; k--) {
    const seg = chain[k]
    const n = seg.waypoints.length
    // 中間点で区切った各部分の線種(legs[m] = m 番目の中間点の手前の部分)
    const legs: LineStyleKind[] = [seg.style ?? 'normal']
    for (const w of seg.waypoints) legs.push(w.style ?? legs[legs.length - 1])
    const styled = legs.some(l => l !== 'normal')
    out.push({
      ...seg,
      fromStationId: seg.toStationId, toStationId: seg.fromStationId,
      // 逆向きでは、各中間点の「先」は元の「手前」の部分になる
      waypoints: [...seg.waypoints].reverse().map((w, m) => {
        const after = legs[n - 1 - m], before = legs[n - m]
        return { ...w, style: after !== before ? after : undefined }
      }),
      style: styled ? legs[n] : seg.style,
      // 逆向きの終点側の駅(元の始点側の駅)が線の上の駅かどうかは、元の1つ手前の駅間が持っている
      through: chain[k - 1]?.through,
      // 接線は、向きを逆にして入れ替える
      fromTangent: seg.toTangent && { x: -seg.toTangent.x, y: -seg.toTangent.y },
      toTangent: seg.fromTangent && { x: -seg.fromTangent.x, y: -seg.fromTangent.y },
    })
  }
  return out
}
