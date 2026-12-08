import type { Station, Line, RailwayEvent, MapState, ActiveLine, LineGeometry, LineSegmentGeometry, LineRestyle, RailwayData, Takeover } from './types'
import { makeGroupKey, syncLinkedNames } from './stationGroups'
import { segmentTangents } from './geometry'
import { splitSegment, mergeSegments, reverseChain } from './geometryEdit'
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
    case 'section_close': case 'line_style_change': case 'line_repaint': case 'line_rename':
      return e.lineId
    case 'section_replace': return e.oldLineId
    case 'station_close':   return e.lineIds?.[0]
    case 'station_change':  return undefined
  }
}

// イベント(同じ日付・順番のまとまり)の前後で、新しくできた駅間
export function newPairsBetween(
  before: { line: { id: string }; stationIds: string[] }[],
  after: { line: { id: string }; stationIds: string[] }[],
): { lineId: string; fromStationId: string; toStationId: string }[] {
  const pairsOf = (lines: typeof before) => new Map(lines.map(({ line, stationIds }) =>
    [line.id, stationIds.slice(0, -1).map((id, i) => [id, stationIds[i + 1]] as const)]))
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

// イベントが、本体のアニメーションの前に「線や駅の移動」を持つか
export function hasMoves(e: RailwayEvent): boolean {
  return (!!e.stationMoves && Object.keys(e.stationMoves).length > 0) || (!!e.moveSegments && e.moveSegments.length > 0)
}

// movesOnly: 最後のイベント(upToDate・upToOrderIndex ちょうどのもの)は、線や駅の移動だけを適用する
// (再生時の「移動してからアニメーション」の、移動が終わった時点の状態)
const isPartial = (e: RailwayEvent, upToDate: string | undefined, upToOrderIndex: number | undefined, movesOnly: boolean) =>
  movesOnly && e.date === upToDate && e.orderIndex === upToOrderIndex

// イベントを順に適用して、路線ごとの駅の並びと(withGeo のとき)駅間の形を求める
function fold(
  stations: Station[], events: RailwayEvent[],
  upToDate: string | undefined, upToOrderIndex: number | undefined, withGeo: boolean, movesOnly = false,
) {
  const filtered = sortEvents(events.filter(e => inRange(e, upToDate, upToOrderIndex)))
  // 同じ駅として扱う駅(乗換駅は路線ごとに別の駅)
  const keyOf = makeGroupKey(stations)

  const activeLinesMap = new Map<string, string[]>()
  // 路線 → 駅間の形。廃止された路線・区間の形も残しておく(消去アニメーションで使う)
  const segs = new Map<string, LineSegmentGeometry[]>()
  // 路線 → 路線タイプの上書き(線の途中の点を端にした「路線タイプ変更」)
  const restyles = new Map<string, LineRestyle[]>()
  // 駅の位置(イベントで動かした駅は、その時点の位置)
  const pos = new Map<string, { x: number; y: number }>(withGeo ? stations.map(s => [s.id, { x: s.x, y: s.y }]) : [])
  const posOf = (id: string) => pos.get(id)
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

  // 駅を廃止する(lineIds を省略すると、すべての路線から外す)。
  // 乗換駅は路線ごとに別の駅なので、同じ駅として扱う駅もまとめて外す
  const closeStation = (stationId: string, lineIds?: string[]) => {
    const key = keyOf(stationId)
    for (const lineId of lineIds ?? [...activeLinesMap.keys()]) {
      const list = activeLinesMap.get(lineId)
      if (!list) continue
      for (const sid of [...new Set(list.filter(id => id === stationId || keyOf(id) === key))]) removeFrom(lineId, list, sid)
    }
  }
  const removeFrom = (lineId: string, list: string[], stationId: string) => {
    {
      const idx = list.indexOf(stationId)
      if (idx === -1) return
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

  // 路線の区間 list[i]〜list[j] を外す。手前(head)と先(tail)のうち、駅が1つしか残らない側は路線として残らない
  const removeSection = (lineId: string, list: string[], i: number, j: number, tailLineId?: string) => {
    const head = list.slice(0, i + 1)
    const tail = list.slice(j)
    if (head.length >= 2) {
      activeLinesMap.set(lineId, head)
      if (tail.length >= 2 && tailLineId) {
        activeLinesMap.set(tailLineId, tail)
        // 後ろ側の路線は、元の路線の形を引き継ぐ
        if (withGeo) {
          segs.set(tailLineId, [...getSegs(lineId)])
          restyles.set(tailLineId, [...(restyles.get(lineId) ?? [])])
        }
      }
    } else if (tail.length >= 2) {
      activeLinesMap.set(lineId, tail)
    } else {
      activeLinesMap.delete(lineId)
    }
  }

  // 別の路線の区間を置き換える(塗り替える): 元の路線から区間を外し、その形を控えておく。
  // 戻り値は、置き換える側の路線の駅 ID に直した駅間の形(元の路線の向きの並び)
  const takeSections = (takeovers: Takeover[] | undefined): { as: [string, string]; chain: LineSegmentGeometry[] }[] => {
    const out: { as: [string, string]; chain: LineSegmentGeometry[] }[] = []
    for (const t of takeovers ?? []) {
      const list = activeLinesMap.get(t.lineId)
      if (!list) continue
      let i = list.indexOf(t.fromStationId), j = list.indexOf(t.toStationId)
      if (i === -1 || j === -1 || i === j) continue
      let as = t.as
      if (i > j) { [i, j] = [j, i]; as = [as[1], as[0]] }
      if (withGeo) {
        const section = list.slice(i, j + 1)
        const mapped = [as[0], ...section.slice(1, -1), as[1]]
        const old = getSegs(t.lineId)
        // 曲線の形は隣の駅間によって変わるので、区間の境目の向きを控えて、置き換えの前後で形が変わらないようにする
        const geo = { lineId: t.lineId, segments: old }
        const tan = (k: number) => segmentTangents(list, pos, geo, k)
        const chain = section.slice(0, -1).map((a, k): LineSegmentGeometry => {
          const seg = old.find(s => s.fromStationId === a && s.toStationId === section[k + 1])
          return { ...seg, waypoints: seg?.waypoints ?? [], lineId: undefined, fromStationId: mapped[k], toStationId: mapped[k + 1] }
        })
        chain[0] = { ...chain[0], fromTangent: tan(i).from }
        chain[chain.length - 1] = { ...chain[chain.length - 1], toTangent: tan(j - 1).to }
        // 元の路線に残る、区間の手前・先の駅間
        const keep = (k: number, side: 'from' | 'to') => {
          if (k < 0 || k > list.length - 2) return
          const v = tan(k)[side]
          if (!v) return
          const seg = old.find(s => s.fromStationId === list[k] && s.toStationId === list[k + 1])
            ?? { fromStationId: list[k], toStationId: list[k + 1], waypoints: [] }
          setSeg(t.lineId, { ...seg, ...(side === 'to' ? { toTangent: v } : { fromTangent: v }) })
        }
        keep(i - 1, 'to'); keep(j, 'from')
        out.push({ as, chain })
      }
      removeSection(t.lineId, list, i, j, t.tailLineId)
    }
    return out
  }
  // 控えておいた形を、置き換えた側の路線に写す(路線の並びが元の路線と逆向きなら、形も逆向きにする)
  const copySections = (lineId: string, taken: { as: [string, string]; chain: LineSegmentGeometry[] }[]) => {
    const list = activeLinesMap.get(lineId)
    if (!list) return
    for (const { as, chain } of taken) {
      const p = list.lastIndexOf(as[0]), q = list.lastIndexOf(as[1])
      for (const seg of p > q ? reverseChain(chain) : chain) setSeg(lineId, seg)
    }
  }

  for (const event of filtered) {
    // 線や駅の移動(イベント本体より先に起こる)
    for (const [sid, p] of Object.entries(event.stationMoves ?? {})) if (withGeo) pos.set(sid, p)
    if (withGeo && event.moveSegments) {
      for (const seg of event.moveSegments) {
        const lineId = seg.lineId ?? ownLineId(event)
        if (lineId) setSeg(lineId, { ...seg, lineId: undefined })
      }
    }
    if (isPartial(event, upToDate, upToOrderIndex, movesOnly)) continue

    switch (event.type) {
      case 'line_open': {
        const taken = takeSections(event.takeovers)
        activeLinesMap.set(event.lineId, [...event.stationIds])
        if (withGeo) { segs.set(event.lineId, []); restyles.delete(event.lineId); copySections(event.lineId, taken) }
        break
      }

      case 'line_repaint': {
        const taken = takeSections(event.takeovers)
        const list = activeLinesMap.get(event.lineId)
        if (list && event.direction) {
          if (event.direction === 'end') list.push(...event.stationIds)
          else list.unshift(...event.stationIds)
        } else {
          activeLinesMap.set(event.lineId, [...event.stationIds])
          if (withGeo) { segs.set(event.lineId, []); restyles.delete(event.lineId) }
        }
        if (withGeo) copySections(event.lineId, taken)
        break
      }

      case 'station_open':
        // 同時に開業する駅を、順に入れる
        for (const it of stationOpenItems(event)) openStation(it.lineId, it.stationId, it.afterStationId)
        break

      case 'line_extend': {
        const taken = takeSections(event.takeovers)
        const list = activeLinesMap.get(event.lineId)
        if (list) {
          if (event.direction === 'end') {
            list.push(...event.stationIds)
          } else {
            list.unshift(...event.stationIds)
          }
          if (withGeo) copySections(event.lineId, taken)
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
        removeSection(event.lineId, list, i, j, event.tailLineId)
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

// その時点での路線名・路線記号・路線色を反映した路線の一覧を返す(「路線名の変更」を適用する)。
// 分かれた区間の路線(parentLineId を持つ路線)にも、元の路線と同じ変更がかかる
export function linesAt(
  lines: Line[],
  events: RailwayEvent[],
  upToDate?: string,
  upToOrderIndex?: number,
  movesOnly = false,
): Line[] {
  const renames = sortEvents(events.filter(e => e.type === 'line_rename' && inRange(e, upToDate, upToOrderIndex)))
  if (renames.length === 0) return lines
  const rootOf = (id: string) => lines.find(l => l.id === id)?.parentLineId ?? id
  const changed = new Map<string, Partial<Line>>()
  for (const e of renames) {
    if (e.type !== 'line_rename' || isPartial(e, upToDate, upToOrderIndex, movesOnly)) continue
    const root = rootOf(e.lineId)
    changed.set(root, {
      ...changed.get(root),
      ...(e.name !== undefined ? { name: e.name } : {}),
      ...(e.badge !== undefined ? { badge: e.badge || undefined } : {}),
      ...(e.color !== undefined ? { color: e.color } : {}),
    })
  }
  return lines.map(l => { const c = changed.get(rootOf(l.id)); return c ? { ...l, ...c } : l })
}

// その時点での路線記号の位置(「路線ID|start」「路線ID|end」→ 既定の位置からのずらし量)
export function badgeOffsetsAt(events: RailwayEvent[], upToDate?: string, upToOrderIndex?: number): Record<string, { dx: number; dy: number }> {
  const out: Record<string, { dx: number; dy: number }> = {}
  for (const e of sortEvents(events.filter(ev => ev.badgeOffsets && inRange(ev, upToDate, upToOrderIndex)))) {
    for (const [key, off] of Object.entries(e.badgeOffsets ?? {})) {
      if (off.dx === 0 && off.dy === 0) delete out[key]
      else out[key] = off
    }
  }
  return out
}

// upToDate: YYYY-MM-DD inclusive
// upToOrderIndex: same-date events with orderIndex > this value are excluded (undefined = include all)
// stations: 同じ駅として扱う駅(乗換駅)をまとめて廃止するために使う(位置は使わない)
export function computeMapState(
  stations: Station[],
  lines: Line[],
  events: RailwayEvent[],
  upToDate: string,
  upToOrderIndex?: number,
  movesOnly = false,
): MapState {
  const lineMap = new Map(linesAt(lines, events, upToDate, upToOrderIndex, movesOnly).map(l => [l.id, l]))
  const { activeLinesMap } = fold(stations, events, upToDate, upToOrderIndex, false, movesOnly)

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
  upToOrderIndex?: number,
  movesOnly = false,
): LineGeometry[] {
  const { segs, restyles } = fold(data.stations, data.events, upToDate, upToOrderIndex, true, movesOnly)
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

// その時点での駅名・駅の状態・駅の位置を反映した駅の一覧を返す(「駅の変更」や、駅の移動を適用する)。
// upToDate を省略すると、すべての変更を適用した最新の状態になる。
// upToOrderIndex・movesOnly の意味は computeMapState と同じ
export function stationsAt(
  stations: Station[],
  events: RailwayEvent[],
  upToDate?: string,
  upToOrderIndex?: number,
  movesOnly = false,
): Station[] {
  // 同じ駅として扱う駅は、大元の駅の駅名を引き継ぐ(独自の駅名を持つ駅を除く)
  stations = syncLinkedNames(stations)
  const changes = sortEvents(events.filter(e => inRange(e, upToDate, upToOrderIndex)))
  if (changes.length === 0) return stations
  // 同じ駅として扱う駅(座標違いの乗換駅)は、まとめて変更する
  const keyOf = makeGroupKey(stations)
  // 独自の駅名を持つ駅は、駅名とその位置を自分だけで持つ
  const own = new Set(stations.filter(s => s.ownName).map(s => s.id))
  const nameKey = (sid: string) => (own.has(sid) ? `own:${sid}` : keyOf(sid))
  const names = new Map<string, { name: string; reading?: string }>()
  const suspended = new Map<string, boolean>()
  const offsets = new Map<string, { dx: number; dy: number }>()   // 駅名ラベルの位置(駅ごと)
  // 同じ駅として扱う駅のまとまりで、最後に決めた駅名の位置(自分の位置を持たない駅が使う。
  // 駅名を出す駅が廃止されて、同じ乗換駅の別の駅が駅名を出すようになっても、位置が変わらない)
  const groupOffsets = new Map<string, { dx: number; dy: number }>()
  const moved = new Map<string, { x: number; y: number }>()       // イベントで動かした駅の位置
  for (const e of changes) {
    for (const [sid, off] of Object.entries(e.labelOffsets ?? {})) { offsets.set(sid, off); if (!own.has(sid)) groupOffsets.set(keyOf(sid), off) }
    for (const [sid, p] of Object.entries(e.stationMoves ?? {})) moved.set(sid, p)
    if (isPartial(e, upToDate, upToOrderIndex, movesOnly)) continue
    if (e.type === 'line_open' || e.type === 'line_extend') {
      // 休止駅として開業する駅(その路線の駅に含まれるものだけ)
      for (const sid of e.suspendedStationIds ?? []) if (e.stationIds.includes(sid)) suspended.set(keyOf(sid), true)
    }
    // 休止駅として開業する駅(駅開業イベント、路線のイベントに付けた駅の開業)
    for (const o of eventOpens(e)) if (o.suspended) suspended.set(keyOf(o.stationId), true)
    // 駅名・状態の変更(駅の変更イベント、路線のイベントに付けた駅の変更)
    for (const c of eventChanges(e)) {
      const key = keyOf(c.stationId)
      if (c.newName !== undefined) names.set(nameKey(c.stationId), { name: c.newName, reading: c.newReading })
      if (c.newState) suspended.set(key, c.newState === 'suspended')
    }
  }
  return stations.map(s => {
    const key = keyOf(s.id)
    const r = names.get(nameKey(s.id))
    const sus = suspended.get(key)
    const off = offsets.get(s.id) ?? (own.has(s.id) ? undefined : groupOffsets.get(key))
    const at = moved.get(s.id)
    if (!r && sus === undefined && !off && !at) return s
    return {
      ...s,
      ...(at ? { x: at.x, y: at.y } : {}),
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
export function computeFullMapState(lines: Line[], events: RailwayEvent[], stations: Station[] = []): MapState {
  const longest = new Map<string, string[]>()
  const seen = new Set<string>()
  const rootOf = (lineId: string) => lines.find(l => l.id === lineId)?.parentLineId ?? lineId
  const pair = (a: string, b: string) => `${a}|${b}`
  // 別の路線に置き換えられた(塗り替えられた)駅間。元の路線(分かれた残り側も含む)ごと
  const taken = new Map<string, Set<string>>()
  for (const e of sortEvents(events)) {
    if (e.type === 'line_open' || e.type === 'line_extend' || e.type === 'line_repaint') {
      const before = e.takeovers?.length ? computeMapState(stations, lines, events, e.date, e.orderIndex - 1) : null
      for (const t of e.takeovers ?? []) {
        const ids = before?.activeLines.find(al => al.line.id === t.lineId)?.stationIds
        const i = ids?.indexOf(t.fromStationId) ?? -1, j = ids?.indexOf(t.toStationId) ?? -1
        if (!ids || i === -1 || j === -1) continue
        const set = taken.get(rootOf(t.lineId)) ?? new Set<string>()
        for (let k = Math.min(i, j); k < Math.max(i, j); k++) set.add(pair(ids[k], ids[k + 1]))
        taken.set(rootOf(t.lineId), set)
      }
    }
    const key = `${e.date}\t${e.orderIndex}`
    if (seen.has(key)) continue
    seen.add(key)
    const state = computeMapState(stations, lines, events, e.date, e.orderIndex)
    for (const { line, stationIds } of state.activeLines) {
      const prev = longest.get(line.id)
      if (!prev || stationIds.length >= prev.length) longest.set(line.id, [...stationIds])
    }
  }
  // 置き換えられた駅間を除いた、最初のひと続きの区間(駅が2つ以上)
  const shown = (lineId: string): string[] | undefined => {
    const ids = longest.get(lineId)
    const cut = taken.get(rootOf(lineId))
    if (!ids || !cut) return ids
    let run = [ids[0]]
    for (let k = 1; k < ids.length; k++) {
      if (!cut.has(pair(ids[k - 1], ids[k]))) { run.push(ids[k]); continue }
      if (run.length >= 2) return run
      run = [ids[k]]
    }
    return run.length >= 2 ? run : undefined
  }
  const activeLines: ActiveLine[] = []
  const activeStationIds = new Set<string>()
  const shownPairs = new Map<string, Set<string>>()   // 元の路線ごとの、表示する駅間
  // 元の路線を先に、分かれた残り側(同じ名前・色の別路線)をあとに見る
  for (const line of [...lines.filter(l => !l.parentLineId), ...lines.filter(l => l.parentLineId)]) {
    const stationIds = shown(line.id)
    if (!stationIds) continue
    const pairs = stationIds.slice(0, -1).map((a, k) => pair(a, stationIds[k + 1]))
    const had = shownPairs.get(rootOf(line.id)) ?? new Set<string>()
    // 一部廃止で分かれた残り側は、元の路線に含まれている。
    // 元の路線と重ならないもの(間を別の路線に置き換えられた先の区間、離れた区間)だけを出す
    if (line.parentLineId && pairs.some(p => had.has(p))) continue
    for (const p of pairs) had.add(p)
    shownPairs.set(rootOf(line.id), had)
    activeLines.push({ line, stationIds })
    stationIds.forEach(id => activeStationIds.add(id))
  }
  return { activeLines, activeStationIds }
}
