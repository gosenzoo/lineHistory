'use client'

import { useState, useRef } from 'react'
import type { Station, MapState, LineGeometry, CanvasExpansion, BackgroundImage } from '@/lib/types'
import { buildLinePoints, lineRuns, linePath, segmentPoints, nearestOnLine } from '@/lib/geometry'
import { usePanZoom } from '@/lib/usePanZoom'
import { getMapStyle } from '@/lib/mapStyle'
import { stationUnits } from '@/lib/stationGroups'
import { StationDot, StationLabel, LineStroke, TransferMarks } from '@/components/StationMarks'
import BackgroundImages from '@/components/BackgroundImages'
import { snapPoint, useSnapSetting, SNAP_RANGE_BASE, type SnapResult } from '@/lib/snap'
import { SnapToggle, SnapGuides } from './SnapOverlay'
import { NO_SELECT, capturePointer, leftElement } from '@/lib/pointer'

export interface PendingStation {
  id: string
  name: string
  reading?: string
  labelOffset?: { dx: number; dy: number }
  linkedTo?: string   // 同じ駅として扱う既存の駅(座標違いの乗換駅)
  transferPart?: string   // 乗換駅の中のまとまり(サブグループ)
  transferLook?: 'link'   // 古い形式の、乗換駅の見た目
  suspended?: boolean
  x: number
  y: number
}

// 同時に開業する乗換駅ひとつ: 置く路線と、その線の上の位置
export interface AlsoPlace {
  lineId: string
  x: number
  y: number
}

export type MapEditorMode = 'readonly' | 'multi-select' | 'single-select'

// 路線上の1区間(隣り合う2駅の間)
export interface SegmentRef {
  lineId: string
  fromStationId: string
  toStationId: string
}

