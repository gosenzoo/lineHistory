import type { RailwayData, RailwayEvent, StationOp, Station } from './types'
import { makeGroupKey } from './stationGroups'
import { stationOpenItems, withOpenItems, stationChangeItems, withChangeItems, isLineEvent } from './stationOps'

// イベントが関わる路線(対象・新設のどちらも)
export function eventLineIds(e: RailwayEvent): string[] {
  switch (e.type) {
    case 'line_close': case 'line_style_change': case 'line_rename':
      return [e.lineId]
    case 'line_open': case 'line_extend': case 'line_repaint':
      // 区間を置き換えた元の路線と、その残り側の路線も含む
      return [e.lineId, ...(e.takeovers ?? []).flatMap(t => (t.tailLineId ? [t.lineId, t.tailLineId] : [t.lineId]))]
    case 'station_open':
      return [...new Set(stationOpenItems(e).map(it => it.lineId))]
    case 'section_close':
      return e.tailLineId ? [e.lineId, e.tailLineId] : [e.lineId]
    case 'section_replace':
      return [e.oldLineId, ...e.newLines.map(n => n.lineId)]
    case 'station_close':
      return e.lineIds ?? []
    case 'station_change':
      return []
  }
}

// イベントが関わる駅
export function eventStationIds(e: RailwayEvent): string[] {
  // 路線のイベントに付けた駅の開業で、新しくできる駅
  const opened = isLineEvent(e) ? (e.stationOps ?? []).flatMap(o => (o.op === 'open' ? [o.stationId] : [])) : []
  return opened.length > 0 ? [...ownStationIds(e), ...opened] : ownStationIds(e)
}

function ownStationIds(e: RailwayEvent): string[] {
  switch (e.type) {
    case 'line_open': case 'line_extend': case 'line_repaint':
      return e.stationIds
    case 'station_open':
      return stationOpenItems(e).flatMap(it => (it.afterStationId ? [it.stationId, it.afterStationId] : [it.stationId]))
    case 'station_close':
      return [e.stationId]
    case 'section_close':
      return [e.fromStationId, e.toStationId]
    case 'section_replace':
      return e.newLines.flatMap(n => n.stationIds)
    case 'line_close':
    case 'line_rename':
    case 'station_change':     // 駅の変更だけでは駅を残さない(路線から外れた駅は消してよい)
    case 'line_style_change':  // 区間の両端の駅は、その路線の開業・延伸などが持っている
      return []
  }
}

// どのイベントからも使われていない路線・駅・パス設定を取り除く
// (イベントを消したあとに、見えない駅や空の路線が残らないようにする)
export function pruneOrphans(input: RailwayData): RailwayData {
  // 無くなった駅に対する「駅の変更」は、先に取り除く
  const stationsInUse = new Set(input.events.flatMap(eventStationIds))
  const linesInUse = new Set(input.events.flatMap(eventLineIds))
  let changed = false
  const keptEvents = input.events.flatMap((e): RailwayEvent[] => {
    if (e.type === 'station_change') {
      const items = stationChangeItems(e)
      const kept = items.filter(it => stationsInUse.has(it.stationId))
      if (kept.length === items.length) return [e]
      changed = true
      return kept.length > 0 ? [withChangeItems(e, kept)] : []
    }
    // 路線のイベントに付けた、無くなった駅の廃止・変更と、無くなった路線への駅の開業も取り除く
    const gone = (o: StationOp) => (o.op === 'open' ? !!o.lineId && !linesInUse.has(o.lineId) : !stationsInUse.has(o.stationId))
    if (isLineEvent(e) && e.stationOps?.some(gone)) {
      changed = true
      const ops = e.stationOps.filter(o => !gone(o))
      return [{ ...e, stationOps: ops.length > 0 ? ops : undefined }]
    }
    return [e]
  })
  const data = changed ? { ...input, events: keptEvents } : input
  const usedLines = new Set(data.events.flatMap(eventLineIds))
  const usedStations = new Set(data.events.flatMap(eventStationIds))
  const lines = data.lines.filter(l => usedLines.has(l.id))
  const stations = relink(data.stations, data.stations.filter(s => usedStations.has(s.id)))
  const geometries = data.geometries.filter(g => usedLines.has(g.lineId))
  if (lines.length === data.lines.length && stations.length === data.stations.length
    && geometries.length === data.geometries.length) return data
  return { ...data, lines, stations, geometries }
}

