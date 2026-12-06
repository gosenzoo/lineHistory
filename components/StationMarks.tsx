import { useId } from 'react'
import {
  type MapStyle, STATION_FILL, TRANSFER_STROKE, LABEL_COLOR, READING_COLOR, CASED_INNER, MAP_FONT,
} from '@/lib/mapStyle'
import type { LineRun } from '@/lib/geometry'

// 駅アイコン。
// - 通常駅: 線の内側に収まる白丸 + 路線色の縁
// - 乗換駅: 黒い外枠の丸。中は通る路線の色が横に並び、境目はグラデーションでなじませる
//   (data-transfer-fill / data-transfer-ring は、再生画面が出現アニメーションで個別に動かすための目印)
export function StationDot({ x, y, transfer, color, colors, style }: {
  x: number; y: number; transfer: boolean; color: string; style: MapStyle
  colors?: string[]   // 乗換駅: 通る路線の色(並び順)
}) {
  const gradId = `tg${useId().replace(/[^a-zA-Z0-9]/g, '')}`
  if (!transfer) {
    return <circle cx={x} cy={y} r={style.stationR} fill={STATION_FILL} stroke={color} strokeWidth={style.stationStroke} />
  }
  const cs = colors && colors.length > 0 ? colors : [color]
  const n = cs.length
  const blend = Math.min(0.1, 0.25 / n)   // 境目でなじませる幅(半分)
  return (
    <g>
      {n > 1 && (
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="1" y2="0">
            {cs.flatMap((c, i) => [
              <stop key={`a${i}`} offset={Math.max(0, i / n + (i > 0 ? blend : 0))} stopColor={c} />,
              <stop key={`b${i}`} offset={Math.min(1, (i + 1) / n - (i < n - 1 ? blend : 0))} stopColor={c} />,
            ])}
          </linearGradient>
        </defs>
      )}
      <circle data-transfer-fill cx={x} cy={y} r={style.transferR} fill={n > 1 ? `url(#${gradId})` : cs[0]} />
      {/* 外枠。真上から時計回りに描けるよう -90°回し、pathLength=1 で一周を 1 として扱う */}
      <circle data-transfer-ring cx={x} cy={y} r={style.transferR} fill="none"
        stroke={TRANSFER_STROKE} strokeWidth={style.transferStroke}
        pathLength={1} transform={`rotate(-90 ${x} ${y})`} />
    </g>
  )
}

// 駅名ラベル(太字の駅名 + その下に小さな読み)。駅の上に置く。
// 駅名は1文字ずつ <tspan data-ch> に分けてあり、再生画面が1文字目から順にフェードインさせる
export function StationLabel({ x, y, name, reading, transfer, style, color = LABEL_COLOR, offset, shift }: {
  x: number; y: number; name: string; reading?: string; transfer: boolean; style: MapStyle
  color?: string
  offset?: number   // 駅の中心からラベル下端までの距離(省略時は駅の種類に応じた既定値)
  shift?: { dx: number; dy: number }   // 既定の位置からのずらし量(路線スケール 1 のときの値)
}) {
  const cx = x + (shift?.dx ?? 0) * style.scale
  const bottom = y - (offset ?? (transfer ? style.labelOffsetTransfer : style.labelOffsetSingle)) + (shift?.dy ?? 0) * style.scale
  const hasReading = !!reading?.trim()
  const nameY = hasReading ? bottom - style.readingSize * 1.15 : bottom
  // 白い縁取りで、線や背景の上でも読めるようにする
  const halo = { paintOrder: 'stroke', stroke: 'white', strokeLinejoin: 'round' } as const
  return (
    <g style={{ fontFamily: MAP_FONT, pointerEvents: 'none' }}>
      <text x={cx} y={nameY} textAnchor="middle" fontSize={style.fontSize} fontWeight={700} fill={color}
        style={{ ...halo, strokeWidth: style.fontSize * 0.22 }}>
        {[...name].map((ch, i) => <tspan key={i} data-ch>{ch}</tspan>)}
      </text>
      {hasReading && (
        <text data-reading x={cx} y={bottom} textAnchor="middle" fontSize={style.readingSize} fontWeight={500} fill={READING_COLOR}
          style={{ ...halo, strokeWidth: style.readingSize * 0.25 }}>
          {reading}
        </text>
      )}
    </g>
  )
}

// 駅名ラベルのおおよその範囲(当たり判定・選択枠用)
export function labelBox({ x, y, name, reading, transfer, style, shift }: {
  x: number; y: number; name: string; reading?: string; transfer: boolean; style: MapStyle
  shift?: { dx: number; dy: number }
}) {
  const cx = x + (shift?.dx ?? 0) * style.scale
  const bottom = y - (transfer ? style.labelOffsetTransfer : style.labelOffsetSingle) + (shift?.dy ?? 0) * style.scale
  const hasReading = !!reading?.trim()
  const w = Math.max([...name].length * style.fontSize, hasReading ? (reading ?? '').length * style.readingSize * 0.6 : 0) + style.fontSize * 0.6
  const h = style.fontSize * 1.15 + (hasReading ? style.readingSize * 1.15 : 0)
  return { x: cx - w / 2, y: bottom - h + style.fontSize * 0.2, w, h }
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
