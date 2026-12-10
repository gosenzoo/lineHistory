'use client'

import { useRef, useState } from 'react'
import type { Station, MapState, LineGeometry, CanvasExpansion, BackgroundImage } from '@/lib/types'
import { buildLinePoints, lineRuns } from '@/lib/geometry'
import { usePanZoom } from '@/lib/usePanZoom'
import { NO_SELECT, capturePointer, leftElement } from '@/lib/pointer'
import { getMapStyle } from '@/lib/mapStyle'
import { stationUnits } from '@/lib/stationGroups'
import { StationDot, StationLabel, LineStroke, TransferMarks, labelBox, MapLineBadge } from '@/components/StationMarks'
import { mapBadges, badgeWidth } from '@/lib/badges'
import BackgroundImages from '@/components/BackgroundImages'

const VB_W = 800
const VB_H = 550

const CANVAS_BG     = '#ffffff'
const OUTSIDE_BG    = '#0f172a'   // キャンバス描画範囲の外側
const SELECT_COLOR  = '#3B82F6'
const DRAG_START_PX = 5           // これ以上動いたらドラッグとみなす(画面px)

interface Drag {
  id: string
  startP: { x: number; y: number }
  startOffset: { dx: number; dy: number }
}

interface Props {
  stations: Station[]          // 駅名・駅名の位置(labelOffset)を反映した駅
  mapState: MapState
  geometries: LineGeometry[]
  canvas?: CanvasExpansion
  styleScale?: number
  backgrounds?: BackgroundImage[]
  selectedId: string | null
  onSelect: (id: string | null) => void
  // 駅名を動かした(offset = 既定の位置からのずらし量)。undefined = 「元に戻す」
  onMove: (id: string, offset: { dx: number; dy: number } | undefined) => void
  // 「元に戻す」を出すか(省略時は、位置を動かしてある駅で出す)
  canReset?: (id: string) => boolean
  resetLabel?: string
  // 路線記号の位置(「路線ID|start」「路線ID|end」→ ずらし量)。渡すと、路線記号も地図に出して動かせる
  badgeOffsets?: Record<string, { dx: number; dy: number }>
  // 路線記号を動かした(undefined = 「元に戻す」)
  onBadgeMove?: (key: string, offset: { dx: number; dy: number } | undefined) => void
  canResetBadge?: (key: string) => boolean
  // 路線記号を表示する端(「路線ID|start」「路線ID|end」→ true)。非表示の端は薄く出す
  badgeShown?: Record<string, boolean>
  // 路線記号の表示・非表示を切り替えた
  onBadgeShow?: (key: string, shown: boolean) => void
}

// 選択中のものが路線記号のとき、selectedId は「badge:」+ 路線記号のキー
const BADGE_PREFIX = 'badge:'

