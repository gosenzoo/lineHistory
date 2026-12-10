'use client'

import { useState, useRef, useEffect } from 'react'
import type { Station, MapState, LineSegmentGeometry, LineGeometry, LineStyleKind, CanvasExpansion, BackgroundImage } from '@/lib/types'
import { LINE_STYLE_KINDS, LINE_STYLE_LABELS } from '@/lib/types'
import { buildLinePoints, lineRuns, linePath, segmentPoints } from '@/lib/geometry'
import { usePanZoom } from '@/lib/usePanZoom'
import { getMapStyle } from '@/lib/mapStyle'
import { stationUnits } from '@/lib/stationGroups'
import { StationDot, StationLabel, LineStroke, TransferMarks } from '@/components/StationMarks'
import BackgroundImages from '@/components/BackgroundImages'
import { snapPoint, useSnapSetting, SNAP_RANGE_BASE, type SnapResult } from '@/lib/snap'
import { SnapToggle, SnapGuides } from './SnapOverlay'
import { NO_SELECT, capturePointer, leftElement } from '@/lib/pointer'

const VB_W = 800
const VB_H = 550

const CANVAS_BG   = '#ffffff'
const OUTSIDE_BG  = '#0f172a'   // キャンバス描画範囲の外側
const WP_HIT_PX   = 16          // 中間点の当たり判定の半径(画面px)
const DRAG_START_PX = 5         // これ以上動いたらドラッグとみなす(画面px)

interface DragState {
  segmentIdx: number
  waypointIdx: number
}

interface SelectedWP {
  segIdx: number
  wpIdx: number
}

// 編集できる駅間(どの路線のものかを必ず持つ)
export type EditSegment = LineSegmentGeometry & { lineId: string }

interface Props {
  stations: Station[]            // イベントの時点の駅
  mapState: MapState             // イベントの時点の路線
  geometries: LineGeometry[]     // イベントの時点の路線の形(編集中の内容を反映したもの)
  segments: EditSegment[]        // このイベントで新しくできる駅間(= 形と路線タイプを編集できる駅間)
  onSegmentChange: (seg: EditSegment) => void
  defaultTension: number         // 曲がり点を追加したときの丸みの初期値
  // ドラッグで動かせる駅と、動かしたときの通知(線・駅の移動の編集で使う)
  movableStationIds?: string[]
  onStationMove?: (id: string, x: number, y: number) => void
  canvas?: CanvasExpansion
  styleScale?: number
  backgrounds?: BackgroundImage[]
}

