import { useId, type ReactNode } from 'react'
import {
  type MapStyle, type StrokeLayer, STATION_FILL, TRANSFER_STROKE, LABEL_COLOR, READING_COLOR, SUSPENDED_COLOR, MAP_FONT, runLayers,
} from '@/lib/mapStyle'
import type { LineRun } from '@/lib/geometry'
import { type StationUnit, transferShape, roundedRectPath } from '@/lib/stationGroups'
import { badgeWidth } from '@/lib/badges'

// 色の切り替え(営業 ⇄ 休止)をなめらかにする
const COLOR_FADE = { transition: 'fill 0.4s' } as const

// 通常駅のアイコン: 路線色の丸に白枠(白枠を含めた直径 = 路線の太さ)。休止駅は灰色
export function StationDot({ x, y, color, style, suspended = false }: {
  x: number; y: number; color: string; style: MapStyle; suspended?: boolean
}) {
  // 枠線は円周の内外に半分ずつ付くので、外側のふちが stationR になるよう半径を枠の半分だけ縮める
  return <circle cx={x} cy={y} r={style.stationR - style.stationStroke / 2}
    fill={suspended ? SUSPENDED_COLOR : color} stroke={STATION_FILL} strokeWidth={style.stationStroke} style={COLOR_FADE} />
}

// 乗換駅のアイコン。乗換駅の中のまとまり(サブグループ)ごとに印を1つ描き、まとまりどうしを黒い線でつなぐ。
//   2路線以上のまとまり: 黒い外枠の角丸四角形。中は通る路線の色を等間隔に置き、その間をなめらかなグラデーションでつなぐ。
//     路線ごとに座標が違う場合は、それらの座標をつないだ細長い形になる
//   1路線だけのまとまり: 黒く縁取った丸
// (data-transfer / data-transfer-fill / data-transfer-ring は、再生画面が出現アニメーションで動かすための目印。
//  中の色と黒線がフェードインし、黒い縁取りが順に描かれる)
export function TransferMark({ unit, stationMap, style, suspended = false }: {
  unit: StationUnit
  stationMap: Map<string, { id: string; x: number; y: number }>
  style: MapStyle
  suspended?: boolean   // 休止駅: 中を灰色で塗る
}) {
  const gradId = `tg${useId().replace(/[^a-zA-Z0-9]/g, '')}`
  const csw = style.transferStroke * 0.8         // 丸の黒い縁取りの太さ
  const cr = style.transferR - csw / 2           // 丸の縁取りの中心線の半径
  const fills: ReactNode[] = []
  const rings: ReactNode[] = []
  unit.parts.forEach((part, k) => {
    if (part.merged) {
      const shape = transferShape(part.memberIds, stationMap, style.transferR)
      if (!shape) return
      const d = roundedRectPath(shape, style.transferR * 0.5)
      const cs = suspended ? [SUSPENDED_COLOR] : part.colors
      const n = cs.length
      const a = shape.angle * Math.PI / 180, ux = Math.cos(a) * shape.halfLen, uy = Math.sin(a) * shape.halfLen
      fills.push(
        <g key={`f${k}`}>
          {n > 1 && (
            <defs>
              <linearGradient id={`${gradId}-${k}`} gradientUnits="userSpaceOnUse"
                x1={shape.cx - ux} y1={shape.cy - uy} x2={shape.cx + ux} y2={shape.cy + uy}>
                {cs.map((c, i) => <stop key={i} offset={i / (n - 1)} stopColor={c} />)}
              </linearGradient>
            </defs>
          )}
          <path d={d} fill={n > 1 ? `url(#${gradId}-${k})` : cs[0] ?? STATION_FILL} />
        </g>)
      // 外枠。上辺の中央から時計回りに描けるよう、pathLength=1 で一周を 1 として扱う
      rings.push(<path key={`r${k}`} data-transfer-ring d={d} fill="none" stroke={TRANSFER_STROKE}
        strokeWidth={style.transferStroke} strokeLinejoin="round" pathLength={1} />)
      return
    }
    const pts = part.memberIds.map((id, i) => ({ p: stationMap.get(id), color: part.memberColors[i] }))
      .filter((m): m is { p: { id: string; x: number; y: number }; color: string } => !!m.p)
    if (pts.length === 0) return
    for (const { p, color } of pts) {
      fills.push(<circle key={`f${k}-${p.id}`} cx={p.x} cy={p.y} r={cr} fill={suspended ? SUSPENDED_COLOR : color} />)
    }
    const ring = pts.map(({ p }) =>
      `M ${p.x} ${p.y - cr} A ${cr} ${cr} 0 1 1 ${p.x} ${p.y + cr} A ${cr} ${cr} 0 1 1 ${p.x} ${p.y - cr} Z`).join(' ')
    rings.push(<path key={`r${k}`} data-transfer-ring d={ring} fill="none" stroke={TRANSFER_STROKE} strokeWidth={csw} pathLength={1} />)
  })
  return (
    <g data-transfer data-members={unit.memberIds.join(' ')}>
      <g data-transfer-fill>
        {unit.links.map(([a, b]) => {
          const pa = stationMap.get(a), pb = stationMap.get(b)
          return pa && pb && (pa.x !== pb.x || pa.y !== pb.y)
            ? <line key={`${a}-${b}`} x1={pa.x} y1={pa.y} x2={pb.x} y2={pb.y}
                stroke={TRANSFER_STROKE} strokeWidth={style.transferStroke * 1.3} strokeLinecap="round" />
            : null
        })}
        {fills}
      </g>
      {rings}
    </g>
  )
}

