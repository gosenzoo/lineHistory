// 路線図の上に出す路線記号(路線の両端のそばに1つずつ)
import type { ActiveLine, LineGeometry } from './types'
import { buildLinePoints } from './geometry'
import { lineBadge } from './mapStyle'

export type BadgeEnd = 'start' | 'end'   // start = 路線の始点側(駅の並びの先頭)の端 / end = 終点側の端

export interface MapBadge {
  key: string          // 「路線ID|start」「路線ID|end」
  lineId: string
  end: BadgeEnd
  stationId: string    // 端の駅
  text: string
  color: string
  x: number            // 記号の中心
  y: number
  ax: number           // 端の駅の位置
  ay: number
  size: number         // 記号の高さ
  sig: string          // 見た目と位置を表す文字列(変わったら、消して出し直す)
  hidden?: boolean     // 非表示の端(編集画面で、薄く出すために含めたもの)
}

export const badgeKey = (lineId: string, end: BadgeEnd) => `${lineId}|${end}`

// 路線記号の幅(文字数に応じて広げる)
export const badgeWidth = (text: string, size: number) => size * Math.max(1, 0.5 + 0.42 * [...text].length)

// その時点の路線から、路線記号の一覧を作る。
// 既定の位置は、端の駅から線の向きの先へ少し離れた所。offsets で、そこからずらせる(路線スケール 1 のときの値)
export function mapBadges(
  activeLines: ActiveLine[],
  stationMap: Map<string, { x: number; y: number }>,
  geometries: LineGeometry[],
  offsets: Record<string, { dx: number; dy: number }>,
  scale: number,
  // 表示する端(「路線ID|start」「路線ID|end」→ true)。路線記号は、表示にした端にだけ出る
  shown: Record<string, boolean>,
  // 非表示の端も含める(hidden = true で返す。編集画面用)
  includeHidden = false,
): MapBadge[] {
  const out: MapBadge[] = []
  const size = 19.5 * scale
  for (const { line, stationIds } of activeLines) {
    if (stationIds.length < 2 || stationIds.some(id => !stationMap.has(id))) continue
    const pts = buildLinePoints(stationIds, stationMap, geometries.find(g => g.lineId === line.id))
    if (pts.length < 2) continue
    const text = lineBadge(line)
    const ends: [BadgeEnd, number, number][] = [['start', 0, 1], ['end', pts.length - 1, pts.length - 2]]
    for (const [end, at, inner] of ends) {
      const a = pts[at], b = pts[inner]
      const len = Math.hypot(a.x - b.x, a.y - b.y) || 1
      const ux = (a.x - b.x) / len, uy = (a.y - b.y) / len   // 線の外へ向かう向き
      // 駅名は駅の真上に出るので、上へ向かう端では、駅名のぶん遠くへ離す
      const d = size * 0.5 + 9 * scale + (uy < -0.3 ? 15 * scale * -uy : 0)
      const key = badgeKey(line.id, end)
      if (!shown[key] && !includeHidden) continue
      const off = offsets[key]
      const x = a.x + ux * d + (off?.dx ?? 0) * scale, y = a.y + uy * d + (off?.dy ?? 0) * scale
      const stationId = end === 'start' ? stationIds[0] : stationIds[stationIds.length - 1]
      out.push({
        key, lineId: line.id, end, stationId, text, color: line.color, x, y, ax: a.x, ay: a.y, size,
        sig: `${stationId}|${x.toFixed(1)},${y.toFixed(1)}|${text}|${line.color}`,
        ...(shown[key] ? {} : { hidden: true }),
      })
    }
  }
  return out
}