// イベントで新しくできる駅間の形(曲がり点)と路線タイプを編集する地図
export default function ShapeEditor({
  stations, mapState, geometries, segments, onSegmentChange, defaultTension, movableStationIds, onStationMove, canvas, styleScale, backgrounds,
}: Props) {
  const [dragState, setDragState] = useState<DragState | null>(null)
  const [dragStation, setDragStation] = useState<string | null>(null)   // ドラッグ中の駅
  const [selectedWP, setSelectedWP] = useState<SelectedWP | null>(null)
  // 線種を設定するために選択した駅間(その始点側の駅をクリックして選ぶ)
  const [selectedSeg, setSelectedSeg] = useState<number | null>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const dragMovedRef = useRef(false)
  const dragEndAtRef = useRef(0)   // 曲がり点のドラッグを終えた時刻(直後のクリックを無視するため)
  const dragStartRef = useRef({ x: 0, y: 0 })   // ドラッグ開始時のポインタ位置(画面px)
  // 吸着: ドラッグ中の曲がり点の x・y を、近くの駅・曲がり点の座標にそろえる
  const [snapOn, setSnapOn] = useSnapSetting()
  const [guide, setGuide] = useState<SnapResult | null>(null)

  const stationMap = new Map(stations.map(s => [s.id, s]))

  // 駅・路線の見た目は描画画面と同じ
  const st = getMapStyle(styleScale)
  const su = stationUnits(stations, mapState.activeLines)   // 乗換駅のまとまり
  const activeStations = stations.filter(s => mapState.activeStationIds.has(s.id))
  const editLineIds = new Set(segments.map(s => s.lineId))

  // 駅間 segIdx を書き換える
  function updateSeg(segIdx: number, fn: (seg: EditSegment) => EditSegment) {
    const seg = segments[segIdx]
    if (seg) onSegmentChange(fn(seg))
  }

  function toSVGCoords(e: { clientX: number; clientY: number }): { x: number; y: number } {
    const svg = svgRef.current
    if (!svg) return { x: 0, y: 0 }
    const pt = svg.createSVGPoint()
    pt.x = e.clientX
    pt.y = e.clientY
    const svgPt = pt.matrixTransform(svg.getScreenCTM()!.inverse())
    return { x: Math.round(svgPt.x * 10) / 10, y: Math.round(svgPt.y * 10) / 10 }
  }

  // 駅間の、実際に描かれている線の形(当たり判定に使う)
  function segmentHitPath(seg: EditSegment): string {
    const al = mapState.activeLines.find(l => l.line.id === seg.lineId)
    const k = al ? al.stationIds.findIndex((id, i) => id === seg.fromStationId && al.stationIds[i + 1] === seg.toStationId) : -1
    if (!al || k === -1) return ''
    return linePath(segmentPoints(al.stationIds, stationMap, geometries.find(g => g.lineId === seg.lineId), k), st.scale)
  }

  // 線の上をクリック: その位置に曲がり点を足す。何番目に入れるかは、いちばん近い折れ線の辺で決める
  function handleSegmentClick(e: React.MouseEvent, segIdx: number) {
    e.stopPropagation()
    if (panZoom.wasGesturing()) return
    // 曲がり点を離した直後のクリックは無視する(吸着で点がポインタからずれていると、線の上を離したことになり点が増えてしまう)
    if (e.timeStamp - dragEndAtRef.current < 400) return
    const coords = toSVGCoords(e)
    const seg = segments[segIdx]
    const from = seg && stationMap.get(seg.fromStationId), to = seg && stationMap.get(seg.toStationId)
    if (!seg || !from || !to) return
    const poly = [from, ...seg.waypoints, to]
    let insertIdx = 0, best = Infinity
    for (let j = 0; j < poly.length - 1; j++) {
      const p1 = poly[j], p2 = poly[j + 1]
      const dx = p2.x - p1.x, dy = p2.y - p1.y
      const len2 = dx * dx + dy * dy
      const t = len2 > 0 ? Math.max(0, Math.min(1, ((coords.x - p1.x) * dx + (coords.y - p1.y) * dy) / len2)) : 0
      const d = Math.hypot(coords.x - (p1.x + dx * t), coords.y - (p1.y + dy * t))
      if (d < best) { best = d; insertIdx = j }
    }
    setSelectedSeg(null)
    setSelectedWP({ segIdx, wpIdx: insertIdx })   // 追加した曲がり点を選択しておく(すぐ丸みを調整できる)
    updateSeg(segIdx, seg => {
      const wps = [...seg.waypoints]
      wps.splice(insertIdx, 0, { ...coords, tension: defaultTension })
      return { ...seg, waypoints: wps }
    })
  }

  function handleWpPointerDown(e: React.PointerEvent, segIdx: number, wpIdx: number) {
    e.preventDefault()
    e.stopPropagation()
    if (panZoom.wasGesturing()) return
    dragMovedRef.current = false
    dragStartRef.current = { x: e.clientX, y: e.clientY }
    setDragState({ segmentIdx: segIdx, waypointIdx: wpIdx })
  }

  function handleStationPointerDown(e: React.PointerEvent, id: string) {
    e.preventDefault()
    e.stopPropagation()
    if (panZoom.wasGesturing()) return
    dragMovedRef.current = false
    dragStartRef.current = { x: e.clientX, y: e.clientY }
    setDragStation(id)
  }

  // 駅のドラッグ: 吸着の相手は、ほかの駅と曲がり点
  function moveStation(e: React.PointerEvent<SVGSVGElement>, id: string) {
    if (!dragMovedRef.current) {
      if (Math.hypot(e.clientX - dragStartRef.current.x, e.clientY - dragStartRef.current.y) < DRAG_START_PX) return
    }
    if (!dragMovedRef.current) capturePointer(e)   // つかんだ印や地図の外に出ても、ドラッグを続ける
    dragMovedRef.current = true
    let coords = toSVGCoords(e)
    if (snapOn) {
      const self = stationMap.get(id)
      const candidates = [
        // 同じ位置に重なっている駅(乗換駅の、ほかの路線の駅)は、つかんだ場所に引き戻されないよう相手にしない
        ...activeStations.filter(o => o.id !== id && !(self && o.x === self.x && o.y === self.y)),
        ...geometries.flatMap(g => g.segments.flatMap(sg => sg.waypoints)),
      ]
      const r = snapPoint(coords, candidates, SNAP_RANGE_BASE * st.scale)
      setGuide(r.guideX !== undefined || r.guideY !== undefined ? r : null)
      coords = { x: r.x, y: r.y }
    }
    onStationMove?.(id, coords.x, coords.y)
  }

  function handleSVGPointerMove(e: React.PointerEvent<SVGSVGElement>) {
    if (dragStation) { moveStation(e, dragStation); return }
    if (!dragState) return
    // 少し動くまではドラッグ扱いにしない(タップでの選択や、2本指操作の1本目の指で動かないように)
    if (!dragMovedRef.current) {
      const moved = Math.hypot(e.clientX - dragStartRef.current.x, e.clientY - dragStartRef.current.y)
      if (moved < DRAG_START_PX) return
    }
    if (!dragMovedRef.current) capturePointer(e)   // つかんだ印や地図の外に出ても、ドラッグを続ける
    dragMovedRef.current = true
    let coords = toSVGCoords(e)
    if (snapOn) {
      // 吸着の相手: 駅と、ほかの曲がり点(動かしている点は除く)。範囲は路線スケールに比例
      const dragged = segments[dragState.segmentIdx]
      const isEdit = (lineId: string, from: string, to: string) =>
        segments.some(sg => sg.lineId === lineId && sg.fromStationId === from && sg.toStationId === to)
      const candidates = [
        ...activeStations,
        ...segments.flatMap(sg => sg.waypoints.filter((_, wi) => !(sg === dragged && wi === dragState.waypointIdx))),
        ...mapState.activeLines.flatMap(({ line, stationIds }) => {
          const segs = geometries.find(g => g.lineId === line.id)?.segments ?? []
          return stationIds.slice(0, -1).flatMap((from, i) =>
            isEdit(line.id, from, stationIds[i + 1]) ? []
              : segs.find(sg => sg.fromStationId === from && sg.toStationId === stationIds[i + 1])?.waypoints ?? [])
        }),
      ]
      const r = snapPoint(coords, candidates, SNAP_RANGE_BASE * st.scale)
      setGuide(r.guideX !== undefined || r.guideY !== undefined ? r : null)
      coords = { x: r.x, y: r.y }
    }
    updateSeg(dragState.segmentIdx, seg => {
      const wps = [...seg.waypoints]
      wps[dragState.waypointIdx] = { ...wps[dragState.waypointIdx], ...coords }
      return { ...seg, waypoints: wps }
    })
  }

  function handleSVGPointerUp(e: React.PointerEvent) {
    if (!leftElement(e)) return   // 地図の中にいるのに届いた pointerleave(Apple Pencil がつかんだ印から外れたとき)は無視する
    setGuide(null)
    if (dragStation) {
      dragEndAtRef.current = e.timeStamp
      if (!dragMovedRef.current) {
        // 動かさずに離した: その駅から先の路線タイプを設定する駅間として選ぶ
        const si = segments.findIndex(sg => sg.fromStationId === dragStation)
        setSelectedWP(null)
        setSelectedSeg(prev => (si === -1 || prev === si ? null : si))
      }
      setDragStation(null)
      return
    }
    if (dragState) dragEndAtRef.current = e.timeStamp
    if (dragState && !dragMovedRef.current) {
      const { segmentIdx, waypointIdx } = dragState
      setSelectedSeg(null)
      setSelectedWP(prev =>
        prev?.segIdx === segmentIdx && prev?.wpIdx === waypointIdx
          ? null
          : { segIdx: segmentIdx, wpIdx: waypointIdx }
      )
    }
    setDragState(null)
  }

  function handleWpDoubleClick(e: React.MouseEvent, segIdx: number, wpIdx: number) {
    e.stopPropagation()
    deleteWaypoint(segIdx, wpIdx)
  }

  function deleteWaypoint(segIdx: number, wpIdx: number) {
    setSelectedWP(null)
    updateSeg(segIdx, seg => ({ ...seg, waypoints: seg.waypoints.filter((_, i) => i !== wpIdx) }))
  }

  // 中間点から先の線種(undefined = 手前から継続)
  function setWpStyle(segIdx: number, wpIdx: number, style: LineStyleKind | undefined) {
    updateSeg(segIdx, seg => ({ ...seg, waypoints: seg.waypoints.map((wp, wi) => (wi === wpIdx ? { ...wp, style } : wp)) }))
  }

  // 駅間の始点側の線種
  function setSegStyle(segIdx: number, style: LineStyleKind) {
    updateSeg(segIdx, seg => ({ ...seg, style }))
  }

  function handleTensionChange(segIdx: number, wpIdx: number, tension: number) {
    updateSeg(segIdx, seg => ({ ...seg, waypoints: seg.waypoints.map((wp, wi) => (wi === wpIdx ? { ...wp, tension } : wp)) }))
  }

  const selectedWpData = selectedWP
    ? segments[selectedWP.segIdx]?.waypoints[selectedWP.wpIdx] ?? null
    : null

  const vbX = -(canvas?.left ?? 0)
  const vbY = -(canvas?.top ?? 0)
  const vbW = VB_W + (canvas?.left ?? 0) + (canvas?.right ?? 0)
  const vbH = VB_H + (canvas?.top ?? 0) + (canvas?.bottom ?? 0)

  // 2本指での移動・拡大縮小。始まったら進行中のドラッグは取り消す
  const panZoom = usePanZoom(svgRef, { x: vbX, y: vbY, w: vbW, h: vbH }, {
    wheelPan: 'always',
    storeKey: 'admin',
    onGestureStart: () => { setDragState(null); setDragStation(null) },
  })
  const wpHitR = Math.max(WP_HIT_PX / panZoom.pxPerUnit, 6 * st.scale)

  // Delete / Backspace で選択中の中間点を削除
  useEffect(() => {
    if (!selectedWP || !selectedWpData) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Delete' && e.key !== 'Backspace') return
      const t = e.target as HTMLElement | null
      const isTextField = !!t && (t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable
        || (t.tagName === 'INPUT' && (t as HTMLInputElement).type !== 'range'))
      if (isTextField) return
      e.preventDefault()
      deleteWaypoint(selectedWP.segIdx, selectedWP.wpIdx)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  return (
    <div className="h-full flex flex-col text-slate-200">

      {/* ── Map (fills remaining height) ────────────── */}
      <div className="flex-1 min-h-0 relative">
        <svg
          ref={svgRef}
          viewBox={panZoom.viewBox}
          className="w-full h-full"
          style={{
            background: OUTSIDE_BG,
            cursor: dragState || dragStation ? 'grabbing' : 'default',
            ...NO_SELECT,
            display: 'block',
            touchAction: 'none',
          }}
          onPointerMove={handleSVGPointerMove}
          onPointerUp={handleSVGPointerUp}
          onPointerCancel={handleSVGPointerUp}
          onPointerLeave={handleSVGPointerUp}
        >
          {/* キャンバス描画範囲 */}
          <rect x={vbX} y={vbY} width={vbW} height={vbH} fill={CANVAS_BG} />

          <BackgroundImages images={backgrounds} />

          {/* 路線(このイベントで形を編集できる路線以外は薄く) */}
          {mapState.activeLines.map(({ line, stationIds }) => {
            const geo = geometries.find(g => g.lineId === line.id)
            const pts = buildLinePoints(stationIds, stationMap, geo)
            return (
              <LineStroke key={line.id} runs={lineRuns(pts, st.scale)} color={line.color} style={st}
                opacity={editLineIds.size === 0 || editLineIds.has(line.id) ? 1 : 0.2} />
            )
          })}

          {/* All active stations */}
          <TransferMarks units={su.units} stationMap={stationMap} style={st} />
          {activeStations.map(s => {
            const transfer = su.isTransfer(s.id)
            return (
              <g key={s.id} style={{ pointerEvents: 'none' }}>
                {!transfer && <StationDot x={s.x} y={s.y} color={su.color(s.id) ?? '#334155'} style={st} suspended={s.suspended} />}
                {su.showsLabel(s.id) && (
                  <StationLabel x={s.x} y={s.y} name={s.name} reading={s.reading} transfer={transfer} style={st} shift={s.labelOffset} suspended={s.suspended} />
                )}
              </g>
            )
          })}

          {/* Clickable subsegments + waypoint handles */}
          {segments.map((seg, si) => {
            const fromPos = stationMap.get(seg.fromStationId)
            const toPos = stationMap.get(seg.toStationId)
            if (!fromPos || !toPos) return null

            return (
              <g key={`seg-${si}`}>
                {/* 当たり判定: 実際に描かれている線の形に沿わせる(駅を通る線は曲がるので、駅と駅を結ぶ直線とは一致しない) */}
                <path
                  d={segmentHitPath(seg)}
                  fill="none" stroke="transparent" strokeLinecap="round"
                  strokeWidth={Math.max(18 / panZoom.pxPerUnit, st.lineWidth + 10 * st.scale)}
                  style={{ cursor: 'copy' }}
                  onClick={e => handleSegmentClick(e, si)}
                />

                {seg.waypoints.map((wp, wi) => {
                  const prev = wi === 0 ? fromPos : seg.waypoints[wi - 1]
                  const next = wi === seg.waypoints.length - 1 ? toPos : seg.waypoints[wi + 1]
                  const isSelected = selectedWP?.segIdx === si && selectedWP?.wpIdx === wi
                  const tension = wp.tension ?? 1.0

                  return (
                    <g key={`wp-${wi}`}>
                      {/* 中間点から両隣の点への補助線 */}
                      <polyline
                        points={`${prev.x},${prev.y} ${wp.x},${wp.y} ${next.x},${next.y}`}
                        fill="none"
                        stroke="#475569" strokeWidth={Math.max(1 * st.scale, 1.2 / panZoom.pxPerUnit)} strokeDasharray={`${4 * st.scale} ${3 * st.scale}`} opacity={0.9}
                        style={{ pointerEvents: 'none' }}
                      />
                      <circle
                        cx={wp.x} cy={wp.y}
                        r={(isSelected ? 4 : wp.style ? 3.2 : 2.5) * st.scale}
                        // 水色 = 選択中 / 緑 = 通過点(廃止された駅の跡。線がここを通る) / 橙 = ここで路線タイプが変わる
                        fill={isSelected ? '#7DD3FC' : wp.pass ? '#10B981' : wp.style ? '#F59E0B' : '#000'}
                        stroke={isSelected ? '#000' : 'none'}
                        strokeWidth={isSelected ? 1.5 * st.scale : 0}
                        style={{ pointerEvents: 'none' }}
                      />
                      {/* 当たり判定(見た目より広い透明な円) */}
                      <circle
                        cx={wp.x} cy={wp.y} r={wpHitR}
                        fill="transparent"
                        style={{ cursor: dragState ? 'grabbing' : 'grab' }}
                        onPointerDown={e => handleWpPointerDown(e, si, wi)}
                        onDoubleClick={e => handleWpDoubleClick(e, si, wi)}
                      />
                      {!wp.pass && tension !== 1.0 && (
                        <text
                          x={wp.x} y={wp.y - 14 * st.scale}
                          textAnchor="middle" fontSize={10 * st.scale}
                          fill="#94A3B8" fontFamily="monospace"
                          style={{ pointerEvents: 'none' }}
                        >
                          {tension.toFixed(1)}
                        </text>
                      )}
                    </g>
                  )
                })}
              </g>
            )
          })}

          {/* 選択中の路線の駅: クリックで「この駅から先の線種」を設定する */}
          {segments.map((seg, si) => {
            const from = stationMap.get(seg.fromStationId)
            if (!from) return null
            const isSel = selectedSeg === si
            return (
              <g key={`segsel-${si}`}>
                {isSel && (
                  <circle cx={from.x} cy={from.y} r={st.transferR + 3 * st.scale}
                    fill="none" stroke="#F59E0B" strokeWidth={1.5 * st.scale} style={{ pointerEvents: 'none' }} />
                )}
                <circle
                  cx={from.x} cy={from.y} r={Math.max(12 / panZoom.pxPerUnit, st.transferR)}
                  fill="transparent" style={{ cursor: 'pointer' }}
                  onClick={e => {
                    e.stopPropagation()
                    if (panZoom.wasGesturing()) return
                    setSelectedWP(null)
                    setSelectedSeg(isSel ? null : si)
                  }}
                />
              </g>
            )
          })}
          {/* 動かせる駅: ドラッグで移動(クリックだけなら、その駅から先の路線タイプの設定) */}
          {onStationMove && activeStations.filter(s => movableStationIds?.includes(s.id)).map(s => (
            <circle
              key={`mv-${s.id}`}
              cx={s.x} cy={s.y} r={Math.max(12 / panZoom.pxPerUnit, st.transferR)}
              fill="transparent" style={{ cursor: dragStation === s.id ? 'grabbing' : 'grab' }}
              onPointerDown={e => handleStationPointerDown(e, s.id)}
              onClick={e => e.stopPropagation()}
            />
          ))}
          <SnapGuides guide={guide} scale={st.scale} />
        </svg>

        <SnapToggle on={snapOn} onChange={setSnapOn} />

        {panZoom.isTransformed && (
          <button
            onClick={panZoom.resetView}
            className="absolute top-2 right-2 text-xs bg-slate-800/90 hover:bg-slate-700 text-slate-200 border border-slate-600 px-2.5 py-1 rounded"
          >
            表示をリセット
          </button>
        )}
      </div>

      {/* ── Bottom bar ──────────────────────────────── */}
      <div className="shrink-0 bg-slate-900 border-t border-slate-700 px-4 py-3 flex flex-col gap-3">

        {/* 中間点の設定(未選択時もグレーアウトして高さを保ち、キャンバスが動かないようにする) */}
        {(() => {
          const active = !!(selectedWP && selectedWpData)
          const tension = selectedWpData?.tension ?? 1.0
          // 線種の設定対象: 選択中の中間点、または選択中の駅(その駅から先)
          const seg = selectedSeg !== null ? segments[selectedSeg] : undefined
          const styleTarget: 'wp' | 'seg' | null = active ? 'wp' : seg ? 'seg' : null
          const curStyle: LineStyleKind | undefined = active ? selectedWpData?.style : seg ? (seg.style ?? 'normal') : undefined
          const applyStyle = (v: LineStyleKind | undefined) => {
            if (styleTarget === 'wp' && selectedWP) setWpStyle(selectedWP.segIdx, selectedWP.wpIdx, v)
            else if (styleTarget === 'seg' && selectedSeg !== null && v) setSegStyle(selectedSeg, v)
          }
          const styleOptions: { value: LineStyleKind | undefined; label: string; wpOnly?: boolean }[] = [
            { value: undefined, label: '手前から継続', wpOnly: true },
            ...LINE_STYLE_KINDS.map(k => ({ value: k, label: LINE_STYLE_LABELS[k] })),
          ]
          const setTension = (v: number) => { if (selectedWP) handleTensionChange(selectedWP.segIdx, selectedWP.wpIdx, v) }
          return (
            <div className="bg-slate-800 border border-slate-600 rounded-lg px-4 py-3">
              {/* 線種(ここから先) */}
              <div className={`flex items-center gap-4 pb-2 mb-2 border-b border-slate-700 transition-opacity ${styleTarget ? '' : 'opacity-40'}`}>
                <div className="shrink-0 w-28">
                  <p className="text-xs text-slate-400 mb-0.5">ここから先の路線タイプ</p>
                  <p className="text-xs text-slate-500 truncate">
                    {styleTarget === 'wp' ? '選択中の中間点から'
                      : styleTarget === 'seg' && seg ? `${stationMap.get(seg.fromStationId)?.name ?? '駅'} から`
                      : '駅か中間点を選択'}
                  </p>
                </div>
                <div className="flex gap-2 flex-wrap">
                  {styleOptions.map(o => {
                    const enabled = !!styleTarget && !(o.wpOnly && styleTarget !== 'wp')
                    return (
                      <button
                        key={o.label}
                        disabled={!enabled}
                        onClick={() => applyStyle(o.value)}
                        className={`text-xs px-2.5 py-1 rounded transition-colors disabled:opacity-40
                          ${enabled && curStyle === o.value
                            ? 'bg-amber-600 text-white'
                            : 'bg-slate-700 text-slate-300 enabled:hover:bg-slate-600'}`}
                      >
                        {o.label}
                      </button>
                    )
                  })}
                </div>
              </div>
              <div className={`transition-opacity ${active ? '' : 'opacity-40'}`}>
              <div className="flex items-center gap-4">
                <div className="shrink-0 w-28">
                  <p className="text-xs text-slate-400 mb-0.5">曲がりの丸み</p>
                  <p className="text-xs text-slate-500">
                    {!active || !selectedWP ? '中間点を未選択'
                      : selectedWpData?.pass ? '通過点(丸みは使いません)'
                      : `区間 ${selectedWP.segIdx + 1} — WP ${selectedWP.wpIdx + 1}`}
                  </p>
                </div>
                <div className="flex-1 flex items-center gap-3">
                  <span className="text-xs text-slate-500 w-6">角</span>
                  <input
                    type="range" min="0" max="3" step="0.1"
                    value={tension}
                    disabled={!active}
                    onChange={e => setTension(parseFloat(e.target.value))}
                    className="flex-1 accent-cyan-400"
                  />
                  <span className="text-xs text-slate-500 w-10 whitespace-nowrap">大きい</span>
                  <span className="text-sm font-mono text-cyan-300 w-8 text-right">
                    {active ? tension.toFixed(1) : '–'}
                  </span>
                </div>
                <button
                  disabled={!active}
                  onClick={() => setTension(defaultTension)}
                  title={`デフォルト曲率 (${defaultTension.toFixed(1)}) に戻す`}
                  className="text-xs text-slate-400 enabled:hover:text-white shrink-0"
                >
                  リセット
                </button>
                <button
                  disabled={!active}
                  onClick={() => { if (selectedWP) deleteWaypoint(selectedWP.segIdx, selectedWP.wpIdx) }}
                  className="text-xs px-3 py-1.5 rounded bg-red-900/60 enabled:hover:bg-red-800 text-red-200 shrink-0"
                >
                  中間点を削除
                </button>
              </div>
              <div className="mt-2 flex gap-2 flex-wrap">
                {[0, 0.5, 1.0, 1.5, 2.0, 3.0].map(v => (
                  <button
                    key={v}
                    disabled={!active}
                    onClick={() => setTension(v)}
                    className={`text-xs px-2 py-0.5 rounded transition-colors
                      ${active && tension === v
                        ? 'bg-cyan-600 text-white'
                        : 'bg-slate-700 text-slate-300 enabled:hover:bg-slate-600'}`}
                  >
                    {v.toFixed(1)}
                  </button>
                ))}
              </div>
              </div>
            </div>
          )
        })()}

        {/* Operation hints + WP count */}
        <div className="flex items-center justify-between gap-4">
          <p className="text-xs text-slate-500 leading-relaxed">
            {segments.length === 0
              ? 'このイベントで新しくできる駅間はありません'
              : `路線上クリック: 曲がり点を追加　／　曲がり点クリック: 選択(丸み・路線タイプ・削除)　／　駅クリック: その駅から先の路線タイプ　／　ドラッグ: ${onStationMove ? '駅・曲がり点を移動' : '移動'}`}
          </p>
          <p className="text-xs text-slate-500 shrink-0">
            曲がり点: {segments.reduce((n, s) => n + s.waypoints.length, 0)}個
          </p>
        </div>
      </div>
    </div>
  )
}
