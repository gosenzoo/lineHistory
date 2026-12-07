// 路線図の見た目(描画画面・編集画面で共通)
import type { LineRun } from './geometry'

export const LINE_WIDTH_BASE = 7.5   // 路線スケール 1 のときの路線の太さ

export interface MapStyle {
  scale: number            // 路線全体のスケール(操作用の印や丸みの基準にも掛ける)
  lineWidth: number        // 路線の太さ
  casedInnerWidth: number  // 枠線(cased)の白抜き部分の太さ
  stationR: number         // 通常駅の半径(白枠を含む)。直径が路線の太さ
  stationStroke: number    // 通常駅の白枠の太さ(半径の内側に付く)
  transferR: number        // 乗換駅の半径
  transferStroke: number   // 乗換駅の縁取りの幅
  fontSize: number         // 駅名の文字サイズ
  readingSize: number      // 駅名の下の読みの文字サイズ
  labelOffsetSingle: number    // 駅の中心から駅名ラベルの下端までの距離(通常駅)
  labelOffsetTransfer: number  // 同(乗換駅)
}

export const STATION_FILL    = 'white'
export const TRANSFER_STROKE = '#111827'
export const LABEL_COLOR     = '#111827'
export const READING_COLOR   = '#374151'
export const CASED_INNER     = 'white'
export const SUSPENDED_COLOR = '#9ca3af'   // 休止駅の灰色
export const SUSPENDED_LINE_COLOR = '#d5d9df'   // 休止線・部分開業線の灰色(駅より薄い)
// 駅名などの書体: 英数字は DIN 系、日本語は太めのゴシック (app/layout.tsx で読み込み)
export const MAP_FONT = 'var(--font-barlow), var(--font-noto-jp), "Hiragino Kaku Gothic ProN", "Yu Gothic", sans-serif'

// scale: 路線全体のスケール(RailwayData.styleScale)。線・駅・文字をまとめて拡大縮小する
export function getMapStyle(scale?: number): MapStyle {
  const s = scale && scale > 0 ? scale : 1
  const lineWidth = LINE_WIDTH_BASE * s
  return {
    scale: s,
    lineWidth,
    casedInnerWidth: lineWidth * 0.5,
    stationR: lineWidth * 0.5,
    stationStroke: lineWidth * 0.18,
    transferR: lineWidth * 0.72,
    transferStroke: lineWidth * 0.3,
    fontSize: 13 * s,
    readingSize: 7.5 * s,
    labelOffsetSingle: 8 * s,
    labelOffsetTransfer: 10.5 * s,
  }
}

// 線1本ぶんの描画(重ねる順)。路線タイプごとの見た目はここで決める
export interface StrokeLayer {
  d: string
  stroke: string
  width: number
  cap: 'round' | 'butt'
  clip?: string   // この多角形の中だけを描く(部分開業線の路線色)
}

export function runLayers(run: LineRun, color: string, st: MapStyle): StrokeLayer[] {
  const w = st.lineWidth
  switch (run.style) {
    case 'cased':
      return [
        { d: run.d, stroke: color, width: w, cap: 'round' },
        { d: run.d, stroke: CASED_INNER, width: st.casedInnerWidth, cap: 'butt' },
      ]
    case 'thin':
      return [{ d: run.d, stroke: color, width: w / 2, cap: 'round' }]
    case 'suspended':
      return [{ d: run.d, stroke: SUSPENDED_LINE_COLOR, width: w, cap: 'round' }]
    case 'partial':
      // 中心軸を境に、片側が休止線の灰色・もう片側が路線色。
      // 同じ形の線を灰色と路線色で1本ずつ描き、それぞれ中心軸の片側だけを切り抜いて見せる
      // (同じ線なので、伸びるアニメーションも線端の丸みもそろう。路線色の下に灰色は敷かない)
      return [
        { d: run.d, stroke: SUSPENDED_LINE_COLOR, width: w, cap: 'round', clip: run.rest },
        { d: run.d, stroke: color, width: w, cap: 'round', clip: run.side },
      ]
    default:
      return [{ d: run.d, stroke: color, width: w, cap: 'round' }]
  }
}

// 乗換駅 = 2路線以上が通る駅
export function stationRoles(activeLines: { line: { color: string }; stationIds: string[] }[]) {
  const colors = new Map<string, string[]>()   // stationId → 通る路線の色
  for (const { line, stationIds } of activeLines) {
    for (const sid of new Set(stationIds)) {
      const arr = colors.get(sid)
      if (arr) arr.push(line.color); else colors.set(sid, [line.color])
    }
  }
  return {
    isTransfer: (sid: string) => (colors.get(sid)?.length ?? 0) >= 2,
    color: (sid: string): string | undefined => colors.get(sid)?.[0],
    // 駅を通る路線の色(乗換駅の中の塗り分けに使う)
    colors: (sid: string): string[] => colors.get(sid) ?? [],
  }
}

// 路線記号(凡例・タイトル用)。未設定なら路線名の先頭1文字
export function lineBadge(line: { name: string; badge?: string }): string {
  return line.badge?.trim() || [...line.name][0] || '?'
}
