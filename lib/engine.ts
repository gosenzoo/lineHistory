import type { Station, Line, RailwayEvent, MapState, ActiveLine, LineGeometry, LineSegmentGeometry, LineRestyle, RailwayData } from './types'
import { makeGroupKey } from './stationGroups'
import { splitSegment, mergeSegments } from './geometryEdit'
import { stationOpenItems, eventOpens, eventCloses, eventChanges, isLineEvent } from './stationOps'

function sortEvents(events: RailwayEvent[]): RailwayEvent[] {
  return [...events].sort((a, b) => {
    const d = a.date.localeCompare(b.date)
    return d !== 0 ? d : a.orderIndex - b.orderIndex
  })
}

function inRange(e: RailwayEvent, upToDate?: string, upToOrderIndex?: number): boolean {
  if (upToDate === undefined || e.date < upToDate) return true
  if (e.date === upToDate) return upToOrderIndex === undefined || e.orderIndex <= upToOrderIndex
  return false
}

// イベントが持つ駅間の形のうち、路線の指定がないものが属する路線
export function ownLineId(e: RailwayEvent): string | undefined {
  switch (e.type) {
    case 'line_open': case 'line_extend': case 'line_close': case 'station_open':
    case 'section_close': case 'line_style_change':
      return e.lineId
    case 'section_replace': return e.oldLineId
    case 'station_close':   return e.lineIds?.[0]
    case 'station_change':  return undefined
  }
}

