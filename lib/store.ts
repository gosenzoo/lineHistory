import type { RailwayData, RailwayEvent, BackgroundImage } from './types'
import { stations as defaultStations, lines as defaultLines, events as defaultEvents } from './data'
import { cleanupLoadedData } from './cleanup'
import { migrateData } from './migrate'

const STORAGE_KEY = 'railway-data-v1'

function defaultData(): RailwayData {
  return {
    stations: [...defaultStations],
    lines: [...defaultLines],
    events: [...defaultEvents],
    geometries: [],
  }
}

// 旧フォーマット (年のみ "1950") を YYYY-MM-DD に変換し、orderIndex を付番
function migrateEvents(events: RailwayEvent[]): RailwayEvent[] {
  // 既存の順序を保ったまま date を正規化
  const normalized = events.map(e => ({
    ...e,
    date: /^\d{4}$/.test(e.date) ? `${e.date}-01-01` : e.date,
  }))
  // date → orderIndex でソート
  normalized.sort((a, b) => {
    const d = a.date.localeCompare(b.date)
    return d !== 0 ? d : (a.orderIndex ?? 0) - (b.orderIndex ?? 0)
  })
  // orderIndex が欠けている場合は同日内での連番を振り直す
  const countByDate: Record<string, number> = {}
  return normalized.map(e => {
    if (e.orderIndex !== undefined) return e
    countByDate[e.date] = (countByDate[e.date] ?? 0)
    const idx = countByDate[e.date]++
    return { ...e, orderIndex: idx }
  })
}

// 保存されていたデータ(ブラウザの保存内容、ダウンロードしたファイル)を、今の形式に直して整える
// background: 画像が1枚だった頃の旧形式
export function normalizeData(parsed: Partial<RailwayData> & { background?: Omit<BackgroundImage, 'id'> }): RailwayData {
  return cleanupLoadedData(migrateData({
    stations:   parsed.stations   ?? defaultData().stations,
    lines:      parsed.lines      ?? defaultData().lines,
    events:     parsed.events     ? migrateEvents(parsed.events as RailwayEvent[]) : defaultData().events,
    geometries: parsed.geometries ?? [],
    backgrounds: parsed.backgrounds
      ?? (parsed.background ? [{ ...parsed.background, id: 'bg-legacy' }] : []),
    canvas:     parsed.canvas,
    styleScale: parsed.styleScale,
  }))
}

export function loadData(): RailwayData {
  if (typeof window === 'undefined') return defaultData()
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) return normalizeData(JSON.parse(raw))
  } catch {}
  return defaultData()
}

// 保存できたら true。容量超過(画像が大きすぎる等)で保存できなかったら false
export function saveData(data: RailwayData): boolean {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data))
    return true
  } catch {
    return false
  }
}

export function resetData(): void {
  localStorage.removeItem(STORAGE_KEY)
}
