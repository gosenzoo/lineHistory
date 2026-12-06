'use client'

import { useState, useRef, useId } from 'react'
import type { Station, MapState, LineGeometry, CanvasExpansion, BackgroundImage } from '@/lib/types'
import { buildLinePoints, linePath } from '@/lib/geometry'
import { usePanZoom } from '@/lib/usePanZoom'
import { getMapStyle, stationRoles, LABEL_COLOR } from '@/lib/mapStyle'
import { StationGapMask, StationDot } from '@/components/StationMarks'
import BackgroundImages from '@/components/BackgroundImages'

export interface PendingStation {
  id: string
  name: string
  x: number
  y: number
}

export type MapEditorMode = 'readonly' | 'multi-select' | 'single-select'

interface Props {
  stations: Station[]
  pendingStations: PendingStation[]
  mapState: MapState
  geometries?: LineGeometry[]
  mode: MapEditorMode
  selectedIds: string[]
  onStationClick?: (id: string) => void
  onPlace?: (name: string, x: number, y: number) => void
  highlightStationIds?: string[]
  highlightLineId?: string  // この路線をフルカラー表示、他は暗く
  canvas?: CanvasExpansion
  styleScale?: number
  backgrounds?: BackgroundImage[]
  hint?: string   // 地図の左上に出す操作説明
}

const VB_W = 800
const VB_H = 550