// 同じ駅として扱う駅(linkedTo)のうち、つなぎ先の駅が無くなったものを、残った駅どうしでつなぎ直す
function relink(all: Station[], kept: Station[]): Station[] {
  const keptIds = new Set(kept.map(s => s.id))
  if (!kept.some(s => s.linkedTo && !keptIds.has(s.linkedTo))) return kept
  const keyOf = makeGroupKey(all)
  const head = new Map<string, string>()   // まとまり → 残った駅のうち先頭の駅
  // 新しい大元は、独自の駅名を持たない駅(大元の駅名を引き継いでいる駅)を優先する
  for (const s of [...kept.filter(x => !x.ownName), ...kept]) if (!head.has(keyOf(s.id))) head.set(keyOf(s.id), s.id)
  return kept.map(s => {
    const key = keyOf(s.id)
    if (keptIds.has(key)) return s   // つなぎ先の大元は残っている
    const h = head.get(key)!
    return h === s.id ? { ...s, linkedTo: undefined, ownName: undefined } : { ...s, linkedTo: h }
  })
}

// 路線に対する操作かどうか(その路線が無くなれば意味を失うイベント)
export function targetsLine(e: RailwayEvent, lineIds: Set<string>): boolean {
  switch (e.type) {
    case 'line_open': case 'line_extend': case 'line_close': case 'station_open': case 'section_close':
    case 'line_style_change': case 'line_rename':
      return lineIds.has(e.lineId)
    case 'section_replace':
      return lineIds.has(e.oldLineId)
    case 'line_repaint':
      return lineIds.has(e.lineId) || e.takeovers.some(t => lineIds.has(t.lineId))
    case 'station_close':
      return !!e.lineIds && e.lineIds.length > 0 && e.lineIds.every(id => lineIds.has(id))
    case 'station_change':
      return false
  }
}

// イベントを削除するとき、一緒に削除されるイベントの一覧(自身を含む)。
// 路線開業を消す場合は、その路線に対する延伸・駅開業・廃止なども消す
export function eventsRemovedWith(data: RailwayData, eventId: string): RailwayEvent[] {
  const target = data.events.find(e => e.id === eventId)
  if (!target) return []
  if (target.type !== 'line_open') return [target]
  const lineIds = new Set([target.lineId])
  // 一部廃止で分かれてできた残り側の路線も、元の路線と運命を共にする
  for (const e of data.events) {
    if (e.type === 'section_close' && e.tailLineId && lineIds.has(e.lineId)) lineIds.add(e.tailLineId)
    if (e.type === 'line_open' || e.type === 'line_extend' || e.type === 'line_repaint') {
      for (const t of e.takeovers ?? []) if (t.tailLineId && lineIds.has(t.lineId)) lineIds.add(t.tailLineId)
    }
  }
  return data.events.filter(e => e.id === eventId || targetsLine(e, lineIds))
}

// イベントを削除し、使われなくなった駅・路線も取り除く
export function deleteEvent(data: RailwayData, eventId: string): RailwayData {
  const removed = new Set(eventsRemovedWith(data, eventId).map(e => e.id))
  return pruneOrphans({ ...data, events: data.events.filter(e => !removed.has(e.id)) })
}

// 読み込んだデータの後始末: 使われていない駅・路線を取り除く
export function cleanupLoadedData(data: RailwayData): RailwayData {
  return pruneOrphans(data)
}

