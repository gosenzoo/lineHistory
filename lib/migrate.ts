import type { RailwayData, RailwayEvent, LineSegmentGeometry } from './types'
import { computeMapState } from './engine'
import { eventLineIds } from './cleanup'

// 路線ごとの「隣り合う駅の組」(路線ID → from|to の集合)
function pairsOf(activeLines: { line: { id: string }; stationIds: string[] }[]): Map<string, [string, string][]> {
  const out = new Map<string, [string, string][]>()
  for (const { line, stationIds } of activeLines) {
    out.set(line.id, stationIds.slice(0, -1).map((id, i) => [id, stationIds[i + 1]]))
  }
  return out
}

// イベント(同じ日付・順番のまとまり)の前後で、新しくできた駅間
export function newPairsBetween(
  before: { line: { id: string }; stationIds: string[] }[],
  after: { line: { id: string }; stationIds: string[] }[],
): { lineId: string; fromStationId: string; toStationId: string }[] {
  const prev = pairsOf(before)
  const out: { lineId: string; fromStationId: string; toStationId: string }[] = []
  for (const [lineId, pairs] of pairsOf(after)) {
    const had = new Set((prev.get(lineId) ?? []).map(([a, b]) => `${a}|${b}`))
    for (const [a, b] of pairs) {
      if (!had.has(`${a}|${b}`)) out.push({ lineId, fromStationId: a, toStationId: b })
    }
  }
  return out
}

// 旧形式のデータを今の形式に直す:
// - 駅名変更イベント(station_rename) → 駅の変更イベント(station_change)
// - 路線ごとに持っていた形(geometries[].segments) → その駅間ができたイベントの segments
export function migrateData(data: RailwayData): RailwayData {
  let events = data.events.map(e =>
    (e as { type: string }).type === 'station_rename'
      ? ({ ...e, type: 'station_change' } as RailwayEvent)
      : e)

  if (!data.geometries.some(g => g.segments.length > 0)) {
    return events.some((e, i) => e !== data.events[i]) ? { ...data, events } : data
  }

  const oldGeo = new Map(data.geometries.map(g => [g.lineId, g.segments]))
  const parentOf = new Map(data.lines.map(l => [l.id, l.parentLineId]))
  const findOld = (lineId: string, from: string, to: string): LineSegmentGeometry | undefined => {
    for (const id of [lineId, parentOf.get(lineId)]) {
      const seg = id ? oldGeo.get(id)?.find(s => s.fromStationId === from && s.toStationId === to) : undefined
      if (seg) return seg
    }
    return undefined
  }

  const sorted = [...events].sort((a, b) => a.date.localeCompare(b.date) || a.orderIndex - b.orderIndex)
  const added = new Map<string, LineSegmentGeometry[]>()   // イベントID → 持たせる駅間の形
  let before = computeMapState([], data.lines, events, '0000-00-00').activeLines
  const seen = new Set<string>()
  for (const e of sorted) {
    const key = `${e.date}\t${e.orderIndex}`
    if (seen.has(key)) continue
    seen.add(key)
    const group = sorted.filter(x => x.date === e.date && x.orderIndex === e.orderIndex)
    const after = computeMapState([], data.lines, events, e.date, e.orderIndex).activeLines
    for (const pair of newPairsBetween(before, after)) {
      const seg = findOld(pair.lineId, pair.fromStationId, pair.toStationId)
      if (!seg || (seg.waypoints.length === 0 && (!seg.style || seg.style === 'normal'))) continue
      // その路線を扱うイベントに持たせる
      const owner = group.find(x => eventLineIds(x).includes(pair.lineId)) ?? group[0]
      added.set(owner.id, [...(added.get(owner.id) ?? []), { ...seg, lineId: pair.lineId }])
    }
    before = after
  }

  events = events.map(e => (added.has(e.id) ? { ...e, segments: [...(e.segments ?? []), ...added.get(e.id)!] } : e))
  return { ...data, events, geometries: data.geometries.map(g => ({ ...g, segments: [] })) }
}