// 駅名をクリック・タップで選び、ドラッグして位置を動かす地図(駅タブ・イベント編集で使う)
export default function StationLabelEditor({
  stations, mapState, geometries, canvas, styleScale, backgrounds, selectedId, onSelect, onMove, canReset, resetLabel,
  badgeOffsets, onBadgeMove, canResetBadge, badgeShown, onBadgeShow,
}: Props) {
  const data = { canvas, backgrounds }
  const svgRef = useRef<SVGSVGElement>(null)
  const [drag, setDrag] = useState<Drag | null>(null)
  const dragStartRef = useRef({ x: 0, y: 0 })   // ドラッグ開始時のポインタ位置(画面px)
  const dragMovedRef = useRef(false)
  const dragEndAtRef = useRef(-1000)            // 最後にドラッグを終えた時刻(event.timeStamp)

  const stationMap = new Map(stations.map(s => [s.id, s]))
  const st = getMapStyle(styleScale)
  const su = stationUnits(stations, mapState.activeLines)   // 乗換駅のまとまり
  const activeStations = stations.filter(s => mapState.activeStationIds.has(s.id))
  const badges = badgeOffsets ? mapBadges(mapState.activeLines, stationMap, geometries, badgeOffsets, st.scale, badgeShown ?? {}, true) : []

  const vbX = -(data.canvas?.left ?? 0)
  const vbY = -(data.canvas?.top ?? 0)
  const vbW = VB_W + (data.canvas?.left ?? 0) + (data.canvas?.right ?? 0)
  const vbH = VB_H + (data.canvas?.top ?? 0) + (data.canvas?.bottom ?? 0)

  const panZoom = usePanZoom(svgRef, { x: vbX, y: vbY, w: vbW, h: vbH }, {
    wheelPan: 'always',
    storeKey: 'admin',
    onGestureStart: () => setDrag(null),
  })
  const px = 1 / panZoom.pxPerUnit   // 画面 1px ぶんの SVG 単位

  function toSVGCoords(e: { clientX: number; clientY: number }) {
    const svg = svgRef.current
    if (!svg) return { x: 0, y: 0 }
    const pt = svg.createSVGPoint()
    pt.x = e.clientX
    pt.y = e.clientY
    const p = pt.matrixTransform(svg.getScreenCTM()!.inverse())
    return { x: p.x, y: p.y }
  }

  // 駅名・路線記号のどちらも、同じドラッグで動かす
  const setOffset = (id: string, offset: { dx: number; dy: number } | undefined) =>
    (id.startsWith(BADGE_PREFIX) ? onBadgeMove?.(id.slice(BADGE_PREFIX.length), offset) : onMove(id, offset))

  function handleBadgePointerDown(e: React.PointerEvent, key: string) {
    e.preventDefault()
    e.stopPropagation()
    if (panZoom.wasGesturing()) return
    onSelect(BADGE_PREFIX + key)
    dragMovedRef.current = false
    dragStartRef.current = { x: e.clientX, y: e.clientY }
    setDrag({ id: BADGE_PREFIX + key, startP: toSVGCoords(e), startOffset: badgeOffsets?.[key] ?? { dx: 0, dy: 0 } })
  }

  function handleLabelPointerDown(e: React.PointerEvent, id: string) {
    e.preventDefault()
    e.stopPropagation()
    if (panZoom.wasGesturing()) return
    onSelect(id)
    dragMovedRef.current = false
    dragStartRef.current = { x: e.clientX, y: e.clientY }
    const cur = stations.find(s => s.id === id)?.labelOffset ?? { dx: 0, dy: 0 }
    setDrag({ id, startP: toSVGCoords(e), startOffset: cur })
  }

  function handlePointerMove(e: React.PointerEvent<SVGSVGElement>) {
    if (!drag) return
    if (!dragMovedRef.current) {
      const moved = Math.hypot(e.clientX - dragStartRef.current.x, e.clientY - dragStartRef.current.y)
      if (moved < DRAG_START_PX) return
      dragMovedRef.current = true
      capturePointer(e)
    }
    const p = toSVGCoords(e)
    // ずらし量は「路線スケール 1 のときの値」で持つ
    const round = (n: number) => Math.round(n * 10) / 10
    setOffset(drag.id, {
      dx: round(drag.startOffset.dx + (p.x - drag.startP.x) / st.scale),
      dy: round(drag.startOffset.dy + (p.y - drag.startP.y) / st.scale),
    })
  }

  function handlePointerUp(e: React.PointerEvent) {
    if (!drag) return
    if (!leftElement(e)) return   // 地図の中にいるのに届いた pointerleave(Apple Pencil がつかんだ印から外れたとき)は無視する
    if (dragMovedRef.current) dragEndAtRef.current = e.timeStamp
    setDrag(null)
  }

  const selected = activeStations.find(s => s.id === selectedId) ?? null
  const selectedBadge = badges.find(b => BADGE_PREFIX + b.key === selectedId) ?? null

  return (
    <div className="h-full relative">
      <svg
        ref={svgRef}
        viewBox={panZoom.viewBox}
        className="w-full h-full"
        style={{ background: OUTSIDE_BG, ...NO_SELECT, display: 'block', touchAction: 'none' }}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onPointerLeave={handlePointerUp}
        onClick={e => {
          // 何もない所をクリック → 選択解除(ドラッグ直後・2本指操作直後は無視)
          if (!panZoom.wasGesturing() && e.timeStamp - dragEndAtRef.current > 300) onSelect(null)
        }}
      >
        {/* キャンバス描画範囲 */}
        <rect x={vbX} y={vbY} width={vbW} height={vbH} fill={CANVAS_BG} />
        <BackgroundImages images={data.backgrounds} />

        <g style={{ pointerEvents: 'none' }}>
          {mapState.activeLines.map(({ line, stationIds }) => {
            const geo = geometries.find(g => g.lineId === line.id)
            return (
              <LineStroke key={line.id} runs={lineRuns(buildLinePoints(stationIds, stationMap, geo), st.scale)}
                color={line.color} style={st} />
            )
          })}
          {activeStations.filter(s => !su.isTransfer(s.id)).map(s => (
            <StationDot key={s.id} x={s.x} y={s.y} color={su.color(s.id) ?? '#334155'} style={st} />
          ))}
          <TransferMarks units={su.units} stationMap={stationMap} style={st} />
        </g>

        {/* 駅名(ドラッグで移動) */}
        {activeStations.filter(s => su.showsLabel(s.id)).map(s => {
          const transfer = su.isTransfer(s.id)
          const box = labelBox({ x: s.x, y: s.y, name: s.name, reading: s.reading, transfer, style: st, shift: s.labelOffset })
          const isSel = s.id === selectedId
          return (
            <g key={s.id}>
              {/* 動かした駅名は、どの駅のものか分かるよう駅と細線で結ぶ */}
              {isSel && s.labelOffset && (
                <line x1={s.x} y1={s.y} x2={box.x + box.w / 2} y2={box.y + box.h / 2}
                  stroke={SELECT_COLOR} strokeWidth={1 * px} strokeDasharray={`${4 * px} ${3 * px}`}
                  style={{ pointerEvents: 'none' }} />
              )}
              <StationLabel x={s.x} y={s.y} name={s.name} reading={s.reading} transfer={transfer} style={st} shift={s.labelOffset} />
              <rect
                x={box.x} y={box.y} width={box.w} height={box.h} rx={3 * px}
                fill="transparent"
                stroke={isSel ? SELECT_COLOR : 'transparent'} strokeWidth={1.5 * px}
                style={{ cursor: drag?.id === s.id ? 'grabbing' : 'grab' }}
                onClick={e => e.stopPropagation()}
                onPointerDown={e => handleLabelPointerDown(e, s.id)}
              />
            </g>
          )
        })}
        {/* 路線記号(ドラッグで移動) */}
        {badges.map(b => {
          const isSel = BADGE_PREFIX + b.key === selectedId
          const w = badgeWidth(b.text, b.size)
          return (
            <g key={b.key}>
              {/* どの端の記号か分かるよう、選択中は端の駅と細線で結ぶ */}
              {isSel && (
                <line x1={b.ax} y1={b.ay} x2={b.x} y2={b.y}
                  stroke={SELECT_COLOR} strokeWidth={1 * px} strokeDasharray={`${4 * px} ${3 * px}`}
                  style={{ pointerEvents: 'none' }} />
              )}
              <g opacity={b.hidden ? 0.28 : 1}>
                <MapLineBadge x={b.x} y={b.y} text={b.text} color={b.color} size={b.size} />
              </g>
              <rect
                x={b.x - w / 2 - 2 * px} y={b.y - b.size / 2 - 2 * px} width={w + 4 * px} height={b.size + 4 * px} rx={3 * px}
                fill="transparent"
                stroke={isSel ? SELECT_COLOR : 'transparent'} strokeWidth={1.5 * px}
                style={{ cursor: drag?.id === BADGE_PREFIX + b.key ? 'grabbing' : 'grab' }}
                onClick={e => e.stopPropagation()}
                onPointerDown={e => handleBadgePointerDown(e, b.key)}
              />
            </g>
          )
        })}
      </svg>

      <div className="absolute top-2 left-2 bg-slate-800/80 text-slate-300 text-xs px-2 py-1 rounded pointer-events-none">
        {badgeOffsets ? '駅名・路線記号(薄いものは非表示。選ぶと表示にできる)' : '駅名'}をクリック・タップで選択 ／ ドラッグで移動 ／ 2本指: 地図の移動・拡大縮小
      </div>

      <div className="absolute top-2 right-2 flex gap-2">
        {selected && (canReset ? canReset(selected.id) : !!selected.labelOffset) && (
          <button
            onClick={() => setOffset(selected.id, undefined)}
            className="text-xs bg-slate-800/90 hover:bg-slate-700 text-slate-200 border border-slate-600 px-2.5 py-1 rounded"
          >
            「{selected.name}」{resetLabel ?? 'の位置を元に戻す'}
          </button>
        )}
        {selectedBadge && onBadgeShow && (
          <button
            onClick={() => onBadgeShow(selectedBadge.key, !!selectedBadge.hidden)}
            className="text-xs bg-blue-700/90 hover:bg-blue-600 text-white border border-blue-500 px-2.5 py-1 rounded"
          >
            路線記号「{selectedBadge.text}」を{selectedBadge.hidden ? '表示する' : '非表示にする'}
          </button>
        )}
        {selectedBadge && (canResetBadge ? canResetBadge(selectedBadge.key) : !!badgeOffsets?.[selectedBadge.key]) && (
          <button
            onClick={() => onBadgeMove?.(selectedBadge.key, undefined)}
            className="text-xs bg-slate-800/90 hover:bg-slate-700 text-slate-200 border border-slate-600 px-2.5 py-1 rounded"
          >
            路線記号「{selectedBadge.text}」{resetLabel ?? 'の位置を元に戻す'}
          </button>
        )}
        {panZoom.isTransformed && (
          <button
            onClick={panZoom.resetView}
            className="text-xs bg-slate-800/90 hover:bg-slate-700 text-slate-200 border border-slate-600 px-2.5 py-1 rounded"
          >
            表示をリセット
          </button>
        )}
      </div>
    </div>
  )
}
