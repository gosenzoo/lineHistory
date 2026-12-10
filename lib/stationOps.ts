// イベントが行う「駅の開業・廃止・変更」を、イベントの種類によらず同じ形で取り出す。
// - 駅開業・駅の変更イベントは、複数の駅を同時に扱える(1駅目はイベント本体、2駅目以降は more)
// - 路線のイベント(開業・延伸・廃止・区間廃止・路線タイプ変更)は、同時に行う駅の操作を stationOps に持てる
import type {
  RailwayEvent, LineEvent, StationOpenEvent, StationChangeEvent, StationOpenItem, StationChangeItem, StationOp,
} from './types'

// 駅開業イベントが開業する駅(1駅目 + more)
export function stationOpenItems(e: StationOpenEvent): StationOpenItem[] {
  return [
    { stationId: e.stationId, lineId: e.lineId, afterStationId: e.afterStationId, ...(e.suspended ? { suspended: true } : {}) },
    ...(e.more ?? []),
  ]
}

// 駅開業イベントの駅を入れ替える(items は1駅以上)
export function withOpenItems(e: StationOpenEvent, items: StationOpenItem[]): StationOpenEvent {
  const [first, ...rest] = items
  return {
    ...e, stationId: first.stationId, lineId: first.lineId, afterStationId: first.afterStationId,
    suspended: first.suspended || undefined, more: rest.length > 0 ? rest : undefined,
  }
}

// 駅の変更イベントが変更する駅(1駅目 + more)
export function stationChangeItems(e: StationChangeEvent): StationChangeItem[] {
  return [
    { stationId: e.stationId, newName: e.newName, newReading: e.newReading, newState: e.newState, newParts: e.newParts },
    ...(e.more ?? []),
  ]
}

// 駅の変更イベントの駅を入れ替える(items は1駅以上)
export function withChangeItems(e: StationChangeEvent, items: StationChangeItem[]): StationChangeEvent {
  const [first, ...rest] = items
  return {
    ...e, stationId: first.stationId, newName: first.newName, newReading: first.newReading, newState: first.newState, newParts: first.newParts,
    more: rest.length > 0 ? rest : undefined,
  }
}

// 駅の操作を付けられる、路線のイベントか
export function isLineEvent(e: RailwayEvent): e is LineEvent {
  return e.type === 'line_open' || e.type === 'line_extend' || e.type === 'line_close'
    || e.type === 'section_close' || e.type === 'line_style_change'
}

const opsOf = (e: RailwayEvent): StationOp[] => (isLineEvent(e) ? e.stationOps ?? [] : [])

// イベントが開業する駅すべて(駅開業イベントの各駅 + 路線のイベントに付けた駅の開業)
export function eventOpens(e: RailwayEvent): StationOpenItem[] {
  if (e.type === 'station_open') return stationOpenItems(e)
  if (!isLineEvent(e)) return []
  return opsOf(e).flatMap(o => (o.op === 'open'
    ? [{ stationId: o.stationId, lineId: o.lineId ?? e.lineId, afterStationId: o.afterStationId, ...(o.suspended ? { suspended: true } : {}) }]
    : []))
}

// イベントが廃止する駅すべて(廃駅イベント + 路線のイベントに付けた駅の廃止。後者はその路線からだけ外す)
export function eventCloses(e: RailwayEvent): { stationId: string; lineIds?: string[] }[] {
  if (e.type === 'station_close') return [{ stationId: e.stationId, lineIds: e.lineIds }]
  if (!isLineEvent(e)) return []
  return opsOf(e).flatMap(o => (o.op === 'close' ? [{ stationId: o.stationId, lineIds: [e.lineId] }] : []))
}

// イベントが変更する駅すべて(駅の変更イベントの各駅 + 路線のイベントに付けた駅の変更)
export function eventChanges(e: RailwayEvent): StationChangeItem[] {
  if (e.type === 'station_change') return stationChangeItems(e)
  return opsOf(e).flatMap(o => (o.op === 'change'
    ? [{ stationId: o.stationId, newName: o.newName, newReading: o.newReading, newState: o.newState, newParts: o.newParts }]
    : []))
}
