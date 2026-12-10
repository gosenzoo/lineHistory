// 同じ日のイベントの並べ替えと、並べ替えたあとの整合性の確認
import type { RailwayData, RailwayEvent } from './types'
import { computeMapState } from './engine'
import { makeGroupKey } from './stationGroups'
import { stationOpenItems, eventChanges, isLineEvent } from './stationOps'

export function sortEvents(events: RailwayEvent[]): RailwayEvent[] {
  return [...events].sort((a, b) => a.date.localeCompare(b.date) || a.orderIndex - b.orderIndex)
}

// 同じ日のイベントの中で、movedId を beforeId の前(beforeId = null なら最後)へ動かし、
// その日のイベントの順番を 0 から振り直す。動かせない(日付が違う等)場合は null。
// 同じ順番を持つイベント(同時に起こるまとまり)は、動かしたもの以外はまとまりのまま残す
export function moveEventInDay(events: RailwayEvent[], movedId: string, beforeId: string | null): RailwayEvent[] | null {
  const moved = events.find(e => e.id === movedId)
  if (!moved || movedId === beforeId) return null
  const day = sortEvents(events.filter(e => e.date === moved.date))
  const rest = day.filter(e => e.id !== movedId)
  const at = beforeId === null ? rest.length : rest.findIndex(e => e.id === beforeId)
  if (at === -1) return null
  const order = [...rest.slice(0, at), moved, ...rest.slice(at)]
  if (order.every((e, i) => e.id === day[i].id)) return null   // 位置が変わらない
  const index = new Map<string, number>()
  let n = -1
  order.forEach((e, i) => {
    const prev = order[i - 1]
    if (!prev || e.id === movedId || prev.id === movedId || prev.orderIndex !== e.orderIndex) n++
    index.set(e.id, n)
  })
  return sortEvents(events.map(e => (index.has(e.id) ? { ...e, orderIndex: index.get(e.id)! } : e)))
}

export interface EventProblem { eventId: string; message: string }

// 各イベントが、その直前の状態に対して成り立つかを調べる
// (まだ無い路線への延伸、まだ無い駅の変更、すでに廃止された路線の廃止 など)
export function eventProblems(data: Pick<RailwayData, 'stations' | 'lines' | 'events'>): EventProblem[] {
  const out: EventProblem[] = []
  const lineName = (id: string) => data.lines.find(l => l.id === id)?.name ?? '路線'
  const stName = (id: string) => data.stations.find(s => s.id === id)?.name ?? '駅'
  const keyOf = makeGroupKey(data.stations)

  for (const e of sortEvents(data.events)) {
    const before = computeMapState(data.stations, data.lines, data.events, e.date, e.orderIndex - 1)
    // 1本にまとめられて無くなった線を指すイベントは、まとめた先の線を見る
    const lineOf = (id: string) => before.activeLines.find(l => l.line.id === (before.activeLines.some(x => x.line.id === id) ? id : before.lineAlias?.[id] ?? id))?.stationIds
    const bad = (message: string) => out.push({ eventId: e.id, message })
    const needLine = (id: string): string[] | undefined => {
      const ids = lineOf(id)
      if (!ids) bad(`「${lineName(id)}」がまだ無い(または廃止済みの)時点になります`)
      return ids
    }
    const needOn = (ids: string[], sid: string, lineId: string) => {
      if (!ids.includes(sid)) bad(`「${stName(sid)}」が「${lineName(lineId)}」に無い時点になります`)
    }
    // 駅がその時点にあるか(同じ駅として扱う別座標の駅でもよい)
    const activeKeys = new Set([...before.activeStationIds].map(keyOf))

    switch (e.type) {
      case 'line_open':
        if (lineOf(e.lineId)) bad(`「${lineName(e.lineId)}」がすでに開業している時点になります`)
        break
      case 'line_extend': case 'line_close':
        needLine(e.lineId)
        break
      case 'line_repaint':
        if (e.direction) needLine(e.lineId)
        break
      case 'section_close': case 'line_style_change': {
        const ids = needLine(e.lineId)
        if (ids) { needOn(ids, e.fromStationId, e.lineId); needOn(ids, e.toStationId, e.lineId) }
        break
      }
      case 'section_replace':
        needLine(e.oldLineId)
        break
      case 'station_open': {
        // 同じイベントで先に開業した駅の次に置く場合がある
        const placed = new Map<string, string[]>()
        for (const it of stationOpenItems(e)) {
          const ids = placed.get(it.lineId) ?? needLine(it.lineId)
          if (!ids) continue
          if (it.afterStationId !== null) needOn(ids, it.afterStationId, it.lineId)
          if (ids.includes(it.stationId)) bad(`「${stName(it.stationId)}」がすでに「${lineName(it.lineId)}」にある時点になります`)
          placed.set(it.lineId, [...ids, it.stationId])
        }
        break
      }
      case 'station_close': {
        const on = before.activeLines.filter(l => l.stationIds.includes(e.stationId)).map(l => l.line.id)
        if (on.length === 0) bad(`「${stName(e.stationId)}」がまだ無い(または廃止済みの)時点になります`)
        else for (const id of e.lineIds ?? []) if (!on.includes(id)) bad(`「${stName(e.stationId)}」が「${lineName(id)}」に無い時点になります`)
        break
      }
      case 'station_change':
        for (const c of eventChanges(e)) {
          if (!activeKeys.has(keyOf(c.stationId))) bad(`「${stName(c.stationId)}」がまだ無い(または廃止済みの)時点になります`)
        }
        break
    }

    // 置き換える(塗り替える)区間が、元の路線にあるか
    if (e.type === 'line_open' || e.type === 'line_extend' || e.type === 'line_repaint') {
      for (const t of e.takeovers ?? []) {
        const ids = needLine(t.lineId)
        if (ids) { needOn(ids, t.fromStationId, t.lineId); needOn(ids, t.toStationId, t.lineId) }
      }
    }

    // 路線のイベントと同時に行う駅の操作
    if (isLineEvent(e) && e.stationOps) {
      const after = computeMapState(data.stations, data.lines, data.events, e.date, e.orderIndex)
      const idsOf = (lid: string) => [...(lineOf(lid) ?? []), ...(after.activeLines.find(l => l.line.id === lid)?.stationIds ?? [])]
      const ids = idsOf(e.lineId)
      for (const o of e.stationOps) {
        if (o.op === 'open' && o.lineId && o.lineId !== e.lineId) {
          // 別の路線に同時に開業する駅(乗換駅)
          const other = needLine(o.lineId)
          if (other && o.afterStationId !== null) needOn(idsOf(o.lineId), o.afterStationId, o.lineId)
          continue
        }
        if (ids.length === 0) continue
        if (o.op === 'open') { if (o.afterStationId !== null) needOn(ids, o.afterStationId, e.lineId) }
        else needOn(ids, o.stationId, e.lineId)
      }
    }
  }
  return out
}

// 並べ替えで新しく生じた問題(並べ替える前からあった問題は数えない)
export function newProblems(before: EventProblem[], after: EventProblem[]): EventProblem[] {
  const had = new Set(before.map(p => `${p.eventId}\t${p.message}`))
  return after.filter(p => !had.has(`${p.eventId}\t${p.message}`))
}
