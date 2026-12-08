// データ(駅・路線・イベントなど)と、再生の調整値(設定)を、1つの JSON ファイルとしてダウンロードする。
// ダウンロードしたファイルを読み込んで、元の状態に復元する
import type { RailwayData } from './types'
import { normalizeParams, type AnimParams } from './params'
import { normalizeData } from './store'

export const EXPORT_FORMAT = 'line-history'
// 2: 乗換駅を路線ごとの別の駅にした形式(data.version = 2)。1 のファイルも読み込める(lib/legacy.ts が直す)
export const EXPORT_VERSION = 2

export interface ExportFile {
  format: typeof EXPORT_FORMAT
  version: number
  exportedAt: string      // 書き出した日時(ISO 8601)
  data: RailwayData       // 駅・路線・イベント・路線ごとの設定・キャンバス・路線スケール・背景画像
  params: AnimParams      // 再生の調整値(「設定」の内容)
}

export function buildExportFile(data: RailwayData, params: AnimParams, now = new Date()): ExportFile {
  return { format: EXPORT_FORMAT, version: EXPORT_VERSION, exportedAt: now.toISOString(), data, params }
}

// 例: line-history-20261208-1530.json
export function exportFileName(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `line-history-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}.json`
}

export function downloadExport(data: RailwayData, params: AnimParams): void {
  const now = new Date()
  const blob = new Blob([JSON.stringify(buildExportFile(data, params, now), null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = exportFileName(now)
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

// ダウンロードしたファイルの中身を読み取る。読めないファイルは、理由を添えて返す。
// params が無いファイル(データだけのもの)は、params を undefined にする(今の設定を変えない)
export function parseExportFile(text: string): { data: RailwayData; params?: AnimParams } | { error: string } {
  let json: unknown
  try { json = JSON.parse(text) } catch { return { error: 'JSON として読めないファイルです' } }
  if (!json || typeof json !== 'object') return { error: 'このアプリのデータファイルではありません' }
  const file = json as Partial<ExportFile>
  if (file.format !== EXPORT_FORMAT) return { error: 'このアプリのデータファイルではありません' }
  if (typeof file.version === 'number' && file.version > EXPORT_VERSION) {
    return { error: '新しい版のアプリで作られたファイルのため、読み込めません' }
  }
  const d = file.data as Partial<RailwayData> | undefined
  if (!d || typeof d !== 'object' || !Array.isArray(d.stations) || !Array.isArray(d.lines) || !Array.isArray(d.events)) {
    return { error: 'データ(駅・路線・イベント)が入っていないファイルです' }
  }
  try {
    return { data: normalizeData(d), params: file.params ? normalizeParams(file.params) : undefined }
  } catch {
    return { error: 'データの内容が壊れているため、読み込めません' }
  }
}
