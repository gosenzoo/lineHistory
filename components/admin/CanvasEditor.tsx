'use client'

import { useId, useRef, useState } from 'react'
import type { RailwayData, BackgroundImage } from '@/lib/types'
import { computeMapState } from '@/lib/engine'
import { buildLinePoints, linePath } from '@/lib/geometry'
import { usePanZoom } from '@/lib/usePanZoom'
import { getMapStyle, stationRoles, LABEL_COLOR } from '@/lib/mapStyle'
import { StationGapMask, StationDot } from '@/components/StationMarks'

const VB_W = 800
const VB_H = 550

const CANVAS_BG     = '#ffffff'
const OUTSIDE_BG    = '#0f172a'   // キャンバス描画範囲の外側
const SELECT_COLOR  = '#3B82F6'
const HANDLE_PX     = 12          // 四隅のハンドルの見た目の大きさ(画面px)
const HANDLE_HIT_PX = 30          // 四隅のハンドルの当たり判定(画面px)
const EDGE_HIT_PX   = 20          // ふちの当たり判定の太さ(画面px)
const DRAG_START_PX = 5           // これ以上動いたらドラッグとみなす(画面px)
const MIN_SIZE      = 10          // 画像の長辺の最小サイズ(SVG座標単位)

type Corner = 'nw' | 'ne' | 'sw' | 'se'

type Drag =
  | { kind: 'move'; id: string; startP: { x: number; y: number }; startOffset: { x: number; y: number } }
  | { kind: 'resize'; id: string; corner: Corner; anchor: { x: number; y: number } }   // anchor = 動かさない対角の角

interface Props {
  data: RailwayData
  selectedId: string | null
  onSelect: (id: string | null) => void
  onUpdate: (data: RailwayData) => void
}