// イベントを順に適用して、路線ごとの駅の並びと(withGeo のとき)駅間の形を求める
function fold(
  stations: Station[], events: RailwayEvent[],
  upToDate: string | undefined, upToOrderIndex: number | undefined, withGeo: boolean,
) {
  const filtered = sortEvents(events.filter(e => inRange(e, upToDate, upToOrderIndex)))

  const activeLinesMap = new Map<string, string[]>()
  // 路線 → 駅間の形。廃止された路線・区間の形も残しておく(消去アニメーションで使う)
  const segs = new Map<string, LineSegmentGeometry[]>()
  // 路線 → 路線タイプの上書き(線の途中の点を端にした「路線タイプ変更」)
  const restyles = new Map<string, LineRestyle[]>()
  const stationById = withGeo ? new Map(stations.map(s => [s.id, s])) : null
  const posOf = (id: string) => stationById?.get(id)
  const getSegs = (lineId: string) => segs.get(lineId) ?? []
  const setSeg = (lineId: string, seg: LineSegmentGeometry) => {
    segs.set(lineId, [
      ...getSegs(lineId).filter(s => !(s.fromStationId === seg.fromStationId && s.toStationId === seg.toStationId)),
      seg,
    ])
  }

  // 路線の途中に駅を開業する
  const openStation = (lineId: string, stationId: string, afterStationId: string | null) => {
    const list = activeLinesMap.get(lineId)
    if (!list || list.includes(stationId)) return
    if (afterStationId === null) {
      list.unshift(stationId)
    } else {
      const idx = list.indexOf(afterStationId)
      if (idx === -1) return
      list.splice(idx + 1, 0, stationId)
    }
    if (withGeo) {
      // 既定では、線の形はそのままで、新しい駅が元の線の上に乗る(中間点は駅の手前・先に振り分ける)
      const idx = list.indexOf(stationId)
      const prev = list[idx - 1], next = list[idx + 1]
      const p = posOf(stationId)
      if (idx > 0 && next && p) {
        segs.set(lineId, splitSegment(getSegs(lineId), prev, next, stationId, p, posOf))
      }
    }
  }

  // 駅を廃止する(lineIds を省略すると、すべての路線から外す)
  const closeStation = (stationId: string, lineIds?: string[]) => {
    for (const lineId of lineIds ?? [...activeLinesMap.keys()]) {
      const list = activeLinesMap.get(lineId)
      if (!list) continue
      const idx = list.indexOf(stationId)
      if (idx === -1) continue
      // 既定では、両隣の駅間の形をつないで1つの駅間にする(駅の跡に通過点を残し、線の形は保つ)
      if (withGeo) {
        const old = getSegs(lineId)
        segs.set(lineId, [
          ...mergeSegments(old, list, stationId, posOf(stationId)),
          // 廃止された駅の前後の駅間の形も残しておく(廃止前の路線を描く画面で使う)
          ...old.filter(s =>
            (s.fromStationId === list[idx - 1] && s.toStationId === stationId)
            || (s.fromStationId === stationId && s.toStationId === list[idx + 1])),
        ])
      }
      list.splice(idx, 1)
    }
  }

  for (const event of filtered) {
    switch (event.type) {
      case 'line_open':
        activeLinesMap.set(event.lineId, [...event.stationIds])
        if (withGeo) { segs.set(event.lineId, []); restyles.delete(event.lineId) }
        break

      case 'station_open':
        // 同時に開業する駅を、順に入れる
        for (const it of stationOpenItems(event)) openStation(it.lineId, it.stationId, it.afterStationId)
        break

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

      case 'station_close':
        closeStation(event.stationId, event.lineIds)
        break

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
          if (tail.length >= 2 && event.tailLineId) {
            activeLinesMap.set(event.tailLineId, tail)
            // 後ろ側の路線は、元の路線の形を引き継ぐ
            if (withGeo) {
              segs.set(event.tailLineId, [...getSegs(event.lineId)])
              restyles.set(event.tailLineId, [...(restyles.get(event.lineId) ?? [])])
            }
          }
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
          // 新しい路線は、元の路線の形を引き継ぐ
          if (withGeo && lineId !== event.oldLineId) {
            for (const seg of getSegs(event.oldLineId)) setSeg(lineId, seg)
            restyles.set(lineId, [...(restyles.get(event.oldLineId) ?? [])])
          }
        }
        break
      }

      case 'line_style_change': {
        if (!withGeo) break
        const list = activeLinesMap.get(event.lineId)
        if (!list) break
        let i = list.indexOf(event.fromStationId)
        let j = list.indexOf(event.toStationId)
        if (i === -1 || j === -1) break
        if (i > j) [i, j] = [j, i]
        const prevRestyles = restyles.get(event.lineId) ?? []
        const pa = event.fromPoint ?? posOf(list[i]), pb = event.toPoint ?? posOf(list[j])
        if (event.fromPoint || event.toPoint || prevRestyles.length > 0) {
          // 線の途中の点が端: 線の形(駅間の設定)には触れず、2点の間の見た目だけを上書きする。
          // (すでに上書きがある路線では、駅から駅への変更も上書きとして重ねて、新しい変更が上に来るようにする)
          if (pa && pb) restyles.set(event.lineId, [...prevRestyles, { a: { x: pa.x, y: pa.y }, b: { x: pb.x, y: pb.y }, style: event.style }])
        }
        if (event.fromPoint || event.toPoint) break
        for (let k = i; k < j; k++) {
          const cur = getSegs(event.lineId).find(s => s.fromStationId === list[k] && s.toStationId === list[k + 1])
          setSeg(event.lineId, {
            ...cur,
            fromStationId: list[k], toStationId: list[k + 1],
            // 区間の途中での切り替えは無くし、区間全体を新しいタイプにする
            waypoints: (cur?.waypoints ?? []).map(w => (w.style ? { ...w, style: undefined } : w)),
            style: event.style,
          })
        }
        break
      }

      case 'station_change':
        break
    }

    // 路線のイベントと同時に行う駅の開業・廃止(その路線の中だけ)
    if (isLineEvent(event) && event.stationOps) {
      for (const o of eventOpens(event)) openStation(o.lineId, o.stationId, o.afterStationId)
      for (const c of eventCloses(event)) closeStation(c.stationId, c.lineIds)
    }

    // このイベントで定義された駅間の形(既定の形より優先する)
    if (withGeo && event.segments) {
      const own = ownLineId(event)
      for (const seg of event.segments) {
        const lineId = seg.lineId ?? own
        if (lineId) setSeg(lineId, seg)
      }
    }
  }

  return { activeLinesMap, segs, restyles }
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
  const { activeLinesMap } = fold([], events, upToDate, upToOrderIndex, false)

  const activeStationIds = new Set<string>()
  activeLinesMap.forEach(stationIds => stationIds.forEach(id => activeStationIds.add(id)))

  const activeLines: ActiveLine[] = []
  activeLinesMap.forEach((stationIds, lineId) => {
    const line = lineMap.get(lineId)
    if (line) activeLines.push({ line, stationIds })
  })

  return { activeLines, activeStationIds }
}

