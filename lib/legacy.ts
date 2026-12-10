// ────────────────────────────────────────────────────────────────────────────
// 旧形式のデータを、今の形式(DATA_VERSION)に直す。
//
// 旧形式を読み込む仕組みは、このファイルだけにまとめてある。
// 不要になったら、このファイルを削除し、lib/store.ts の normalizeData にある
// upgradeLegacyData の呼び出し(1行)と import を外せば取り外せる。
//
// 直す内容(古い順):
//  - 日付が年だけ("1950")のイベント → YYYY-MM-DD。同じ日の中の順番(orderIndex)が無ければ振る
//  - 背景画像が1枚だった頃の background → backgrounds
//  - 以前の既定データに入っていたサンプル路線 → 取り除く
//  - 駅名変更イベント(station_rename) → 駅の変更イベント(station_change)
//  - 路線ごとに持っていた形(geometries[].segments) → その駅間ができたイベントの segments
//  - 駅ごとに持っていた駅名の位置(stations[].labelOffset) → その駅ができたイベントの labelOffsets
//  - 複数の路線が同じ駅(同じ ID)を通る乗換駅 → 路線ごとに別の駅(座標が同じで、linkedTo で結んだ駅)
//    ※ 同じ路線が同じ駅を2回通る場合(環状線・ループ線の合流地点)は、同じ駅のまま
// ────────────────────────────────────────────────────────────────────────────
import { DATA_VERSION, type RailwayData, type RailwayEvent, type LineSegmentGeometry, type BackgroundImage, type Station } from './types'
import { computeMapState, newPairsBetween } from './engine'
import { eventLineIds, eventStationIds, replaceStationOnLine, targetsLine } from './cleanup'
import { stationOpenItems, isLineEvent } from './stationOps'

type LegacyInput = Partial<RailwayData> & { background?: Omit<BackgroundImage, 'id'> }

// 旧形式のデータなら今の形式に直して返す。今の形式のデータは、そのまま返す
export function upgradeLegacyData(input: LegacyInput): Partial<RailwayData> {
  if ((input.version ?? 1) >= DATA_VERSION) return input
  const data: RailwayData = {
    stations:   input.stations ?? [],
    lines:      input.lines ?? [],
    events:     migrateEvents((input.events ?? []) as RailwayEvent[]),
    geometries: input.geometries ?? [],
    backgrounds: input.backgrounds ?? (input.background ? [{ ...input.background, id: 'bg-legacy' }] : []),
    canvas:     input.canvas,
    styleScale: input.styleScale,
  }
  return { ...splitSharedStations(migrateLabels(migrateShapes(removeSampleLines(data)))), version: DATA_VERSION }
}

const byOrder = (a: RailwayEvent, b: RailwayEvent) => a.date.localeCompare(b.date) || a.orderIndex - b.orderIndex

// 年だけの日付("1950")を YYYY-MM-DD にし、orderIndex が無ければ同じ日の中での連番を振る
function migrateEvents(events: RailwayEvent[]): RailwayEvent[] {
  const normalized = events.map(e => ({ ...e, date: /^\d{4}$/.test(e.date) ? `${e.date}-01-01` : e.date }))
  normalized.sort((a, b) => a.date.localeCompare(b.date) || (a.orderIndex ?? 0) - (b.orderIndex ?? 0))
  const countByDate: Record<string, number> = {}
  return normalized.map(e => {
    if (e.orderIndex !== undefined) return e
    countByDate[e.date] = (countByDate[e.date] ?? 0)
    return { ...e, orderIndex: countByDate[e.date]++ }
  })
}

// 以前の既定データに含まれていたサンプル路線(東線・新東線・北線)と、そのイベントを取り除く
function removeSampleLines(data: RailwayData): RailwayData {
  const sample = new Set(['tousen', 'shin-tousen', 'hokusen'])
  if (!data.lines.some(l => sample.has(l.id))) return data
  return { ...data, events: data.events.filter(e => !targetsLine(e, sample)) }
}