// キャンバス編集: 背景画像を選択し、四隅で拡大縮小・ふちで移動する
export default function CanvasEditor({ data, selectedId, onSelect, onUpdate }: Props) {
  const svgRef = useRef<SVGSVGElement>(null)
  const [drag, setDrag] = useState<Drag | null>(null)
  const dragStartRef = useRef({ x: 0, y: 0 })   // ドラッグ開始時のポインタ位置(画面px)
  const dragMovedRef = useRef(false)
  const dragEndAtRef = useRef(-1000)   // 最後にドラッグを終えた時刻(event.timeStamp)

  const backgrounds = data.backgrounds ?? []
  const selected = backgrounds.find(b => b.id === selectedId) ?? null

  // 参考表示用の路線(全イベント適用後の状態)
  const maxYear = data.events.length > 0
    ? Math.max(...data.events.map(e => parseInt(e.date.slice(0, 4))))
    : 9999
  const mapState = computeMapState(data.stations, data.lines, data.events, `${maxYear}-12-31`)
  const stationMap = new Map(data.stations.map(s => [s.id, s]))
  const st = getMapStyle(data.styleScale)
  const roles = stationRoles(mapState.activeLines)
  const activeStations = data.stations.filter(s => mapState.activeStationIds.has(s.id))
  const maskId = `station-gap-${useId().replace(/[^a-zA-Z0-9]/g, '')}`

  const vbX = -(data.canvas?.left ?? 0)
  const vbY = -(data.canvas?.top ?? 0)
  const vbW = VB_W + (data.canvas?.left ?? 0) + (data.canvas?.right ?? 0)
  const vbH = VB_H + (data.canvas?.top ?? 0) + (data.canvas?.bottom ?? 0)

  const panZoom = usePanZoom(svgRef, { x: vbX, y: vbY, w: vbW, h: vbH }, {
    wheelPan: 'always',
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

  const round = (n: number) => Math.round(n * 10) / 10

  function updateBg(id: string, patch: Partial<BackgroundImage>) {
    onUpdate({ ...data, backgrounds: backgrounds.map(b => (b.id === id ? { ...b, ...patch } : b)) })
  }

  function startDrag(e: React.PointerEvent, d: Drag) {
    e.preventDefault()
    e.stopPropagation()
    if (panZoom.wasGesturing()) return
    dragMovedRef.current = false
    dragStartRef.current = { x: e.clientX, y: e.clientY }
    setDrag(d)
  }

  function handlePointerMove(e: React.PointerEvent<SVGSVGElement>) {
    if (!drag) return
    if (!dragMovedRef.current) {
      const moved = Math.hypot(e.clientX - dragStartRef.current.x, e.clientY - dragStartRef.current.y)
      if (moved < DRAG_START_PX) return
      dragMovedRef.current = true
    }
    const bg = backgrounds.find(b => b.id === drag.id)
    if (!bg) return
    const p = toSVGCoords(e)

    if (drag.kind === 'move') {
      updateBg(bg.id, {
        offsetX: round(drag.startOffset.x + p.x - drag.startP.x),
        offsetY: round(drag.startOffset.y + p.y - drag.startP.y),
      })
      return
    }

    // 拡大縮小: 対角の角を固定し、縦横比を保ったままつかんだ角をポインタに合わせる
    const sx = drag.corner.includes('e') ? 1 : -1
    const sy = drag.corner.includes('s') ? 1 : -1
    const dx = (p.x - drag.anchor.x) * sx
    const dy = (p.y - drag.anchor.y) * sy
    const minScale = MIN_SIZE / Math.max(bg.naturalWidth, bg.naturalHeight)
    const scale = Math.max(minScale, dx / bg.naturalWidth, dy / bg.naturalHeight)
    const w = bg.naturalWidth * scale
    const h = bg.naturalHeight * scale
    updateBg(bg.id, {
      scale,
      offsetX: round(sx === 1 ? drag.anchor.x : drag.anchor.x - w),
      offsetY: round(sy === 1 ? drag.anchor.y : drag.anchor.y - h),
    })
  }

  function handlePointerUp(e: React.PointerEvent) {
    if (!drag) return
    if (dragMovedRef.current) dragEndAtRef.current = e.timeStamp
    setDrag(null)
  }

  // ドラッグ直後・2本指操作直後のクリックは無視する
  function clickSuppressed(e: React.MouseEvent) {
    return panZoom.wasGesturing() || e.timeStamp - dragEndAtRef.current < 300
  }

  const sel = selected && {
    x: selected.offsetX,
    y: selected.offsetY,
    w: selected.naturalWidth * selected.scale,
    h: selected.naturalHeight * selected.scale,
  }
  const corners: { corner: Corner; x: number; y: number; ax: number; ay: number; cursor: string }[] = sel ? [
    { corner: 'nw', x: sel.x,         y: sel.y,         ax: sel.x + sel.w, ay: sel.y + sel.h, cursor: 'nwse-resize' },
    { corner: 'ne', x: sel.x + sel.w, y: sel.y,         ax: sel.x,         ay: sel.y + sel.h, cursor: 'nesw-resize' },
    { corner: 'sw', x: sel.x,         y: sel.y + sel.h, ax: sel.x + sel.w, ay: sel.y,         cursor: 'nesw-resize' },
    { corner: 'se', x: sel.x + sel.w, y: sel.y + sel.h, ax: sel.x,         ay: sel.y,         cursor: 'nwse-resize' },
  ] : []

  return (
    <div className="h-full relative">
      <svg
        ref={svgRef}
        viewBox={panZoom.viewBox}
        className="w-full h-full"
        style={{ background: OUTSIDE_BG, userSelect: 'none', display: 'block', touchAction: 'none' }}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onPointerLeave={handlePointerUp}
        onClick={e => { if (!clickSuppressed(e)) onSelect(null) }}
      >
        {/* キャンバス描画範囲 */}
        <rect x={vbX} y={vbY} width={vbW} height={vbH} fill={CANVAS_BG} />

        {/* 背景画像(クリック・タップで選択) */}
        {backgrounds.map(bg => (
          <image key={bg.id} href={bg.dataUrl}
            x={bg.offsetX} y={bg.offsetY}
            width={bg.naturalWidth * bg.scale}
            height={bg.naturalHeight * bg.scale}
            opacity={bg.opacity} preserveAspectRatio="none"
            style={{ cursor: 'pointer' }}
            onClick={e => {
              e.stopPropagation()
              if (!clickSuppressed(e)) onSelect(bg.id)
            }}
          />
        ))}

        {/* 路線・駅(位置合わせの参考表示。操作はできない) */}
        <g style={{ pointerEvents: 'none' }}>
          <StationGapMask id={maskId} stations={activeStations.filter(s => !roles.isTransfer(s.id))} style={st} />
          <g mask={`url(#${maskId})`}>
            {mapState.activeLines.map(({ line, stationIds }) => {
              const geo = data.geometries.find(g => g.lineId === line.id)
              return (
                <path key={line.id}
                  d={linePath(buildLinePoints(stationIds, stationMap, geo))} fill="none"
                  stroke={line.color} strokeWidth={st.lineWidth}
                  strokeLinecap="round" strokeLinejoin="round" />
              )
            })}
          </g>
          {activeStations.map(s => {
            const transfer = roles.isTransfer(s.id)
            return (
              <g key={s.id}>
                <StationDot x={s.x} y={s.y} transfer={transfer} color={roles.color(s.id) ?? '#334155'} style={st} />
                <text x={s.x} y={s.y - (transfer ? st.labelOffsetTransfer : st.labelOffsetSingle)}
                  textAnchor="middle" fontSize={st.fontSize} fill={LABEL_COLOR} fontFamily="sans-serif">
                  {s.name}
                </text>
              </g>
            )
          })}
        </g>

        {/* 選択中の画像: ふち(移動)と四隅のハンドル(拡大縮小) */}
        {selected && sel && (
          <g>
            <rect x={sel.x} y={sel.y} width={sel.w} height={sel.h}
              fill="none" stroke={SELECT_COLOR} strokeWidth={2 * px} style={{ pointerEvents: 'none' }} />
            <rect x={sel.x} y={sel.y} width={sel.w} height={sel.h}
              fill="none" stroke="transparent" strokeWidth={EDGE_HIT_PX * px}
              style={{ pointerEvents: 'stroke', cursor: drag?.kind === 'move' ? 'grabbing' : 'move' }}
              onClick={e => e.stopPropagation()}
              onPointerDown={e => startDrag(e, {
                kind: 'move', id: selected.id,
                startP: toSVGCoords(e),
                startOffset: { x: selected.offsetX, y: selected.offsetY },
              })}
            />
            {corners.map(c => (
              <g key={c.corner}>
                <rect
                  x={c.x - HANDLE_PX * px / 2} y={c.y - HANDLE_PX * px / 2}
                  width={HANDLE_PX * px} height={HANDLE_PX * px}
                  fill="white" stroke={SELECT_COLOR} strokeWidth={2 * px} style={{ pointerEvents: 'none' }} />
                <rect
                  x={c.x - HANDLE_HIT_PX * px / 2} y={c.y - HANDLE_HIT_PX * px / 2}
                  width={HANDLE_HIT_PX * px} height={HANDLE_HIT_PX * px}
                  fill="transparent" style={{ cursor: c.cursor }}
                  onClick={e => e.stopPropagation()}
                  onPointerDown={e => startDrag(e, {
                    kind: 'resize', id: selected.id, corner: c.corner, anchor: { x: c.ax, y: c.ay },
                  })}
                />
              </g>
            ))}
          </g>
        )}
      </svg>

      <div className="absolute top-2 left-2 bg-slate-800/80 text-slate-300 text-xs px-2 py-1 rounded pointer-events-none">
        {backgrounds.length === 0
          ? '左の「+ 画像を追加」から背景画像を追加できます'
          : selected
            ? '四隅: 拡大縮小 ／ ふち: 移動 ／ 2本指: 地図の移動・拡大縮小'
            : '画像をクリック・タップで選択'}
      </div>

      {panZoom.isTransformed && (
        <button
          onClick={panZoom.resetView}
          className="absolute top-2 right-2 text-xs bg-slate-800/90 hover:bg-slate-700 text-slate-200 border border-slate-600 px-2.5 py-1 rounded"
        >
          表示をリセット
        </button>
      )}
    </div>
  )
}