// その時点での路線の形(駅間ごとの中間点・路線タイプ)を、イベントから求める。
// 形と路線タイプは、その駅間ができたイベント(と、路線タイプ変更イベント)が決める。
// 廃止済みの路線・区間の形も残る。upToDate を省略すると、すべてのイベントを適用した形になる。
// アニメーションの向きなど路線ごとの設定は data.geometries のものをそのまま載せる
export function geometriesAt(
  data: Pick<RailwayData, 'stations' | 'events' | 'geometries'>,
  upToDate?: string,
  upToOrderIndex?: number
): LineGeometry[] {
  const { segs, restyles } = fold(data.stations, data.events, upToDate, upToOrderIndex, true)
  const rs = (lineId: string) => { const r = restyles.get(lineId); return r && r.length > 0 ? { restyles: r } : {} }
  const out: LineGeometry[] = []
  const seen = new Set<string>()
  for (const g of data.geometries) {
    seen.add(g.lineId)
    out.push({ ...g, segments: segs.get(g.lineId) ?? [], ...rs(g.lineId) })
  }
  for (const [lineId, segments] of segs) {
    if (!seen.has(lineId)) out.push({ lineId, segments, ...rs(lineId) })
  }
  return out
}

// その時点での駅名・駅の状態を反映した駅の一覧を返す(「駅の変更」イベントを適用する)。
// upToDate を省略すると、すべての変更を適用した最新の状態になる。
// upToOrderIndex の意味は computeMapState と同じ
export function stationsAt(
  stations: Station[],
  events: RailwayEvent[],
  upToDate?: string,
  upToOrderIndex?: number
): Station[] {
  const changes = sortEvents(events.filter(e => inRange(e, upToDate, upToOrderIndex)))
  if (changes.length === 0) return stations
  // 同じ駅として扱う駅(座標違いの乗換駅)は、まとめて変更する
  const keyOf = makeGroupKey(stations)
  const names = new Map<string, { name: string; reading?: string }>()
  const suspended = new Map<string, boolean>()
  const offsets = new Map<string, { dx: number; dy: number }>()   // 駅名ラベルの位置(駅ごと)
  for (const e of changes) {
    for (const [sid, off] of Object.entries(e.labelOffsets ?? {})) offsets.set(sid, off)
    if (e.type === 'line_open' || e.type === 'line_extend') {
      // 休止駅として開業する駅(その路線の駅に含まれるものだけ)
      for (const sid of e.suspendedStationIds ?? []) if (e.stationIds.includes(sid)) suspended.set(keyOf(sid), true)
    }
    // 休止駅として開業する駅(駅開業イベント、路線のイベントに付けた駅の開業)
    for (const o of eventOpens(e)) if (o.suspended) suspended.set(keyOf(o.stationId), true)
    // 駅名・状態の変更(駅の変更イベント、路線のイベントに付けた駅の変更)
    for (const c of eventChanges(e)) {
      const key = keyOf(c.stationId)
      if (c.newName !== undefined) names.set(key, { name: c.newName, reading: c.newReading })
      if (c.newState) suspended.set(key, c.newState === 'suspended')
    }
  }
  return stations.map(s => {
    const key = keyOf(s.id)
    const r = names.get(key)
    const sus = suspended.get(key)
    const off = offsets.get(s.id)
    if (!r && sus === undefined && !off) return s
    return {
      ...s,
      ...(r ? { name: r.name, reading: r.reading } : {}),
      ...(sus === undefined ? {} : { suspended: sus || undefined }),
      ...(off ? { labelOffset: off.dx === 0 && off.dy === 0 ? undefined : off } : {}),
    }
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
