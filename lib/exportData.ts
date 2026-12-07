// データ(駅・路線・イベントなど)と、再生の調整値(設定)を、1つの JSON ファイルとしてダウンロードする
import type { RailwayData } from './types'
import type { AnimParams } from './params'

export const EXPORT_FORMAT = 'line-history'
export const EXPORT_VERSION = 1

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