// 路線 lineId が通る駅 oldId を newId に付け替える(駅を別の駅として分離したとき、その路線の後のイベントも追従させる)。
// skipEventId のイベントは呼び出し側で書き換え済みなので対象外
export function replaceStationOnLine(
  events: RailwayEvent[], lineId: string, oldId: string, newId: string, skipEventId: string,
): RailwayEvent[] {
  const swap = (id: string) => (id === oldId ? newId : id)
  // イベントが持つ駅間の形も、この路線のものは付け替える
  const swapSegs = <T extends RailwayEvent>(e: T, own: boolean): T => {
    if (!e.segments?.some(s => (s.lineId ? s.lineId === lineId : own) && (s.fromStationId === oldId || s.toStationId === oldId))) return e
    return {
      ...e,
      segments: e.segments.map(s => ((s.lineId ? s.lineId === lineId : own)
        ? { ...s, fromStationId: swap(s.fromStationId), toStationId: swap(s.toStationId) }
        : s)),
    }
  }
  // 路線のイベントに付けた駅の操作(その路線の駅)
  const swapOps = (e: RailwayEvent): RailwayEvent => {
    if (!isLineEvent(e) || !e.stationOps) return e
    // (開業は、その駅を開業する路線が対象。ふつうはイベントの路線、指定があれば別の路線)
    const own = e.lineId === lineId
    if (!own && !e.stationOps.some(o => o.op === 'open' && o.lineId === lineId)) return e
    const ops: StationOp[] = e.stationOps.map(o => (o.op === 'open'
      ? ((o.lineId ?? e.lineId) === lineId
        ? { ...o, stationId: swap(o.stationId), afterStationId: o.afterStationId === null ? null : swap(o.afterStationId) } : o)
      : own ? { ...o, stationId: swap(o.stationId) } : o))
    return { ...e, stationOps: ops }
  }
  // 区間の置き換え: 元の路線の駅(区間の両端)と、置き換えた側の路線の駅
  const swapTakeovers = (e: RailwayEvent): RailwayEvent => {
    if ((e.type !== 'line_open' && e.type !== 'line_extend' && e.type !== 'line_repaint') || !e.takeovers) return e
    const own = e.lineId === lineId
    return {
      ...e,
      takeovers: e.takeovers.map(t => ({
        ...t,
        ...(t.lineId === lineId ? { fromStationId: swap(t.fromStationId), toStationId: swap(t.toStationId) } : {}),
        ...(own ? { as: [swap(t.as[0]), swap(t.as[1])] as [string, string] } : {}),
      })),
    }
  }
  // 前からある駅間の形の変更(どの路線のものかを必ず持つ)
  const swapMoveSegs = (e: RailwayEvent): RailwayEvent => {
    if (!e.moveSegments?.some(s => s.lineId === lineId && (s.fromStationId === oldId || s.toStationId === oldId))) return e
    return {
      ...e,
      moveSegments: e.moveSegments.map(s => (s.lineId === lineId
        ? { ...s, fromStationId: swap(s.fromStationId), toStationId: swap(s.toStationId) } : s)),
    }
  }
  return events.map(e => {
    if (e.id === skipEventId) return e
    return swapMoveSegs(swapSegs(swapOps(swapTakeovers(swapIds(e))), eventLineIds(e)[0] === lineId))
  })

  function swapIds(e: RailwayEvent): RailwayEvent {
    switch (e.type) {
      case 'line_open': case 'line_extend':
        return e.lineId === lineId
          ? { ...e, stationIds: e.stationIds.map(swap), ...(e.suspendedStationIds ? { suspendedStationIds: e.suspendedStationIds.map(swap) } : {}) }
          : e
      case 'line_repaint':
        return e.lineId === lineId ? { ...e, stationIds: e.stationIds.map(swap) } : e
      case 'station_open':
        return withOpenItems(e, stationOpenItems(e).map(it => (it.lineId === lineId
          ? { ...it, stationId: swap(it.stationId), afterStationId: it.afterStationId === null ? null : swap(it.afterStationId) }
          : it)))
      case 'section_close': case 'line_style_change':
        return e.lineId === lineId ? { ...e, fromStationId: swap(e.fromStationId), toStationId: swap(e.toStationId) } : e
      case 'section_replace':
        return e.oldLineId === lineId
          ? { ...e, newLines: e.newLines.map(n => ({ ...n, stationIds: n.stationIds.map(swap) })) }
          : e
      case 'station_close':
        // この路線だけを対象にした廃駅のみ付け替える(全路線対象の廃駅は、元の駅を指したまま)
        return e.stationId === oldId && e.lineIds?.length === 1 && e.lineIds[0] === lineId ? { ...e, stationId: newId } : e
      default:
        return e
    }
  }
}

// 駅名ラベルの「今の位置」を変える: その駅の位置を最後に決めているイベントを書き換える
// (まだどのイベントも決めていなければ、その駅が最初に出てくるイベントに持たせる)。
// offset = undefined: そのイベントでの位置の指定を外す(それより前の位置、または既定の位置に戻る)
export function setLatestLabelOffset(
  data: RailwayData, stationId: string, offset: { dx: number; dy: number } | undefined,
): RailwayData {
  const sorted = [...data.events].sort((a, b) => a.date.localeCompare(b.date) || a.orderIndex - b.orderIndex)
  const owner = [...sorted].reverse().find(e => e.labelOffsets && stationId in e.labelOffsets)
    ?? sorted.find(e => eventStationIds(e).includes(stationId))
  if (!owner) return data
  return {
    ...data,
    events: data.events.map(e => {
      if (e.id !== owner.id) return e
      const next = { ...e.labelOffsets }
      if (offset) next[stationId] = offset
      else delete next[stationId]
      return { ...e, labelOffsets: Object.keys(next).length > 0 ? next : undefined }
    }),
  }
}
