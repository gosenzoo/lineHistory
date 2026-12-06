// 路線図の見た目(描画画面・編集画面で共通)

export interface MapStyle {
  scale: number            // 路線全体のスケール(操作用の印や丸みの基準にも掛ける)
  lineWidth: number        // 路線の太さ
  singleR: number          // 単独駅の半径(直径 = 路線の太さ)
  singleGap: number        // 単独駅の透明な縁取りの幅
  transferR: number        // 乗換駅の半径
  transferStroke: number   // 乗換駅の縁取りの幅
  fontSize: number         // 駅名の文字サイズ
  labelOffsetSingle: number    // 駅の中心から駅名までの距離(単独駅)
  labelOffsetTransfer: number  // 同(乗換駅)
}

export const TRANSFER_FILL   = 'white'
export const TRANSFER_STROKE = '#334155'
export const LABEL_COLOR     = '#0f172a'

// scale: 路線全体のスケール(RailwayData.styleScale)。線・駅・文字をまとめて拡大縮小する
export function getMapStyle(scale?: number): MapStyle {
  const s = scale && scale > 0 ? scale : 1
  const lineWidth = 7.5 * s
  return {
    scale: s,
    lineWidth,
    singleR: lineWidth / 2,
    singleGap: 3 * s,
    transferR: 12 * s,
    transferStroke: 3 * s,
    fontSize: 13 * s,
    labelOffsetSingle: 12 * s,
    labelOffsetTransfer: 19 * s,
  }
}

// 乗換駅 = 2路線以上が通る駅。それ以外は単独駅として路線色の小さな丸で描く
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
  }
}
