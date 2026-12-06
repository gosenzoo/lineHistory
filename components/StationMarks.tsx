import {
  type MapStyle, STATION_FILL, TRANSFER_STROKE, LABEL_COLOR, READING_COLOR, CASED_INNER, MAP_FONT,
} from '@/lib/mapStyle'
import type { LineRun } from '@/lib/geometry'

// 駅アイコン(通常駅: 線の内側に収まる白丸+路線色の縁 / 乗換駅: 黒縁の大きめの白丸)
export function StationDot({ x, y, transfer, color, style }: {
  x: number; y: number; transfer: boolean; color: string; style: MapStyle
}) {
  return transfer
    ? <circle cx={x} cy={y} r={style.transferR} fill={STATION_FILL} stroke={TRANSFER_STROKE} strokeWidth={style.transferStroke} />
    : <circle cx={x} cy={y} r={style.stationR} fill={STATION_FILL} stroke={color} strokeWidth={style.stationStroke} />
}

// 駅名ラベル(太字の駅名 + その下に小さな読み)。駅の上に置く
export function StationLabel({ x, y, name, reading, transfer, style, color = LABEL_COLOR, offset }: {
  x: number; y: number; name: string; reading?: string; transfer: boolean; style: MapStyle
  color?: string
  offset?: number   // 駅の中心からラベル下端までの距離(省略時は駅の種類に応じた既定値)
}) {
  const bottom = y - (offset ?? (transfer ? style.labelOffsetTransfer : style.labelOffsetSingle))
  const hasReading = !!reading?.trim()
  const nameY = hasReading ? bottom - style.readingSize * 1.15 : bottom
  // 白い縁取りで、線や背景の上でも読めるようにする
  const halo = { paintOrder: 'stroke', stroke: 'white', strokeLinejoin: 'round' } as const
  return (
    <g style={{ fontFamily: MAP_FONT, pointerEvents: 'none' }}>
      <text x={x} y={nameY} textAnchor="middle" fontSize={style.fontSize} fontWeight={700} fill={color}
        style={{ ...halo, strokeWidth: style.fontSize * 0.22 }}>
        {name}
      </text>
      {hasReading && (
        <text x={x} y={bottom} textAnchor="middle" fontSize={style.readingSize} fontWeight={500} fill={READING_COLOR}
          style={{ ...halo, strokeWidth: style.readingSize * 0.25 }}>
          {reading}
        </text>
      )}
    </g>
  )
}

// 路線1本ぶんの線(線種ごとの run を描き分ける)。アニメーションしない画面用
export function LineStroke({ runs, color, style, opacity = 1 }: {
  runs: LineRun[]; color: string; style: MapStyle; opacity?: number
}) {
  return (
    <g opacity={opacity}>
      {runs.map((run, i) => (
        <path key={`c${i}`} d={run.d} fill="none" stroke={color} strokeWidth={style.lineWidth}
          strokeLinecap="round" strokeLinejoin="round" />
      ))}
      {runs.map((run, i) => run.style === 'cased' && (
        <path key={`w${i}`} d={run.d} fill="none" stroke={CASED_INNER} strokeWidth={style.casedInnerWidth}
          strokeLinecap="butt" strokeLinejoin="round" />
      ))}
    </g>
  )
}