export default function MapEditor({
  stations,
  pendingStations,
  mapState,
  geometries = [],
  mode,
  selectedIds,
  onStationClick,
  onPlace,
  highlightStationIds = [],
  highlightLineId,
  canvas,
  styleScale,
  backgrounds,
  hint,
}: Props) {
  // 駅・路線の見た目は描画画面と同じ
  const st = getMapStyle(styleScale)
  const roles = stationRoles(mapState.activeLines)
  const maskId = `station-gap-${useId().replace(/[^a-zA-Z0-9]/g, '')}`
  const svgRef = useRef<SVGSVGElement>(null)
  const [placingAt, setPlacingAt] = useState<{ x: number; y: number; name: string } | null>(null)

  const stationMap = new Map([
    ...stations.map(s => [s.id, s] as const),
    ...pendingStations.map(s => [s.id, s] as const),
  ])

  function toSVGCoords(e: React.MouseEvent<SVGSVGElement>) {
    const svg = e.currentTarget
    const pt = svg.createSVGPoint()
    pt.x = e.clientX
    pt.y = e.clientY
    const svgPt = pt.matrixTransform(svg.getScreenCTM()!.inverse())
    return { x: Math.round(svgPt.x * 10) / 10, y: Math.round(svgPt.y * 10) / 10 }
  }

  const vbX = -(canvas?.left ?? 0)
  const vbY = -(canvas?.top ?? 0)
  const vbW = VB_W + (canvas?.left ?? 0) + (canvas?.right ?? 0)
  const vbH = VB_H + (canvas?.top ?? 0) + (canvas?.bottom ?? 0)
  // 2本指での移動・拡大縮小(表示位置は編集画面の他の地図と共有)
  const panZoom = usePanZoom(svgRef, { x: vbX, y: vbY, w: vbW, h: vbH }, { wheelPan: 'always', storeKey: 'admin' })
  const s = st.scale   // 操作用の印(選択マーカー・点線など)もスケールに合わせる

  function handleSVGClick(e: React.MouseEvent<SVGSVGElement>) {
    if (mode === 'readonly' || !onPlace) return
    if (panZoom.wasGesturing()) return
    const coords = toSVGCoords(e)
    setPlacingAt({ ...coords, name: '' })
  }

  function handleStationClick(e: React.MouseEvent, id: string) {
    e.stopPropagation()
    if (mode === 'readonly') return
    if (panZoom.wasGesturing()) return
    onStationClick?.(id)
  }

  function commitPlace() {
    if (!placingAt || !placingAt.name.trim()) return
    onPlace?.(placingAt.name.trim(), placingAt.x, placingAt.y)
    setPlacingAt(null)
  }

  // 新規・選択中・ハイライト中の駅は、状態が分かるよう編集用のマーカーで描く
  const isSpecial = (id: string) =>
    pendingStations.some(p => p.id === id) || selectedIds.includes(id) || highlightStationIds.includes(id)

  const allDisplayStations = [
    ...stations.filter(s => mapState.activeStationIds.has(s.id) || highlightStationIds.includes(s.id)),
    ...pendingStations,
  ]

  return (
    <div className="h-full relative">
        <svg
          ref={svgRef}
          viewBox={panZoom.viewBox}
          className="w-full h-full"
          style={{ background: '#0f172a', cursor: mode !== 'readonly' && onPlace ? 'crosshair' : 'default', display: 'block', userSelect: 'none', touchAction: 'none' }}
          onClick={handleSVGClick}
        >
          {/* キャンバス描画範囲 */}
          <rect x={vbX} y={vbY} width={vbW} height={vbH} fill="#ffffff" />
          <BackgroundImages images={backgrounds} />

          <StationGapMask id={maskId}
            stations={allDisplayStations.filter(s => !roles.isTransfer(s.id) && !isSpecial(s.id))} style={st} />

          <g mask={`url(#${maskId})`}>
          {/* Active lines with curves */}
          {mapState.activeLines.map(({ line, stationIds }) => {
            const geo = geometries.find(g => g.lineId === line.id)
            const pts = buildLinePoints(stationIds, stationMap, geo)
            const isHL = !highlightLineId || line.id === highlightLineId
            return (
              <path
                key={line.id}
                d={linePath(pts, st.scale)}
                fill="none"
                stroke={line.color}
                strokeWidth={st.lineWidth}
                strokeLinecap="round"
                strokeLinejoin="round"
                opacity={isHL ? 1 : 0.2}
              />
            )
          })}
          </g>

          {/* Selected station path preview (straight lines as placeholder) */}
          {selectedIds.length > 1 && (
            <polyline
              points={selectedIds
                .map(id => stationMap.get(id))
                .filter((s): s is Station | PendingStation => !!s)
                .map(s => `${s.x},${s.y}`)
                .join(' ')}
              fill="none"
              stroke="#60A5FA"
              strokeWidth={3 * s}
              strokeDasharray={`${6 * s} ${3 * s}`}
              strokeLinecap="round"
            />
          )}

          {/* Stations */}
          {allDisplayStations.map(station => {
            const isPending = pendingStations.some(p => p.id === station.id)
            const selIdx = selectedIds.indexOf(station.id)
            const isSelected = selIdx !== -1
            const isHighlighted = highlightStationIds.includes(station.id)

            const special = isPending || isSelected || isHighlighted
            const transfer = roles.isTransfer(station.id)
            const labelOffset = special
              ? 12 * s
              : transfer ? st.labelOffsetTransfer : st.labelOffsetSingle
            const fill = isPending ? '#FBBF24' : isSelected ? '#3B82F6' : isHighlighted ? '#A78BFA' : 'white'

            return (
              <g
                key={station.id}
                onClick={e => handleStationClick(e, station.id)}
                style={{ cursor: mode !== 'readonly' ? 'pointer' : 'default' }}
              >
                <circle cx={station.x} cy={station.y} r={Math.max(12 / panZoom.pxPerUnit, st.transferR, 10 * s)} fill="transparent" />
                {special
                  ? <circle cx={station.x} cy={station.y} r={7 * s} fill={fill} stroke="#334155" strokeWidth={1.5 * s} />
                  : <StationDot x={station.x} y={station.y} transfer={transfer} color={roles.color(station.id) ?? '#334155'} style={st} />}
                {isSelected && (
                  <text x={station.x} y={station.y + 3.2 * s} textAnchor="middle" fontSize={9 * s} fill="white" fontWeight="bold" style={{ pointerEvents: 'none' }}>
                    {selIdx + 1}
                  </text>
                )}
                <text x={station.x} y={station.y - labelOffset} textAnchor="middle" fontSize={st.fontSize}
                  fill={isPending ? '#B45309' : LABEL_COLOR} fontFamily="sans-serif">
                  {station.name}
                </text>
              </g>
            )
          })}

          {placingAt && (
            <circle cx={placingAt.x} cy={placingAt.y} r={7 * s} fill="#FBBF24" stroke="#F59E0B" strokeWidth={2 * s} />
          )}
        </svg>

        {panZoom.isTransformed && (
          <button
            type="button"
            onClick={panZoom.resetView}
            className="absolute top-2 right-2 text-xs bg-slate-800/90 hover:bg-slate-700 text-slate-200 border border-slate-600 px-2.5 py-1 rounded"
          >
            表示をリセット
          </button>
        )}

        {hint && (
          <div className="absolute top-2 left-2 bg-slate-800/80 text-slate-300 text-xs px-2 py-1 rounded pointer-events-none">
            {hint}
          </div>
        )}

      {placingAt && (
        <div className="absolute bottom-4 left-1/2 -translate-x-1/2 w-[min(28rem,90%)] flex gap-2 items-center bg-slate-800 rounded-lg px-3 py-2 border border-yellow-500/50 shadow-lg">
          <span className="text-yellow-400 text-sm shrink-0">新駅名:</span>
          <input
            autoFocus
            className="flex-1 bg-slate-700 text-white text-sm rounded px-2 py-1 outline-none border border-slate-600 focus:border-blue-400"
            value={placingAt.name}
            onChange={e => setPlacingAt(p => p ? { ...p, name: e.target.value } : null)}
            onKeyDown={e => {
              if (e.key === 'Enter') commitPlace()
              if (e.key === 'Escape') setPlacingAt(null)
            }}
            placeholder="駅名を入力..."
          />
          <button onClick={commitPlace} className="text-xs bg-yellow-600 hover:bg-yellow-500 text-white px-2 py-1 rounded">追加</button>
          <button onClick={() => setPlacingAt(null)} className="text-xs text-slate-400 hover:text-white px-1">✕</button>
        </div>
      )}
    </div>
  )
}
