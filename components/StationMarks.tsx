import { type MapStyle, TRANSFER_FILL, TRANSFER_STROKE } from '@/lib/mapStyle'

interface Pos { id: string; x: number; y: number }

// 単独駅の透明な縁取り: 駅のまわりで路線をくり抜くマスク。
// 路線を描く <g mask={`url(#${id})`}> と組で使う
export function StationGapMask({ id, stations, style }: { id: string; stations: Pos[]; style: MapStyle }) {
  return (
    <mask id={id} maskUnits="userSpaceOnUse" x={-100000} y={-100000} width={200000} height={200000}>
      <rect x={-100000} y={-100000} width={200000} height={200000} fill="white" />
      {stations.map(s => (
        <circle key={s.id} cx={s.x} cy={s.y} r={style.singleR + style.singleGap} fill="black" />
      ))}
    </mask>
  )
}

// 駅アイコン(乗換駅: 白丸+縁取り / 単独駅: 路線色の丸)
export function StationDot({ x, y, transfer, color, style }: {
  x: number; y: number; transfer: boolean; color: string; style: MapStyle
}) {
  return transfer
    ? <circle cx={x} cy={y} r={style.transferR} fill={TRANSFER_FILL} stroke={TRANSFER_STROKE} strokeWidth={style.transferStroke} />
    : <circle cx={x} cy={y} r={style.singleR} fill={color} />
}