// 駅名ラベルの位置を、その駅が最初に出てくるイベントへ移す
function migrateLabels(data: RailwayData): RailwayData {
  const moved = data.stations.filter(s => s.labelOffset)
  if (moved.length === 0) return data
  const sorted = [...data.events].sort(byOrder)
  const add = new Map<string, Record<string, { dx: number; dy: number }>>()   // イベントID → 駅名の位置
  for (const s of moved) {
    const owner = sorted.find(e => eventStationIds(e).includes(s.id))
    if (owner) add.set(owner.id, { ...add.get(owner.id), [s.id]: s.labelOffset! })
  }
  return {
    ...data,
    stations: data.stations.map(s => {
      if (!s.labelOffset) return s
      const rest = { ...s }
      delete rest.labelOffset
      return rest
    }),
    // すでにイベントが位置を持っている場合は、そちらを優先する
    events: data.events.map(e => (add.has(e.id) ? { ...e, labelOffsets: { ...add.get(e.id), ...e.labelOffsets } } : e)),
  }
}

// 駅名変更イベントを駅の変更イベントにし、路線ごとに持っていた形を、その駅間ができたイベントへ移す
function migrateShapes(data: RailwayData): RailwayData {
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

  const sorted = [...events].sort(byOrder)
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

// 複数の路線が同じ駅(同じ ID)を通っている乗換駅を、路線ごとに別の駅にする。
// 最初にその駅を使った路線が元の駅をそのまま持ち、ほかの路線は、座標が同じで linkedTo で元の駅に結んだ新しい駅を持つ。
// 一部廃止・区間改編で分かれた路線どうしは同じ路線として扱う(同じ駅のまま)
function splitSharedStations(data: RailwayData): RailwayData {
  // 同じ路線として扱う路線 ID のまとまり
  const parent = new Map<string, string>()
  const find = (x: string): string => { let c = x; while (parent.has(c)) c = parent.get(c)!; return c }
  const union = (a: string, b: string) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(rb, ra) }
  for (const l of data.lines) if (l.parentLineId) union(l.parentLineId, l.id)
  for (const e of data.events) {
    if (e.type === 'section_close' && e.tailLineId) union(e.lineId, e.tailLineId)
    if (e.type === 'section_replace') for (const n of e.newLines) union(e.oldLineId, n.lineId)
  }
  const lineIds = new Set<string>(data.lines.map(l => l.id))
  for (const e of data.events) for (const id of eventLineIds(e)) lineIds.add(id)

  // 駅 → その駅を使う路線(のまとまり)。使い始めた順
  const users = new Map<string, string[]>()
  const mark = (lineId: string, stationId: string) => {
    const f = find(lineId)
    const arr = users.get(stationId)
    if (!arr) users.set(stationId, [f])
    else if (!arr.includes(f)) arr.push(f)
  }
  for (const e of [...data.events].sort(byOrder)) {
    if (e.type === 'line_open' || e.type === 'line_extend') for (const sid of e.stationIds) mark(e.lineId, sid)
    else if (e.type === 'station_open') for (const it of stationOpenItems(e)) mark(it.lineId, it.stationId)
    else if (e.type === 'section_replace') for (const n of e.newLines) for (const sid of n.stationIds) mark(n.lineId, sid)
    if (isLineEvent(e)) for (const o of e.stationOps ?? []) if (o.op === 'open') mark(o.lineId ?? e.lineId, o.stationId)
  }

  let events = data.events
  const stations: Station[] = [...data.stations]
  const taken = new Set(stations.map(s => s.id))
  let changed = false
  for (const [sid, families] of users) {
    if (families.length < 2) continue
    const s = data.stations.find(x => x.id === sid)
    if (!s) continue
    families.slice(1).forEach((family, k) => {
      let id = `${sid}~${k + 2}`
      while (taken.has(id)) id += '_'
      taken.add(id)
      // 座標が同じだけの、別の駅。元の駅と「同じ駅」として結ぶ(乗換駅の印・駅名は1つにまとまる)
      stations.push({ id, name: s.name, reading: s.reading, x: s.x, y: s.y, linkedTo: sid })
      for (const lineId of lineIds) {
        if (find(lineId) === family) events = replaceStationOnLine(events, lineId, sid, id, '')
      }
      changed = true
    })
  }
  return changed ? { ...data, stations, events } : data
}
