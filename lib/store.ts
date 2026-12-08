import { DATA_VERSION, type RailwayData } from './types'
import { stations as defaultStations, lines as defaultLines, events as defaultEvents } from './data'
import { cleanupLoadedData } from './cleanup'
import { upgradeLegacyData } from './legacy'

const STORAGE_KEY = 'railway-data-v1'

function defaultData(): RailwayData {
  return {
    version: DATA_VERSION,
    stations: [...defaultStations],
    lines: [...defaultLines],
    events: [...defaultEvents],
    geometries: [],
  }
}

// 保存されていたデータ(ブラウザの保存内容、ダウンロードしたファイル)を読み込める形に整える
export function normalizeData(input: Partial<RailwayData>): RailwayData {
  // 旧形式のデータは、今の形式に直す。
  // (この変換が不要になったら、次の1行を `const parsed = input` にし、import と lib/legacy.ts を削除する)
  const parsed = upgradeLegacyData(input)
  return cleanupLoadedData({
    version:    DATA_VERSION,
    stations:   parsed.stations   ?? defaultData().stations,
    lines:      parsed.lines      ?? defaultData().lines,
    events:     parsed.events     ?? defaultData().events,
    geometries: parsed.geometries ?? [],
    backgrounds: parsed.backgrounds ?? [],
    canvas:     parsed.canvas,
    styleScale: parsed.styleScale,
  })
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