interface Props {
  stations: Station[]
  pendingStations: PendingStation[]
  mapState: MapState
  geometries?: LineGeometry[]
  mode: MapEditorMode
  selectedIds: string[]
  // 点線のつなぎ始めになる既存駅(延伸の起点)。選択した駅の列の前につないで点線を引く
  previewFromId?: string
  onStationClick?: (id: string) => void
  // 駅から別の駅へドラッグして離したとき(押した駅 → 離した駅)
  onStationDrag?: (fromId: string, toId: string) => void
  // そのドラッグで選ばれる区間(ドラッグ中に、その区間を目立たせる)。選べなければ null
  stationDragSection?: (fromId: string, toId: string) => SegmentRef | null
  // その駅から始めるドラッグが、区間を選ぶ操作になるか(なるなら、動かせる駅でも移動より優先する)。省略時は、動かせない駅だけ
  stationDragFrom?: (id: string) => boolean
  // seg: 路線の途中(区間)をクリックして配置した場合、その区間
  // linkTo: 駅名を入れる代わりに既存の駅をクリックした場合、その駅(同じ駅として扱う)
  // also: 駅名の入力中に別の路線の線の上をクリックして指定した、その路線に同時に開業する乗換駅(路線ごとに1つ)
  onPlace?: (name: string, x: number, y: number, reading?: string, seg?: SegmentRef, linkTo?: string, also?: AlsoPlace[]) => void
  // 駅名の入力中に、別の路線の線の上をクリックして、その路線にも同時に駅(乗換駅)を開業できるようにする
  alsoPlace?: boolean
  // 置く駅が入る路線(区間をクリックして置いた場合は、その区間の路線が優先)。同時に開業する乗換駅は、これ以外の路線に置く
  placeLineId?: string
  // 駅名の入力中でないときに、別の路線の線の上をクリックしたとき(選択中の駅の乗換駅を、その路線に同時に開業する)。
  // 渡している間だけ、別の路線の線がクリックできる
  onAlsoPick?: (lineId: string, at: { x: number; y: number }) => void
  // 選択中の駅の路線(省略時は placeLineId)。onAlsoPick でクリックできるのは、これ以外の路線
  alsoPickLineId?: string
  // 新駅の配置中に既存の駅をクリックして「同じ駅」にできるようにする
  allowLink?: boolean
  // クリックできる区間を絞る(省略時はすべての路線の全区間)
  segmentFilter?: (seg: SegmentRef) => boolean
  // ドラッグで動かせる駅と、動かしたときの通知
  movableIds?: string[]
  onStationMove?: (id: string, x: number, y: number) => void
  // 区間をクリックしたときの動作: 'place' = その位置に新駅を配置 / 'select' = onSegmentClick を呼ぶ
  segmentMode?: 'place' | 'select'
  onSegmentClick?: (seg: SegmentRef, at: { x: number; y: number }) => void
  // 線の上に選んだ点(路線タイプ変更の区間の端など)。印を描く
  markPoints?: { x: number; y: number }[]
  // 駅を置く位置の補正(クリックした位置 → 実際に置く位置)。線の上に乗せるときなどに使う
  snapPlace?: (p: { x: number; y: number }) => { x: number; y: number }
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
  previewFromId,
  onStationClick,
  onStationDrag,
  stationDragSection,
  stationDragFrom,
  onPlace,
  alsoPlace = false,
  placeLineId,
  onAlsoPick,
  alsoPickLineId,
  segmentMode,
  onSegmentClick,
  markPoints,
  snapPlace,
  allowLink = false,
  segmentFilter,
  movableIds,
  onStationMove,
  highlightStationIds = [],
  highlightLineId,
  canvas,
  styleScale,
  backgrounds,
  hint,
}: Props) {
  // 駅・路線の見た目は描画画面と同じ
  const st = getMapStyle(styleScale)
  const svgRef = useRef<SVGSVGElement>(null)
  const [placingAt, setPlacingAt] = useState<{ x: number; y: number; name: string; reading: string; seg?: SegmentRef; also?: AlsoPlace[] } | null>(null)

  const stationMap = new Map([
    ...stations.map(s => [s.id, s] as const),
    ...pendingStations.map(s => [s.id, s] as const),
  ])

  function toSVGCoords(e: React.MouseEvent) {
    const svg = svgRef.current
    if (!svg) return { x: 0, y: 0 }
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
  const panZoom = usePanZoom(svgRef, { x: vbX, y: vbY, w: vbW, h: vbH }, {
    wheelPan: 'always', storeKey: 'admin',
    onGestureStart: () => { setDragId(null); linkFromRef.current = null; setLinkDrag(null) },   // 2本指操作が始まったら、駅のドラッグは取り消す
  })

  // ── 駅から駅へのドラッグ(区間をなぞる) ──
  // 押した駅(起点)と、そのときのポインタ位置(画面px)
  const linkFromRef = useRef<{ id: string; x: number; y: number; moved?: boolean } | null>(null)
  const [linkDrag, setLinkDrag] = useState<{ fromId: string; x: number; y: number; toId: string | null } | null>(null)   // ドラッグ中の、ポインタの位置(地図の座標)と、その下の駅
  // ドラッグの相手(終点)の駅: 位置 p に重なっている、区間を選べる駅(押した駅と同じ位置の駅は除く)
  function stationUnder(p: { x: number; y: number }, fromId: string): string | null {
    const from = stationMap.get(fromId)
    const reach = Math.max(12 / panZoom.pxPerUnit, st.transferR, 10 * st.scale)
    const cands = allDisplayStations
      .filter(o => !(from && o.x === from.x && o.y === from.y))
      .map(o => ({ id: o.id, d: Math.hypot(o.x - p.x, o.y - p.y) }))
      .filter(o => o.d <= reach)
      .sort((a, b) => a.d - b.d)
    if (!stationDragSection) return cands[0]?.id ?? null
    return cands.find(o => stationDragSection(fromId, o.id))?.id ?? null
  }

  // ── 駅のドラッグ移動 ──
  const [dragId, setDragId] = useState<string | null>(null)
  const dragStartRef = useRef({ x: 0, y: 0 })   // ドラッグ開始時のポインタ位置(画面px)
  const dragMovedRef = useRef(false)
  const dragEndAtRef = useRef(-1000)            // 最後にドラッグを終えた時刻(event.timeStamp)
  // 吸着: ドラッグ中の駅の x・y を、近くの駅・曲がり点の座標にそろえる
  const [snapOn, setSnapOn] = useSnapSetting()
  const [guide, setGuide] = useState<SnapResult | null>(null)
  // ドラッグの終わりに出るクリックは無視する
  const justDragged = (e: { timeStamp: number }) => e.timeStamp - dragEndAtRef.current < 300

  // 乗換駅は路線ごとに別の駅で、同じ位置に重なっている。重なった駅をクリックしたときは、
  // 選択中の路線の駅 → 選べる駅として目立たせている駅 → 選択済みの駅 の順に優先し、どれでもなければ一番上の駅にする
  // at: クリックした位置。選択中の路線の駅がその位置に重なっていれば、手前に別の路線の駅(少しずれた位置の乗換駅など)があっても、
  // 選択中の路線の駅を選ぶ
  function resolveStation(id: string, at?: { x: number; y: number }): string {
    const onLine = highlightLineId ? mapState.activeLines.find(al => al.line.id === highlightLineId)?.stationIds : undefined
    if (at && onLine && !onLine.includes(id)) {
      const reach = Math.max(12 / panZoom.pxPerUnit, st.transferR, 10 * st.scale)   // 駅の当たり判定と同じ大きさ
      const near = allDisplayStations
        .filter(o => onLine.includes(o.id))
        .map(o => ({ id: o.id, d: Math.hypot(o.x - at.x, o.y - at.y) }))
        .filter(o => o.d <= reach)
        .sort((a, b) => a.d - b.d)[0]
      if (near) return near.id
    }
    const hit = stationMap.get(id)
    if (!hit) return id
    const stack = allDisplayStations.filter(o => o.x === hit.x && o.y === hit.y).map(o => o.id)   // 地図に出ている駅だけ
    if (stack.length < 2) return id
    return stack.find(x => onLine?.includes(x))
      ?? stack.find(x => highlightStationIds?.includes(x))
      ?? stack.find(x => selectedIds?.includes(x))
      ?? id
  }

  function handleStationPointerDown(e: React.PointerEvent, top: string) {
    // 重なった駅では、動かせる駅のうち優先する駅をつかむ
    const pick = resolveStation(top)
    const id = movableIds?.includes(pick) ? pick : top
    if (panZoom.wasGesturing()) return
    const movable = !!onStationMove && !!movableIds?.includes(id)
    // 区間を選ぶドラッグの起点になる駅(動かせる駅でも、起点になれるなら区間を選ぶ)
    if (onStationDrag && mode !== 'readonly' && !placingAt && (stationDragFrom ? stationDragFrom(top) : !movable)) {
      e.preventDefault()   // 文字の選択など、ブラウザ標準のドラッグを始めさせない
      linkFromRef.current = { id: top, x: e.clientX, y: e.clientY }
      return
    }
    if (!movable) return
    e.stopPropagation()
    dragMovedRef.current = false
    dragStartRef.current = { x: e.clientX, y: e.clientY }
    setDragId(id)
  }

  function handleSVGPointerMove(e: React.PointerEvent) {
    const lf = linkFromRef.current
    if (lf) {
      // 少し動くまではドラッグ扱いにしない(クリックでの選択と区別する)
      if (!lf.moved) {
        if (Math.hypot(e.clientX - lf.x, e.clientY - lf.y) < 5) return
        lf.moved = true
        capturePointer(e)   // 駅や地図の外に出ても、ドラッグを続ける
      }
      const p = toSVGCoords(e)
      setLinkDrag({ fromId: lf.id, ...p, toId: stationUnder(p, lf.id) })
      return
    }
    if (!dragId || !onStationMove) return
    if (!dragMovedRef.current) {
      // 少し動くまではドラッグ扱いにしない(クリックでの選択と区別する)
      if (Math.hypot(e.clientX - dragStartRef.current.x, e.clientY - dragStartRef.current.y) < 5) return
      dragMovedRef.current = true
      capturePointer(e)
    }
    const p = toSVGCoords(e)
    if (!snapOn) { onStationMove(dragId, p.x, p.y); return }
    // 吸着の相手: ほかの駅と、表示中の路線の曲がり点。範囲は路線スケールに比例
    const candidates = [
      ...allDisplayStations.filter(st => st.id !== dragId),
      ...mapState.activeLines.flatMap(({ line, stationIds }) => {
        const segs = geometries.find(g => g.lineId === line.id)?.segments ?? []
        return stationIds.slice(0, -1).flatMap((from, i) =>
          segs.find(sg => sg.fromStationId === from && sg.toStationId === stationIds[i + 1])?.waypoints ?? [])
      }),
    ]
    const r = snapPoint(p, candidates, SNAP_RANGE_BASE * st.scale)
    setGuide(r.guideX !== undefined || r.guideY !== undefined ? r : null)
    onStationMove(dragId, r.x, r.y)
  }

  function handleSVGPointerUp(e: React.PointerEvent) {
    if (!leftElement(e)) return   // 地図の中にいるのに届いた pointerleave(Apple Pencil が駅から外れたとき)は無視する
    setGuide(null)
    const lf = linkFromRef.current
    linkFromRef.current = null
    if (lf?.moved) {
      setLinkDrag(null)
      dragEndAtRef.current = e.timeStamp   // このあとに出るクリックは無視する
      if (e.type !== 'pointerup') return
      const to = stationUnder(toSVGCoords(e), lf.id)   // 離した位置に重なっている駅
      if (to) onStationDrag?.(lf.id, to)
      return
    }
    if (!dragId) return
    if (dragMovedRef.current) dragEndAtRef.current = e.timeStamp
    setDragId(null)
  }
  const s = st.scale   // 操作用の印(選択マーカー・点線など)もスケールに合わせる

  function handleSVGClick(e: React.MouseEvent<SVGSVGElement>) {
    if (mode === 'readonly' || !onPlace) return
    if (panZoom.wasGesturing() || justDragged(e)) return
    const raw = toSVGCoords(e)
    const coords = snapPlace ? snapPlace(raw) : raw
    setPlacingAt({ ...coords, name: '', reading: '' })
  }

  function handleSegmentClick(e: React.MouseEvent, seg: SegmentRef) {
    e.stopPropagation()
    if (panZoom.wasGesturing() || justDragged(e)) return
    if (segmentMode === 'place' && onPlace) setPlacingAt({ ...toSVGCoords(e), name: '', reading: '', seg })
    else if (segmentMode === 'select') onSegmentClick?.(seg, toSVGCoords(e))
  }

  // 駅名の入力中に、別の路線の線の上をクリック: その路線の線の上に、同時に開業する乗換駅を置く(路線ごとに1つ。置き直せる)
  const rootOfLine = (lineId: string) => mapState.activeLines.find(al => al.line.id === lineId)?.line.parentLineId ?? lineId
  const placeRoot = placingAt ? (placingAt.seg?.lineId ?? placeLineId) : undefined
  const canAlso = (lineId: string) => (placingAt
    ? alsoPlace && (!placeRoot || rootOfLine(lineId) !== rootOfLine(placeRoot))
    : !!onAlsoPick && mode !== 'readonly' && (!(alsoPickLineId ?? placeLineId) || rootOfLine(lineId) !== rootOfLine((alsoPickLineId ?? placeLineId)!)))
  function handleAlsoClick(e: React.MouseEvent, lineId: string) {
    e.stopPropagation()
    if (panZoom.wasGesturing() || justDragged(e)) return
    const al = mapState.activeLines.find(a => a.line.id === lineId)
    if (!al) return
    const pts = buildLinePoints(al.stationIds, stationMap, geometries.find(g => g.lineId === lineId))
    const at = nearestOnLine(pts, toSVGCoords(e), st.scale)
    if (!placingAt) { onAlsoPick?.(lineId, at); return }
    const root = rootOfLine(lineId)
    setPlacingAt(p => (p ? { ...p, also: [...(p.also ?? []).filter(a => rootOfLine(a.lineId) !== root), { lineId, x: at.x, y: at.y }] } : null))
  }

  function handleStationClick(e: React.MouseEvent, top: string) {
    e.stopPropagation()
    if (mode === 'readonly') return
    if (panZoom.wasGesturing() || justDragged(e)) return
    const id = resolveStation(top, toSVGCoords(e))
    // 新駅の配置中に既存の駅をクリック → 置こうとしている駅を、その駅と同じ駅として扱う
    const target = stations.find(st => st.id === id)
    if (placingAt && allowLink && onPlace && target) {
      onPlace(target.name, placingAt.x, placingAt.y, target.reading, placingAt.seg, id, placingAt.also)
      setPlacingAt(null)
      return
    }
    onStationClick?.(id)
  }

  function commitPlace() {
    if (!placingAt || !placingAt.name.trim()) return
    onPlace?.(placingAt.name.trim(), placingAt.x, placingAt.y, placingAt.reading.trim() || undefined, placingAt.seg, undefined, placingAt.also)
    setPlacingAt(null)
  }

  const allDisplayStations = [
    ...stations.filter(s => mapState.activeStationIds.has(s.id) || highlightStationIds.includes(s.id)),
    ...pendingStations,
  ]
  // 乗換駅のまとまり(座標違いの乗換駅を含む)
  const su = stationUnits([...stations, ...pendingStations], mapState.activeLines)

  return (
    <div className="h-full relative">
        <svg
          ref={svgRef}
          viewBox={panZoom.viewBox}
          className="w-full h-full"
          style={{ background: '#0f172a', cursor: mode !== 'readonly' && onPlace ? 'crosshair' : 'default', display: 'block', ...NO_SELECT, touchAction: 'none' }}
          onClick={handleSVGClick}
          onPointerMove={handleSVGPointerMove}
          onPointerUp={handleSVGPointerUp}
          onPointerCancel={handleSVGPointerUp}
          onPointerLeave={handleSVGPointerUp}
        >
          {/* キャンバス描画範囲 */}
          <rect x={vbX} y={vbY} width={vbW} height={vbH} fill="#ffffff" />
          <BackgroundImages images={backgrounds} />

          {/* Active lines */}
          {mapState.activeLines.map(({ line, stationIds }) => {
            const geo = geometries.find(g => g.lineId === line.id)
            const isHL = !highlightLineId || line.id === highlightLineId
            return (
              <LineStroke key={line.id} runs={lineRuns(buildLinePoints(stationIds, stationMap, geo), st.scale)}
                color={line.color} style={st} opacity={isHL ? 1 : 0.2} />
            )
          })}

          {/* 区間の当たり判定(透明な太い線)。路線の途中をクリックして駅を置く・路線を選ぶ */}
          {segmentMode && mapState.activeLines.map(({ line, stationIds }) => {
            const geo = geometries.find(g => g.lineId === line.id)
            return stationIds.slice(0, -1).map((fromStationId, i) => {
              const toStationId = stationIds[i + 1]
              if (segmentFilter && !segmentFilter({ lineId: line.id, fromStationId, toStationId })) return null
              return (
                <path key={`${line.id}-${i}`}
                  d={linePath(segmentPoints(stationIds, stationMap, geo, i), st.scale)}
                  fill="none" stroke="transparent"
                  strokeWidth={Math.max(18 / panZoom.pxPerUnit, st.lineWidth + 6 * s)}
                  strokeLinecap="round"
                  style={{ cursor: segmentMode === 'place' ? 'copy' : 'pointer' }}
                  onClick={e => handleSegmentClick(e, { lineId: line.id, fromStationId, toStationId })}
                />
              )
            })
          })}

          {/* 駅名の入力中: 別の路線の線の当たり判定(クリックで、その路線に乗換駅を同時に開業) */}
          {mapState.activeLines.filter(al => canAlso(al.line.id)).map(({ line, stationIds }) => {
            const geo = geometries.find(g => g.lineId === line.id)
            return stationIds.slice(0, -1).map((_, i) => (
              <path key={`also-${line.id}-${i}`}
                d={linePath(segmentPoints(stationIds, stationMap, geo, i), st.scale)}
                fill="none" stroke="transparent"
                strokeWidth={Math.max(18 / panZoom.pxPerUnit, st.lineWidth + 6 * s)}
                strokeLinecap="round" style={{ cursor: 'copy' }}
                onClick={e => handleAlsoClick(e, line.id)}
              />
            ))
          })}

          {/* Selected station path preview (straight lines as placeholder) */}
          {(previewFromId ? [previewFromId, ...selectedIds] : selectedIds).length > 1 && (
            <polyline
              points={(previewFromId ? [previewFromId, ...selectedIds] : selectedIds)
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

          {/* 線の上に選んだ点 */}
          {markPoints?.map((p, i) => (
            <circle key={i} cx={p.x} cy={p.y} r={st.lineWidth * 0.75} fill="white" stroke="#2563eb" strokeWidth={st.lineWidth * 0.3}
              style={{ pointerEvents: 'none' }} />
          ))}

          {/* 乗換駅のアイコン */}
          <TransferMarks units={su.units} stationMap={stationMap} style={st} />

          {/* Stations */}
          {allDisplayStations.map(station => {
            const isPending = pendingStations.some(p => p.id === station.id)
            const selIdx = selectedIds.indexOf(station.id)
            const isSelected = selIdx !== -1
            const isHighlighted = highlightStationIds.includes(station.id)

            const special = isPending || isSelected || isHighlighted
            const transfer = su.isTransfer(station.id)
            const labelOffset = special ? st.labelOffsetSingle : undefined
            const fill = isPending ? '#FBBF24' : isSelected ? '#3B82F6' : isHighlighted ? '#A78BFA' : 'white'

            return (
              <g
                key={station.id}
                onClick={e => handleStationClick(e, station.id)}
                onPointerDown={e => handleStationPointerDown(e, station.id)}
                style={{ cursor: movableIds?.includes(station.id) && onStationMove
                  ? (dragId === station.id ? 'grabbing' : 'grab')
                  : mode !== 'readonly' ? 'pointer' : 'default' }}
              >
                <circle cx={station.x} cy={station.y} r={Math.max(12 / panZoom.pxPerUnit, st.transferR, 10 * s)} fill="transparent" />
                {special
                  // 状態を表す色の印。大きさは、実際に描画される駅と同じ
                  ? <circle cx={station.x} cy={station.y} r={st.stationR - st.stationStroke / 2} fill={fill} stroke="#334155" strokeWidth={st.stationStroke} />
                  : !transfer && <StationDot x={station.x} y={station.y} color={su.color(station.id) ?? '#334155'} style={st} suspended={station.suspended} />}
                {isSelected && (
                  // 選んだ順番(駅の印の右に出す)
                  <text x={station.x + st.stationR + 1.5 * s} y={station.y + 2.6 * s} fontSize={7.5 * s} fill="#1D4ED8" fontWeight="bold"
                    style={{ pointerEvents: 'none', paintOrder: 'stroke', stroke: 'white', strokeWidth: 2 * s, strokeLinejoin: 'round' }}>
                    {selIdx + 1}
                  </text>
                )}
                {(special || su.showsLabel(station.id)) && (
                  <StationLabel x={station.x} y={station.y} name={station.name} reading={station.reading}
                    shift={special ? undefined : station.labelOffset}
                    transfer={transfer} style={st} offset={labelOffset} color={isPending ? '#B45309' : undefined} suspended={station.suspended} />
                )}
              </g>
            )
          })}

          {/* 駅から駅へのドラッグ中の線 */}
          {linkDrag && (() => {
            const from = stationMap.get(linkDrag.fromId)
            if (!from) return null
            // 駅の上にいるあいだは、選ばれる区間を線に沿って目立たせる。それ以外は、押した駅からポインタまで線を引く
            const sec = linkDrag.toId ? stationDragSection?.(linkDrag.fromId, linkDrag.toId) : null
            const al = sec && mapState.activeLines.find(a => a.line.id === sec.lineId)
            const i = al ? al.stationIds.indexOf(sec!.fromStationId) : -1, j = al ? al.stationIds.indexOf(sec!.toStationId) : -1
            if (al && i !== -1 && j !== -1) {
              const geo = geometries.find(g => g.lineId === al.line.id)
              const ks = Array.from({ length: Math.abs(j - i) }, (_, k) => Math.min(i, j) + k)
              return (
                <g style={{ pointerEvents: 'none' }}>
                  {[{ c: 'white', w: st.lineWidth + 5 * s }, { c: '#d946ef', w: st.lineWidth + 2 * s }].map(({ c, w }) => ks.map(k => (
                    <path key={`${c}-${k}`} d={linePath(segmentPoints(al.stationIds, stationMap, geo, k), st.scale)}
                      fill="none" stroke={c} strokeWidth={w} strokeLinecap="round" />
                  )))}
                </g>
              )
            }
            const w = Math.max(st.lineWidth * 0.7, 3 * s)
            return (
              <g style={{ pointerEvents: 'none' }}>
                <line x1={from.x} y1={from.y} x2={linkDrag.x} y2={linkDrag.y} stroke="white" strokeWidth={w + 3 * s} strokeLinecap="round" />
                <line x1={from.x} y1={from.y} x2={linkDrag.x} y2={linkDrag.y} stroke="#d946ef" strokeWidth={w}
                  strokeDasharray={`${w * 2} ${w * 1.6}`} strokeLinecap="round" />
              </g>
            )
          })()}

          {placingAt && (placingAt.also ?? []).map(a => (
            <g key={a.lineId} style={{ pointerEvents: 'none' }}>
              <line x1={placingAt.x} y1={placingAt.y} x2={a.x} y2={a.y} stroke="#F59E0B" strokeWidth={2 * s} strokeDasharray={`${4 * s} ${3 * s}`} />
              <circle cx={a.x} cy={a.y} r={st.stationR - st.stationStroke / 2} fill="#FDE68A" stroke="#F59E0B" strokeWidth={st.stationStroke} />
            </g>
          ))}
          {placingAt && (
            <circle cx={placingAt.x} cy={placingAt.y} r={st.stationR - st.stationStroke / 2} fill="#FBBF24" stroke="#F59E0B" strokeWidth={st.stationStroke} style={{ pointerEvents: 'none' }} />
          )}

          <SnapGuides guide={guide} scale={s} />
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

        {onStationMove && (movableIds?.length ?? 0) > 0 && <SnapToggle on={snapOn} onChange={setSnapOn} />}

        {hint && (
          <div className="absolute top-2 left-2 bg-slate-800/80 text-slate-300 text-xs px-2 py-1 rounded pointer-events-none">
            {hint}
          </div>
        )}

      {placingAt && (
        <div className="absolute bottom-4 left-1/2 -translate-x-1/2 w-[min(28rem,90%)] flex gap-2 items-center bg-slate-800 rounded-lg px-3 py-2 border border-yellow-500/50 shadow-lg">
          {(allowLink || alsoPlace) && (
            <span className="absolute bottom-full mb-1 left-0 text-xs text-slate-300 bg-slate-800/90 px-2 py-0.5 rounded">
              {allowLink && '他路線の駅をクリック: その駅と同じ駅(乗換駅)として扱います'}
              {allowLink && alsoPlace && ' ／ '}
              {alsoPlace && '他路線の線の上をクリック: その路線にも乗換駅を同時に開業します'}
              {(placingAt.also?.length ?? 0) > 0 && (
                <>
                  <span className="text-amber-300">（同時に開業: {placingAt.also!.map(a => mapState.activeLines.find(al => al.line.id === a.lineId)?.line.name ?? '').join('・')}）</span>
                  <button type="button" onClick={() => setPlacingAt(p => (p ? { ...p, also: undefined } : null))} className="ml-1 underline text-slate-300 hover:text-white">取り消す</button>
                </>
              )}
            </span>
          )}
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
          <input
            className="w-32 bg-slate-700 text-white text-sm rounded px-2 py-1 outline-none border border-slate-600 focus:border-blue-400"
            value={placingAt.reading}
            onChange={e => setPlacingAt(p => p ? { ...p, reading: e.target.value } : null)}
            onKeyDown={e => {
              if (e.key === 'Enter') commitPlace()
              if (e.key === 'Escape') setPlacingAt(null)
            }}
            placeholder="読み(任意)"
          />
          <button onClick={commitPlace} className="text-xs bg-yellow-600 hover:bg-yellow-500 text-white px-2 py-1 rounded">追加</button>
          <button onClick={() => setPlacingAt(null)} className="text-xs text-slate-400 hover:text-white px-1">✕</button>
        </div>
      )}
    </div>
  )
}
