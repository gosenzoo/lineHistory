import type { Station, Line, RailwayEvent, MapState, ActiveLine } from './types'
import { makeGroupKey } from './stationGroups'

function sortEvents(events: RailwayEvent[]): RailwayEvent[] {
  return [...events].sort((a, b) => {
    const d = a.date.localeCompare(b.date)
    return d !== 0 ? d : a.orderIndex - b.orderIndex
  })
}

// upToDate: YYYY-MM-DD inclusive
// upToOrderIndex: same-date events with orderIndex > this value are excluded (undefined = include all)
export function computeMapState(
  _stations: Station[],
  lines: Line[],
  events: RailwayEvent[],
  upToDate: string,
  upToOrderIndex?: number
): MapState {
  const lineMap = new Map(lines.map(l => [l.id, l]))

  const filtered = sortEvents(events.filter(e => {
    if (e.date < upToDate) return true
    if (e.date === upToDate) return upToOrderIndex === undefined || e.orderIndex <= upToOrderIndex
    return false
  }))

  const activeLinesMap = new Map<string, string[]>()

  for (const event of filtered) {
    switch (event.type) {
      case 'line_open':
        activeLinesMap.set(event.lineId, [...event.stationIds])
        break

      case 'station_open': {
        const list = activeLinesMap.get(event.lineId)
        if (list) {
          if (event.afterStationId === null) {
            list.unshift(event.stationId)
          } else {
            const idx = list.indexOf(event.afterStationId)
            if (idx !== -1) list.splice(idx + 1, 0, event.stationId)
          }
        }
        break
      }

      case 'line_extend': {
        const list = activeLinesMap.get(event.lineId)
        if (list) {
          if (event.direction === 'end') {
            list.push(...event.stationIds)
          } else {
            list.unshift(...event.stationIds)
          }
        }
        break
      }

      case 'line_close':
        activeLinesMap.delete(event.lineId)
        break

      case 'station_close': {
        const targetLines = event.lineIds ?? [...activeLinesMap.keys()]
        for (const lineId of targetLines) {
          const list = activeLinesMap.get(lineId)
          if (list) {
            const idx = list.indexOf(event.stationId)
            if (idx !== -1) list.splice(idx, 1)
          }
        }
        break
      }

      case 'section_close': {
        const list = activeLinesMap.get(event.lineId)
        if (!list) break
        let i = list.indexOf(event.fromStationId)
        let j = list.indexOf(event.toStationId)
        if (i === -1 || j === -1 || i === j) break
        if (i > j) [i, j] = [j, i]
        // 廃止区間の手前(head)と先(tail)。駅が1つしか残らない側は路線として残らない
        const head = list.slice(0, i + 1)
        const tail = list.slice(j)
        if (head.length >= 2) {
          activeLinesMap.set(event.lineId, head)
          if (tail.length >= 2 && event.tailLineId) activeLinesMap.set(event.tailLineId, tail)
        } else if (tail.length >= 2) {
          activeLinesMap.set(event.lineId, tail)
        } else {
          activeLinesMap.delete(event.lineId)
        }
        break
      }

      case 'section_replace': {
        activeLinesMap.delete(event.oldLineId)
        for (const { lineId, stationIds } of event.newLines) {
          activeLinesMap.set(lineId, [...stationIds])
        }
        break
      }
    }
  }

  const activeStationIds = new Set<string>()
  activeLinesMap.forEach(stationIds => stationIds.forEach(id => activeStationIds.add(id)))

  const activeLines: ActiveLine[] = []
  activeLinesMap.forEach((stationIds, lineId) => {
    const line = lineMap.get(lineId)
    if (line) activeLines.push({ line, stationIds })
  })

  return { activeLines, activeStationIds }
}

// その時点での駅名を反映した駅の一覧を返す(駅名変更イベントを適用する)。
// upToDate を省略すると、すべての駅名変更を適用した最新の名前になる。
// upToOrderIndex の意味は computeMapState と同じ
export function stationsAt(
  stations: Station[],
  events: RailwayEvent[],
  upToDate?: string,
  upToOrderIndex?: number
): Station[] {
  const renames = sortEvents(events.filter(e => {
    if (e.type !== 'station_rename') return false
    if (upToDate === undefined || e.date < upToDate) return true
    if (e.date === upToDate) return upToOrderIndex === undefined || e.orderIndex <= upToOrderIndex
    return false
  }))
  if (renames.length === 0) return stations
  // 同じ駅として扱う駅(座標違いの乗換駅)は、まとめて改名する
  const keyOf = makeGroupKey(stations)
  const latest = new Map<string, { name: string; reading?: string }>()
  for (const e of renames) {
    if (e.type === 'station_rename') latest.set(keyOf(e.stationId), { name: e.newName, reading: e.newReading })
  }
  return stations.map(s => {
    const r = latest.get(keyOf(s.id))
    return r ? { ...s, name: r.name, reading: r.reading } : s
  })
}

export function getEventsForYear(events: RailwayEvent[], year: number): RailwayEvent[] {
  return sortEvents(events.filter(e => e.date.slice(0, 4) === String(year)))
}

// 編集画面の既定表示用: 廃止済みも含め、これまでに存在したすべての路線を、
// それぞれ駅数が最も多かった時点の形で返す(同数なら新しい方)
export function computeFullMapState(lines: Line[], events: RailwayEvent[]): MapState {
  const longest = new Map<string, string[]>()
  const seen = new Set<string>()
  for (const e of sortEvents(events)) {
    const key = `${e.date}\t${e.orderIndex}`
    if (seen.has(key)) continue
    seen.add(key)
    const state = computeMapState([], lines, events, e.date, e.orderIndex)
    for (const { line, stationIds } of state.activeLines) {
      const prev = longest.get(line.id)
      if (!prev || stationIds.length >= prev.length) longest.set(line.id, [...stationIds])
    }
  }
  const activeLines: ActiveLine[] = []
  const activeStationIds = new Set<string>()
  for (const line of lines) {
    if (line.parentLineId) continue   // 一部廃止で分かれた残り側は、元の路線に含まれている
    const stationIds = longest.get(line.id)
    if (!stationIds) continue
    activeLines.push({ line, stationIds })
    stationIds.forEach(id => activeStationIds.add(id))
  }
  return { activeLines, activeStationIds }
}