// 乗換駅のアイコンをまとめて描く
export function TransferMarks({ units, stationMap, style, isSuspended }: {
  units: StationUnit[]
  stationMap: Map<string, { id: string; x: number; y: number; suspended?: boolean }>
  style: MapStyle
  isSuspended?: (unit: StationUnit) => boolean   // 省略時は、駅名を出す駅の状態で決める
}) {
  const suspendedOf = isSuspended ?? ((u: StationUnit) => !!stationMap.get(u.labelStationId)?.suspended)
  return (
    <g style={{ pointerEvents: 'none' }}>
      {units.filter(u => u.isTransfer).map(u =>
        <TransferMark key={u.key} unit={u} stationMap={stationMap} style={style} suspended={suspendedOf(u)} />)}
    </g>
  )
}

// 駅名ラベル(太字の駅名 + その下に小さな読み)。駅の上に置く。
// 駅名は1文字ずつ <tspan data-ch> に分けてあり、再生画面が1文字目から順にフェードインさせる
export function StationLabel({ x, y, name, reading, transfer, style, color, offset, shift, suspended = false }: {
  x: number; y: number; name: string; reading?: string; transfer: boolean; style: MapStyle
  color?: string
  suspended?: boolean   // 休止駅: 駅名を灰色にする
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
      <text x={cx} y={nameY} textAnchor="middle" fontSize={style.fontSize} fontWeight={700}
        fill={color ?? (suspended ? SUSPENDED_COLOR : LABEL_COLOR)}
        style={{ ...halo, ...COLOR_FADE, strokeWidth: style.fontSize * 0.22 }}>
        {[...name].map((ch, i) => <tspan key={i} data-ch>{ch}</tspan>)}
      </text>
      {hasReading && (
        <text data-reading x={cx} y={bottom} textAnchor="middle" fontSize={style.readingSize} fontWeight={500}
          fill={suspended ? SUSPENDED_COLOR : READING_COLOR}
          style={{ ...halo, ...COLOR_FADE, strokeWidth: style.readingSize * 0.25 }}>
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

// 線1本(重ねる線の1枚)。切り抜きの指定があれば、その範囲の中だけを描く
export function LayerPath({ layer: l, pathRef }: { layer: StrokeLayer; pathRef?: (el: SVGPathElement | null) => void }) {
  const clipId = 'clip' + useId().replace(/[^a-zA-Z0-9]/g, '')
  return (
    <>
      {l.clip && <clipPath id={clipId}><path d={l.clip} /></clipPath>}
      <path ref={pathRef} d={l.d} fill="none" stroke={l.stroke} strokeWidth={l.width}
        strokeLinecap={l.cap} strokeLinejoin="round" clipPath={l.clip ? `url(#${clipId})` : undefined} />
    </>
  )
}

// 路線1本ぶんの線(線種ごとの run を描き分ける)。アニメーションしない画面用
export function LineStroke({ runs, color, style, opacity = 1 }: {
  runs: LineRun[]; color: string; style: MapStyle; opacity?: number
}) {
  return (
    <g opacity={opacity}>
      {runs.flatMap(run => runLayers(run, color, style)).map((l, i) => (
        <LayerPath key={i} layer={l} />
      ))}
    </g>
  )
}

// 路線図の上に出す路線記号(角丸の四角に路線色、白い文字。縁取りは無し)
export function MapLineBadge({ x, y, text, color, size }: { x: number; y: number; text: string; color: string; size: number }) {
  const w = badgeWidth(text, size)
  const n = [...text].length
  return (
    <g>
      <rect x={x - w / 2} y={y - size / 2} width={w} height={size} rx={size * 0.22}
        fill={color} />
      <text x={x} y={y} textAnchor="middle" dominantBaseline="central"
        fontSize={size * (n >= 3 ? 0.56 : 0.7)} fontWeight={700} fill="#ffffff" style={{ userSelect: 'none' }}>
        {text}
      </text>
    </g>
  )
}
