'use client'

import { useState } from 'react'
import { createPortal } from 'react-dom'
import type { RailwayData, RailwayEvent, Station, Line, Takeover, LineSegmentGeometry, LineStyleKind, StationOpenItem, StationOp, CameraMode } from '@/lib/types'
import { LINE_STYLE_KINDS, LINE_STYLE_LABELS } from '@/lib/types'
import { computeMapState, stationsAt, geometriesAt, ownLineId, newPairsBetween, badgesAt } from '@/lib/engine'
import { cameraOf, canFollow } from '@/lib/camera'
import MapEditor, { type SegmentRef, type AlsoPlace } from './MapEditor'
import ShapeEditor, { type EditSegment } from './ShapeEditor'
import StationLabelEditor from './StationLabelEditor'
import { makeGroupKey, syncLinkedNames, partOf, inheritPart, transferMembers } from '@/lib/stationGroups'
import { splitSegment, mergeSegments } from '@/lib/geometryEdit'
import { buildLinePoints, nearestOnLine, locateOnLine } from '@/lib/geometry'
import StationChangeRows, { type ChangeRow, itemToRow, rowsToItems, rowIsEmpty } from './StationChangeRows'
import { sectionOf, loopChoices, isLoop, rotateForWrap } from '@/lib/section'
import { stationOpenItems, withOpenItems, withChangeItems, eventOpens, eventChanges, eventCloses, isLineEvent } from '@/lib/stationOps'
import { getMapStyle } from '@/lib/mapStyle'
import { pruneOrphans, replaceStationOnLine } from '@/lib/cleanup'
import { legendEntriesAt } from '@/lib/legend'
import { LineBadge } from '@/components/Legend'

const TYPE_LABELS: Record<RailwayEvent['type'], string> = {
  line_open:       '路線開業',
  station_open:    '駅開業',
  line_extend:     '路線延伸',
  line_close:      '廃線',
  station_close:   '廃駅',
  section_close:   '区間廃止',
  station_change:  '駅の変更',
  line_style_change: '路線タイプ変更',
  section_replace: '区間改編',
  line_repaint:    '路線の塗り替え',
  line_rename:     '路線名変更',
}

const TYPE_BADGE: Record<RailwayEvent['type'], string> = {
  line_open:       'bg-green-800 text-green-200',
  station_open:    'bg-teal-800 text-teal-200',
  line_extend:     'bg-blue-800 text-blue-200',
  line_close:      'bg-red-900 text-red-200',
  station_close:   'bg-orange-900 text-orange-200',
  section_close:   'bg-red-900 text-red-200',
  station_change:  'bg-sky-900 text-sky-200',
  line_style_change: 'bg-amber-900 text-amber-200',
  section_replace: 'bg-purple-800 text-purple-200',
  line_repaint:    'bg-fuchsia-900 text-fuchsia-200',
  line_rename:     'bg-indigo-900 text-indigo-200',
}

function genId() {
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

// ── tiny UI parts ─────────────────────────────────────────────────────────────

function Label({ children }: { children: React.ReactNode }) {
  return <label className="block text-xs text-slate-400 mb-1">{children}</label>
}

function ToggleGroup<T extends string>({
  value, onChange, options,
}: {
  value: T
  onChange: (v: T) => void
  options: { value: T; label: string }[]
}) {
  return (
    <div className="flex gap-2">
      {options.map(o => (
        <button
          key={o.value}
          onClick={() => onChange(o.value)}
          className={`flex-1 text-sm py-1.5 rounded transition-colors
            ${value === o.value ? 'bg-blue-600 text-white' : 'bg-slate-700 text-slate-300 hover:bg-slate-600'}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

// ── component ─────────────────────────────────────────────────────────────────

interface Props {
  event: RailwayEvent
  data: RailwayData
  onSave: (data: RailwayData) => void
  onCancel: () => void
  mapHost: HTMLElement | null   // 地図を描く先(右側のキャンバス領域)
  defaultTension: number        // 曲がり点を追加したときの丸みの初期値
}

export default function EventEditor({ event, data, onSave, onCancel, mapHost, defaultTension }: Props) {
  const [date, setDate]           = useState(event.date)
  const [label, setLabel]         = useState(event.label)
  // line_open / line_extend: 別の路線から置き換える(なぞって塗り替える)区間。この編集で足した分を含む
  const [takeovers, setTakeovers] = useState<Takeover[]>(event.type === 'line_open' || event.type === 'line_extend' ? event.takeovers ?? [] : [])
  const [addedLines, setAddedLines] = useState<Line[]>([])       // 区間を置き換えて2つに分かれた元の路線の、後ろ側の線
  // 置き換えをやめて要らなくなった線(分かれてできた後ろ側の線 tail は、元の路線 src に戻る)
  const [droppedTails, setDroppedTails] = useState<{ tail: string; src: string }[]>([])
  const allLines = [...data.lines, ...addedLines]
  const evTakeovers = takeovers.length > 0 ? takeovers : undefined

  // このイベントが起きる直前の路線図(同じ日に先に起きたイベントは反映する)
  const stateBefore = () => computeMapState(data.stations, allLines, data.events, event.date, event.orderIndex - 1)

  // section_close: 消去アニメーションを始める側
  const [eraseFrom, setEraseFrom] = useState<'start' | 'end'>(event.type === 'section_close' ? event.eraseFrom ?? 'end' : 'end')
  // 路線タイプ変更: 塗り替えアニメーションを始める側
  const [styleAnimFrom, setStyleAnimFrom] = useState<'start' | 'end'>(event.type === 'line_style_change' ? event.animFrom ?? 'start' : 'start')
  // 駅名は、このイベントの時点のもの(それまでの改称を反映)を出す。このイベントで廃止される駅は、直前の駅名
  const datedNames = new Map([
    ...stationsAt(data.stations, data.events, event.date, event.orderIndex - 1),
    ...stationsAt(data.stations, data.events, event.date, event.orderIndex),
  ].map(st => [st.id, st.name]))
  const nameAt = (id: string | undefined): string | undefined => (id === undefined ? undefined : datedNames.get(id))
  const stName = (id: string) => nameAt(id) ?? ''

  // line_open / line_extend: 駅の追加・削除・移動(保存するまでの編集内容)
  const [stIds, setStIds] = useState<string[]>(event.type === 'line_open' || event.type === 'line_extend' ? event.stationIds : [])
  // 休止駅として開業する駅
  const [susIds, setSusIds] = useState<string[]>(event.type === 'line_open' || event.type === 'line_extend' ? event.suspendedStationIds ?? [] : [])
  const suspendedStationIds = (() => { const l = susIds.filter(id => stIds.includes(id)); return l.length > 0 ? l : undefined })()
  const [addedStations, setAddedStations] = useState<Station[]>([])                       // この編集で新しく置いた駅
  const [patches, setPatches] = useState<Record<string, Partial<Station>>>({})           // 駅への変更(位置・同じ駅の設定など)
  const [replacements, setReplacements] = useState<{ oldId: string; newId: string }[]>([]) // 分離で付け替えた駅(元 → 新)
  const [linkingId, setLinkingId] = useState<string | null>(null)                         // 「別座標の乗換駅にする」相手を選んでいる駅
  const [selSt, setSelSt] = useState<string | null>(null)                                 // 選択中の駅
  // このイベントで新しくできる駅間の形(曲がり点)と路線タイプ
  const [segs, setSegs] = useState<LineSegmentGeometry[]>(event.segments ?? [])
  // 右の地図で編集するもの: main = 路線設定(駅・路線の作成・削除・編集、塗り替える区間の選択) /
  // shape = 形状設定(このイベントでできる駅の位置と、駅間の形・路線タイプ) / move = 既存編集(前からある線・駅の移動。全路線)
  const [mapMode, setMapMode] = useState<'main' | 'shape' | 'move'>('main')
  const shapeMode = mapMode === 'shape', moveMode = mapMode === 'move'
  const [selOpen, setSelOpen] = useState<string | null>(null)   // 駅開業・路線タイプ変更: 地図で選んだ、このイベントで開業する駅
  // このイベントで動かす駅の移動先と、形を変える前からある駅間
  const [moves, setMoves] = useState<Record<string, { x: number; y: number }>>(event.stationMoves ?? {})
  const [moveSegs, setMoveSegs] = useState<LineSegmentGeometry[]>(event.moveSegments ?? [])
  const [moveLineId, setMoveLineId] = useState('')   // 線・駅の移動で操作する路線('' = すべて)
  const stationMoves = Object.keys(moves).length > 0 ? moves : undefined
  // 再生時のカメラ(追跡 / 全体)
  const [camera, setCamera] = useState<CameraMode>(cameraOf(event))
  // このイベントが終わった時点の凡例の並び順(大元の路線の ID)。未指定 = 前のイベントの順番のまま
  const [legendOrder, setLegendOrder] = useState<string[] | undefined>(event.legendOrder)
  // このイベントで決める駅名の位置(駅ID → ずらし量)と、右の地図で駅名の位置を編集するモード
  const [labelOffs, setLabelOffs] = useState<Record<string, { dx: number; dy: number }>>(event.labelOffsets ?? {})
  const [labelMode, setLabelMode] = useState(false)
  const [labelSel, setLabelSel] = useState<string | null>(null)
  const labelOffsets = Object.keys(labelOffs).length > 0 ? labelOffs : undefined
  // このイベントで決める路線記号の位置(「路線ID|start」「路線ID|end」→ ずらし量)
  const [badgeOffs, setBadgeOffs] = useState<Record<string, { dx: number; dy: number }>>(event.badgeOffsets ?? {})
  const badgeOffsets = Object.keys(badgeOffs).length > 0 ? badgeOffs : undefined
  // このイベントで決める路線記号の表示・非表示
  const [badgeVis, setBadgeVis] = useState<Record<string, boolean>>(event.badgeShown ?? {})
  const badgeShown = Object.keys(badgeVis).length > 0 ? badgeVis : undefined

  // このイベントで開業する駅(駅開業イベントの各駅。路線のイベントでは、同時に開業する駅)
  const [opens, setOpens] = useState<StationOpenItem[]>(() => eventOpens(event))
  // 駅の変更(駅の変更イベントの各駅。路線のイベントでは、同時に行う駅の変更・廃止)
  const [rows, setRows] = useState<ChangeRow[]>(() => [
    ...eventChanges(event).map(itemToRow),
    ...(isLineEvent(event) ? eventCloses(event).map(c => ({ stationId: c.stationId, newName: '', newReading: '', newState: '' as const, close: true })) : []),
  ])
  // 編集中の駅の開業・変更を、イベントに反映する
  function applyStationParts(e: RailwayEvent): RailwayEvent {
    if (e.type === 'station_open') return opens.length > 0 ? withOpenItems(e, opens) : e
    if (e.type === 'station_change') { const items = rowsToItems(rows); return items.length > 0 ? withChangeItems(e, items) : e }
    if (!isLineEvent(e)) return e
    const ops: StationOp[] = [
      // (別の路線に同時に開業する乗換駅は、開業する路線も持たせる)
      ...opens.map(o => ({ op: 'open' as const, stationId: o.stationId, afterStationId: o.afterStationId, ...(o.suspended ? { suspended: true } : {}), ...(o.lineId !== e.lineId ? { lineId: o.lineId } : {}) })),
      ...rows.filter(r => r.close).map(r => ({ op: 'close' as const, stationId: r.stationId })),
      ...rowsToItems(rows).map(it => ({ op: 'change' as const, ...it })),
    ]
    return { ...e, stationOps: ops.length > 0 ? ops : undefined }
  }
  // line_style_change: 新しい路線タイプ
  // 環状線の駅から駅へドラッグした: どちら周りの区間をなぞるかを尋ねている(ドラッグの両端の駅)
  const [takeAsk, setTakeAsk] = useState<{ fromId: string; toId: string } | null>(null)
  const [lineStyle, setLineStyle]   = useState<LineStyleKind>(event.type === 'line_style_change' ? event.style : 'normal')
  // 環状線: どちら周りの区間か(true = 並びの継ぎ目をまたぐ側)
  const [styleWrap, setStyleWrap] = useState(event.type === 'line_style_change' && !!event.wrap)
  // 路線タイプを変える区間の指定(編集中の内容)
  const styleSpec = event.type === 'line_style_change'
    ? { fromStationId: event.fromStationId, toStationId: event.toStationId, fromPoint: event.fromPoint, toPoint: event.toPoint, wrap: styleWrap || undefined }
    : { fromStationId: '', toStationId: '' }
  // このイベントの直前の駅名(それまでの駅名変更を反映)
  const stationsBefore = stationsAt(data.stations, data.events, event.date, event.orderIndex - 1)

  // line_open: animation direction (stored in LineGeometry)
  const lineGeo   = event.type === 'line_open' ? data.geometries.find(g => g.lineId === event.lineId) : null
  const [animDir, setAnimDir] = useState<'start' | 'end'>(lineGeo?.animDirection ?? 'start')

  const loStationIds   = event.type === 'line_open' ? event.stationIds : []
  const startStName    = nameAt(loStationIds[0]) ?? '始点'
  const endStName      = nameAt(loStationIds[loStationIds.length - 1]) ?? '終点'

  // line_extend: extension direction + anim from
  const [extDir, setExtDir] = useState<'start' | 'end'>(
    event.type === 'line_extend' ? event.direction : 'end'
  )
  const extGeo = event.type === 'line_extend' ? data.geometries.find(g => g.lineId === event.lineId) : null
  const [extAnimFrom, setExtAnimFrom] = useState<'junction' | 'tip'>(extGeo?.extAnimFrom ?? 'junction')

  // line_close: anim direction
  const clGeo = event.type === 'line_close' ? data.geometries.find(g => g.lineId === event.lineId) : null
  const [closeAnimDir, setCloseAnimDir] = useState<'start' | 'end'>(clGeo?.closeAnimDirection ?? 'end')

  // station names for extend anim UI (use event's own date as preview basis)
  const extLineStationIds = event.type === 'line_extend'
    ? (() => {
        const ms = stateBefore()
        return ms.activeLines.find(al => al.line.id === event.lineId)?.stationIds ?? []
      })()
    : []
  const junctionStName = event.type === 'line_extend'
    ? nameAt(extDir === 'end'
        ? extLineStationIds[extLineStationIds.length - 1]
        : extLineStationIds[0]) ?? '接続点'
    : ''
  const tipStName = event.type === 'line_extend'
    ? nameAt(event.stationIds[extDir === 'end' ? event.stationIds.length - 1 : 0]) ?? '新端駅'
    : ''

  // station names for close anim UI
  const clLineStationIds = event.type === 'line_close'
    ? (() => {
        const ms = stateBefore()
        return ms.activeLines.find(al => al.line.id === event.lineId)?.stationIds ?? []
      })()
    : []
  const clStartStName = nameAt(clLineStationIds[0]) ?? '始点'
  const clEndStName   = nameAt(clLineStationIds[clLineStationIds.length - 1]) ?? '終点'

  function handleSave() {
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      alert('日付を正しく入力してください')
      return
    }

    // このイベントで新しくできる駅間のものだけを残す(駅の出し入れで無くなった駅間の形は捨てる)
    const keptSegs = segs.filter(s => newPairs.some(p =>
      p.lineId === (s.lineId ?? ownLine) && p.fromStationId === s.fromStationId && p.toStationId === s.toStationId))
    const segments = keptSegs.length > 0 ? keptSegs : undefined
    // 形を変える駅間は、このイベントの前からある駅間のものだけを残す
    const keptMoveSegs = moveSegs.filter(sg => beforePairKeys.has(pairKey(sg.lineId ?? '', sg.fromStationId, sg.toStationId)))

    // このイベントでできる駅の駅名は空にできない
    if (arisingIds.some(id => !pvStations.find(s => s.id === id)?.name.trim())) { alert('駅名を入力してください'); return }

    // 日付を変えたら、その日のイベントの最後に入れる(同じ日の中での順番は、イベント一覧で並べ替える)
    const orderIndex = date === event.date
      ? event.orderIndex
      : Math.max(-1, ...data.events.filter(e => e.id !== event.id && e.date === date).map(e => e.orderIndex)) + 1

    let updatedEvent: RailwayEvent
    switch (event.type) {
      case 'line_open':
        if (stIds.length < 2) { alert('路線の駅は2つ以上必要です'); return }
        updatedEvent = { ...event, date, orderIndex, label, segments, stationIds: stIds, suspendedStationIds, takeovers: evTakeovers }
        break
      case 'station_open':
        updatedEvent = { ...event, date, orderIndex, label, segments }
        break
      case 'line_extend':
        if (stIds.length < 1) { alert('延伸する駅は1つ以上必要です'); return }
        updatedEvent = { ...event, date, orderIndex, label, segments, direction: extDir, stationIds: stIds, suspendedStationIds, takeovers: evTakeovers }
        break
      case 'section_close':
        updatedEvent = { ...event, date, orderIndex, label, segments, eraseFrom }
        break
      case 'station_change':
        if (rows.length === 0) { alert('変更する駅が1つ以上必要です'); return }
        if (rows.some(rowIsEmpty)) { alert('各駅について、変更後の駅名・駅の状態・乗換駅のまとまりのどれかを指定してください'); return }
        updatedEvent = { ...event, date, orderIndex, label }
        break
      case 'line_style_change':
        updatedEvent = { ...event, date, orderIndex, label, style: lineStyle, wrap: styleWrap || undefined, animFrom: styleAnimFrom === 'end' ? 'end' : undefined }
        break
      default:
        updatedEvent = { ...event, date, orderIndex, label, segments }
    }

    updatedEvent = {
      ...applyStationParts(updatedEvent), labelOffsets, badgeOffsets, badgeShown, stationMoves, legendOrder,
      moveSegments: keptMoveSegs.length > 0 ? keptMoveSegs : undefined,
      // 既定(追跡できるイベントは追跡)と同じなら持たない
      camera: canFollow(event) && camera === 'overview' ? 'overview' : undefined,
    }

    let newEvents = data.events
      .map(e => e.id === event.id ? updatedEvent : e)
      .sort((a, b) => {
        const d = a.date.localeCompare(b.date)
        return d !== 0 ? d : a.orderIndex - b.orderIndex
      })
    // 分離で駅を付け替えた場合、この路線の後のイベント(延伸・区間廃止など)も新しい駅を指すようにする
    for (const r of replacements) newEvents = replaceStationOnLine(newEvents, editLineId, r.oldId, r.newId, event.id)
    // 置き換えをやめて元の路線に戻った線を指す、ほかのイベントは、元の路線を指すようにする
    if (droppedTails.length > 0) {
      const relink = (v: unknown, key = ''): unknown => {
        if (typeof v === 'string') return /ineId$/.test(key) ? droppedTails.find(d => d.tail === v)?.src ?? v : v
        if (Array.isArray(v)) return v.map(x => relink(x, key))
        if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, relink(x, k)]))
        return v
      }
      newEvents = newEvents.map(e => (e.id === event.id ? e : relink(e) as RailwayEvent))
    }

    // アニメーションの向きは路線ごとの設定に持つ(路線の形はイベントが持つ)
    let newGeometries = data.geometries
    const updateGeo = (lineId: string, patch: Partial<import('@/lib/types').LineGeometry>) => {
      const exists = newGeometries.some(g => g.lineId === lineId)
      newGeometries = exists
        ? newGeometries.map(g => g.lineId === lineId ? { ...g, ...patch } : g)
        : [...newGeometries, { lineId, segments: [], ...patch }]
    }
    if (event.type === 'line_open')   updateGeo(event.lineId, { animDirection: animDir })
    if (event.type === 'line_extend') updateGeo(event.lineId, { extAnimFrom })
    if (event.type === 'line_close')  updateGeo(event.lineId, { closeAnimDirection: closeAnimDir })
    // 分かれてできた線は、元の路線のアニメーションの向きの設定を引き継ぐ
    for (const l of addedLines) {
      const srcGeo = takeovers.flatMap(t => (t.tailLineId === l.id ? newGeometries.filter(g => g.lineId === t.lineId) : []))[0]
      if (srcGeo) newGeometries = [...newGeometries, { ...srcGeo, lineId: l.id, segments: [] }]
    }

    // 追加した駅・動かした駅を反映し、どこからも使われなくなった駅は取り除く
    onSave(pruneOrphans({ ...data, lines: allLines, stations: pvStations, events: newEvents, geometries: newGeometries }))
  }

  const lineName    = event.type === 'line_open' || event.type === 'line_extend' || event.type === 'line_close' || event.type === 'section_close'
    || event.type === 'station_open' || event.type === 'line_style_change' || event.type === 'line_repaint'
    ? allLines.find(l => l.id === event.lineId)?.name
    : null
  const stationName = event.type === 'station_close'
    ? stationsBefore.find(s => s.id === event.stationId)?.name
    : null

  // ── 路線開業・延伸: 駅の追加・削除・移動(保存するまでは、この画面の中だけの変更) ──────────
  const editsStations = event.type === 'line_open' || event.type === 'line_extend'
  const editLineId = editsStations ? event.lineId : ''

  const applyMove = <T extends Station>(s: T): T => (patches[s.id] ? { ...s, ...patches[s.id] } : s)
  const patchStation = (id: string, p: Partial<Station>) => setPatches(prev => ({ ...prev, [id]: { ...prev[id], ...p } }))
  // 同じ駅として扱う駅は、大元の駅(最初にできた路線の駅)の駅名を引き継ぐ
  const pvStations: Station[] = syncLinkedNames([...data.stations, ...addedStations].map(applyMove))
  // 編集中の内容を反映したイベント・パス設定(地図の表示と保存に使う)
  const pvEvents: RailwayEvent[] = data.events.map(e => (e.id === event.id
    ? { ...applyStationParts(pvEvent(e)), labelOffsets, badgeOffsets, badgeShown, stationMoves, moveSegments: moveSegs.length > 0 ? moveSegs : undefined, legendOrder }
    : e))
  function pvEvent(e: RailwayEvent): RailwayEvent {
    const segments = segs.length > 0 ? segs : undefined
    if (event.type === 'line_open') return { ...event, segments, stationIds: stIds, suspendedStationIds, takeovers: evTakeovers }
    if (event.type === 'line_extend') return { ...event, segments, stationIds: stIds, direction: extDir, suspendedStationIds, takeovers: evTakeovers }
    if (event.type === 'line_style_change') return { ...event, style: lineStyle, wrap: styleWrap || undefined }
    if (event.type === 'station_change') return e
    return { ...event, segments }
  }
  // このイベントの時点の路線の形(編集中の内容を反映)
  const pvGeometries = geometriesAt({ stations: pvStations, events: pvEvents, geometries: data.geometries, lines: allLines }, event.date, event.orderIndex, false, true)
  // このイベントの時点の駅(編集中の内容を反映。駅名・状態・位置)
  const nowStations = stationsAt(pvStations, pvEvents, event.date, event.orderIndex)

  // 右側のキャンバス: このイベントの時点の路線図(廃止系は廃止直前の状態)を描き、対象を強調する
  const isRemoval = event.type === 'line_close' || event.type === 'station_close' || event.type === 'section_replace' || event.type === 'section_close'
  const beforeState = stateBefore()
  // このイベントで新しくできる駅(直前の時点では路線図に無い駅)。駅名・読みをここで編集できる
  const arisesHere = (id: string) => !beforeState.activeStationIds.has(id)
  const arisingIds = [...(editsStations ? stIds : []), ...opens.map(o => o.stationId)].filter(arisesHere)
  // 駅名・読みの入力欄(このイベントでできる駅用)
  const nameFields = (id: string) => {
    const s = pvStations.find(x => x.id === id)
    return (
      <div className="flex gap-2 w-full">
        <label className="flex-1 min-w-0">
          <span className="block text-xs text-slate-400 mb-0.5">駅名</span>
          <input value={s?.name ?? ''} onChange={e => patchStation(id, { name: e.target.value })}
            className="w-full bg-slate-700 text-white text-sm rounded px-2 py-1 border border-slate-600 focus:border-blue-400 outline-none" />
        </label>
        <label className="flex-1 min-w-0">
          <span className="block text-xs text-slate-400 mb-0.5">読み(任意)</span>
          <input value={s?.reading ?? ''} onChange={e => patchStation(id, { reading: e.target.value || undefined })}
            className="w-full bg-slate-700 text-white text-sm rounded px-2 py-1 border border-slate-600 focus:border-blue-400 outline-none" />
        </label>
      </div>
    )
  }
  // このイベントでつながる同じ路線の線は、この画面ではまだ1本にまとめない(このイベントの線だけを編集できるようにする)
  const afterState = computeMapState(pvStations, allLines, pvEvents, event.date, event.orderIndex, false, true)
  // 駅名・路線記号の位置の編集には、1本にまとめたあとの状態を使う
  const mergedState = computeMapState(pvStations, allLines, pvEvents, event.date, event.orderIndex)
  const pvBadges = badgesAt({ stations: pvStations, lines: allLines, events: pvEvents }, event.date, event.orderIndex)
  // 路線記号の呼び名(「A線(○○駅側)」)
  const badgeName = (key: string) => {
    const [lineId, end] = key.split('|')
    const al = mergedState.activeLines.find(l => l.line.id === lineId)
    const sid = al && (end === 'start' ? al.stationIds[0] : al.stationIds[al.stationIds.length - 1])
    const st = sid ? nowStations.find(x => x.id === sid)?.name : undefined
    return `${al?.line.name ?? allLines.find(l => l.id === lineId)?.name ?? ''}(${st ? `${st}側` : end === 'start' ? '始点側' : '終点側'})`
  }
  const mapState = isRemoval ? beforeState : afterState

  // ── 形と路線タイプ: このイベントで新しくできる駅間が編集の対象 ──
  const ownLine = ownLineId(event)
  const newPairs = event.type === 'line_style_change' || event.type === 'station_change'
    ? []
    : newPairsBetween(beforeState.activeLines, afterState.activeLines)
  const editSegments: EditSegment[] = newPairs.map(p => {
    const cur = pvGeometries.find(g => g.lineId === p.lineId)?.segments
      .find(s => s.fromStationId === p.fromStationId && s.toStationId === p.toStationId)
    return { fromStationId: p.fromStationId, toStationId: p.toStationId, waypoints: cur?.waypoints ?? [], style: cur?.style, lineId: p.lineId }
  })
  const sameSeg = (s: LineSegmentGeometry, t: EditSegment) =>
    (s.lineId ?? ownLine) === t.lineId && s.fromStationId === t.fromStationId && s.toStationId === t.toStationId
  const putSegments = (changed: EditSegment[]) =>
    setSegs(prev => [...prev.filter(s => !changed.some(c => sameSeg(s, c))), ...changed])
  // このイベントの駅間全体の路線タイプ(駅間ごとに違う場合は '')
  const wholeStyle: LineStyleKind | '' = (() => {
    if (editSegments.length === 0) return ''
    const first = editSegments[0].style ?? 'normal'
    return editSegments.every(s => (s.style ?? 'normal') === first && s.waypoints.every(w => !w.style)) ? first : ''
  })()
  const setWholeStyle = (style: LineStyleKind) =>
    putSegments(editSegments.map(s => ({ ...s, style, waypoints: s.waypoints.map(w => (w.style ? { ...w, style: undefined } : w)) })))
  // 編集中の路線の、このイベント時点での駅の並び
  const editLineStationIds = mapState.activeLines.find(al => al.line.id === editLineId)?.stationIds ?? []
  const posOf = (id: string) => nowStations.find(s => s.id === id)

  // ── 線・駅の移動: 前からある駅の位置と、前からある駅間の形を、このイベントで変える ──
  const pairKey = (lineId: string, a: string, b: string) => `${lineId}|${a}|${b}`
  const beforePairKeys = new Set(beforeState.activeLines.flatMap(al =>
    al.stationIds.slice(0, -1).map((a, i) => pairKey(al.line.id, a, al.stationIds[i + 1]))))
  // 形を変えられる、前からある駅間(地図に出ている路線のもの)
  const moveEditSegments: EditSegment[] = mapState.activeLines.flatMap(al => al.stationIds.slice(0, -1).flatMap((a, i) => {
    const b = al.stationIds[i + 1]
    if (!beforePairKeys.has(pairKey(al.line.id, a, b))) return []
    const cur = pvGeometries.find(g => g.lineId === al.line.id)?.segments.find(sg => sg.fromStationId === a && sg.toStationId === b)
    return [{ fromStationId: a, toStationId: b, waypoints: cur?.waypoints ?? [], style: cur?.style, through: cur?.through, lineId: al.line.id }]
  }))
  const putMoveSegment = (seg: EditSegment) =>
    setMoveSegs(prev => [...prev.filter(sg => !(sg.lineId === seg.lineId && sg.fromStationId === seg.fromStationId && sg.toStationId === seg.toStationId)), seg])
  // 駅を1つ動かす。このイベントでできる駅は置く位置そのものを、前からある駅はこのイベントでの移動先を変える
  function moveOne(id: string, x: number, y: number) {
    const p = { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 }
    if (arisesHere(id) || addedStations.some(st => st.id === id)) patchStation(id, p)
    else setMoves(prev => ({ ...prev, [id]: p }))
  }
  // 動かす対象の路線('' = すべての路線)。選ぶと、その路線の駅と駅間だけを操作できる(重なった乗換駅で、狙った路線の駅を確実につかめる)
  const moveLine = mapState.activeLines.find(al => al.line.id === moveLineId)
  const moveSegmentsShown = [...moveEditSegments, ...editSegments].filter(sg => !moveLine || sg.lineId === moveLine.line.id)
  // 動かせる駅。重なった駅は、あとに並べた駅が上になる(= つかまれる)
  const moveStationIds = moveLine ? moveLine.stationIds : [...mapState.activeStationIds]

  // 路線の外側の端に駅を足す(始点側への延伸なら先頭、それ以外は末尾)
  const appendOutward = (ids: string[], id: string) =>
    event.type === 'line_extend' && extDir === 'start' ? [id, ...ids] : [...ids, id]

  // ── 駅の開業(駅開業イベント、路線タイプ変更と同時の開業): 線の上に駅を置く ──────────
  const canPlaceOpen = event.type === 'station_open' || event.type === 'line_style_change'
  // 線の上で、点にいちばん近い位置と、その直前の駅(すでに置いた駅を含む、今の編集内容での路線)
  const locateOpen = (lineId: string, p: { x: number; y: number }) => {
    const al = afterState.activeLines.find(l => l.line.id === lineId)
    if (!al) return null
    const stMap = new Map(nowStations.map(st => [st.id, st]))
    const ids = al.stationIds.filter(id => stMap.has(id))
    if (ids.length < 2) return null
    const loc = locateOnLine(buildLinePoints(ids, stMap, pvGeometries.find(g => g.lineId === lineId)), p, getMapStyle(data.styleScale).scale)
    return { x: loc.x, y: loc.y, afterStationId: ids[loc.after], ids, afterIdx: loc.after }
  }
  const openLineId = isLineEvent(event) ? event.lineId : opens[0]?.lineId ?? ''
  // linkTo: 駅名を入れる代わりに別の路線の駅をクリックした場合、その駅(同じ駅 = 乗換駅として扱う)
  function handleOpenPlace(name: string, x: number, y: number, reading?: string, seg?: SegmentRef, linkTo?: string, also?: AlsoPlace[]) {
    const lineId = event.type === 'station_open' ? seg?.lineId ?? openLineId : openLineId
    const loc = locateOpen(lineId, { x, y })
    if (!loc) return
    if (event.type === 'line_style_change') {
      // 路線タイプが変わる区間の中だけ
      const sec = sectionOf(loc.ids, styleSpec)
      if (sec && !sec.touching.includes(loc.afterIdx)) {
        alert('路線タイプを変える区間の中に置いてください')
        return
      }
    }
    const target = linkTo ? nowStations.find(st => st.id === linkTo) : undefined
    if (target) {
      // 同じ路線の駅とは、乗換駅にできない
      const rootOfLine = (lid: string) => allLines.find(l => l.id === lid)?.parentLineId ?? lid
      if (afterState.activeLines.some(al => rootOfLine(al.line.id) === rootOfLine(lineId) && al.stationIds.includes(target.id))) {
        alert('同じ路線の駅とは、乗換駅にできません。別の路線の駅をクリックしてください')
        return
      }
    }
    const id = genId()
    const s: Station = target
      ? { id, name: target.name, x: loc.x, y: loc.y, reading: target.reading, linkedTo: target.id, ...inheritPart(target, id) }
      : { id, name, x: loc.x, y: loc.y, reading }
    setAddedStations(prev => [...prev, s])
    setOpens(prev => [...prev, { stationId: s.id, lineId, afterStationId: loc.afterStationId }])
    addAlso(s.id, s.name, s.reading, also?.filter(a => a.lineId !== lineId))
  }
  // 開業する駅をドラッグで動かす: 線の上をすべらせる(線の形は変えない)。ほかの駅を越えたら、並び順も入れ替える
  function handleOpenMove(id: string, x: number, y: number) {
    const item = opens.find(o => o.stationId === id)
    if (!item) return
    const loc = locateOpen(item.lineId, { x, y })
    if (!loc) return
    // 動かす駅を除いた並びの中で、直前になる駅
    const at = loc.ids[loc.afterIdx] === id ? loc.afterIdx - 1 : loc.afterIdx
    const prevId = loc.ids[at]
    const rest = loc.ids.filter(sid => sid !== id)
    const k = rest.indexOf(prevId)
    if (k === -1 || k >= rest.length - 1) return   // 路線の端より外へは出さない
    if (event.type === 'line_style_change' && item.lineId === event.lineId) {
      // 路線タイプが変わる区間の中だけ
      const sec = sectionOf(rest, styleSpec)
      if (sec && !sec.touching.includes(k)) return
    }
    patchStation(id, { x: Math.round(loc.x * 100) / 100, y: Math.round(loc.y * 100) / 100 })
    const order = [...rest.slice(0, k + 1), id, ...rest.slice(k + 1)]
    if (order.every((sid, n) => sid === loc.ids[n])) return   // 並び順は変わらない
    // この路線に開業する駅を、路線の並び順に「直前の駅の次」として入れ直す
    const onLine = new Map(opens.filter(o => o.lineId === item.lineId).map(o => [o.stationId, o]))
    const relinked = order.flatMap((sid, n) => {
      const o = onLine.get(sid)
      return o ? [{ ...o, afterStationId: order[n - 1] ?? null }] : []
    })
    setOpens([...opens.filter(o => o.lineId !== item.lineId), ...relinked])
  }
  function removeOpen(id: string) {
    if (event.type === 'station_open' && opens.length <= 1) { alert('開業する駅は1つ以上必要です'); return }
    const gone = opens.find(o => o.stationId === id)
    // この駅の次に入れていた駅は、この駅の直前の駅の次に入れる
    // この駅の乗換駅として同時に開業する駅(このイベントで足したもの)も、一緒に外す
    const withIt = new Set([id, ...addedStations.filter(s => s.linkedTo === id && opens.some(o => o.stationId === s.id)).map(s => s.id)])
    if (event.type === 'station_open' && opens.every(o => withIt.has(o.stationId))) { alert('開業する駅は1つ以上必要です'); return }
    setOpens(opens.filter(o => !withIt.has(o.stationId))
      .map(o => (gone && o.afterStationId === id ? { ...o, afterStationId: gone.afterStationId } : o)))
    setAddedStations(prev => prev.filter(s => !withIt.has(s.id)))
  }

  // ── 路線のイベントと同時に変更できる駅: その路線の、変化する区間にある既存の駅 ──────────
  const lineIdsBefore = isLineEvent(event) ? beforeState.activeLines.find(al => al.line.id === event.lineId)?.stationIds ?? [] : []
  // 乗換駅では、同じ乗換駅のほかの路線の駅(ノード)も対象にできる
  const withGroupNodes = (ids: string[]): string[] => {
    const keyOf = makeGroupKey(pvStations)
    const out: string[] = []
    for (const id of ids) {
      for (const m of [id, ...pvStations.filter(s => s.id !== id && keyOf(s.id) === keyOf(id)).map(s => s.id)]) {
        if (beforeState.activeStationIds.has(m) && !out.includes(m)) out.push(m)
      }
    }
    return out
  }
  // 乗換駅の駅(ノード)は、どの路線のものか分かるように呼ぶ
  const nodeName = (id: string, name: string) => {
    const keyOf = makeGroupKey(pvStations)
    if (!pvStations.some(s => s.id !== id && keyOf(s.id) === keyOf(id) && beforeState.activeStationIds.has(s.id))) return name
    const line = beforeState.activeLines.find(al => al.stationIds.includes(id))?.line.name
    return line ? `${name}(${line})` : name
  }
  const opCandidateIds: string[] = withGroupNodes((() => {
    const between = (a: string, b: string) => {
      const i = lineIdsBefore.indexOf(a), j = lineIdsBefore.indexOf(b)
      return i === -1 || j === -1 ? [] : lineIdsBefore.slice(Math.min(i, j), Math.max(i, j) + 1)
    }
    switch (event.type) {
      case 'line_open':   return stIds
      case 'line_extend': return [extDir === 'end' ? lineIdsBefore[lineIdsBefore.length - 1] : lineIdsBefore[0], ...stIds].filter(Boolean)
      case 'line_close':  return lineIdsBefore
      case 'section_close': return sectionOf(lineIdsBefore, event)?.stations ?? between(event.fromStationId, event.toStationId)
      case 'line_style_change': return sectionOf(lineIdsBefore, styleSpec)?.stations ?? []
      default: return []
    }
  })())
  // 駅の廃止を同時にできるのは路線タイプ変更だけ(路線の両端の駅は除く)
  const opCanClose = (id: string) =>
    event.type === 'line_style_change' && lineIdsBefore[0] !== id && lineIdsBefore[lineIdsBefore.length - 1] !== id
  // 表示用の駅名: このイベントの時点のもの(編集中の内容を反映)
  const shownName = (id: string | undefined | null) => (id ? nowStations.find(x => x.id === id)?.name ?? pvStations.find(x => x.id === id)?.name : undefined)
  const beforeName = (id: string) => nodeName(id, stationsBefore.find(s => s.id === id)?.name ?? pvStations.find(s => s.id === id)?.name ?? '')

  // 駅の変更で、乗換駅のまとまりを変える対象(このイベントの直前にある、同じ乗換駅の駅)
  const transferOf = (id: string) => transferMembers(id, stationsBefore, beforeState.activeLines)
  // 地図で駅をクリック: 駅の変更の対象に加える(もう一度クリックで外す)
  function handleChangeClick(id: string) {
    if (event.type !== 'station_change' && !opCandidateIds.includes(id)) return
    setRows(prev => (prev.some(r => r.stationId === id)
      ? prev.filter(r => r.stationId !== id)
      : [...prev, { stationId: id, newName: '', newReading: stationsBefore.find(s => s.id === id)?.reading ?? '', newState: '' }]))
  }

  // 置いた新駅 toId の乗換駅として、別の路線の線の上に同時に開業する駅を足す(駅名は相手の駅と共通)
  function addAlso(toId: string, name: string, reading: string | undefined, also: AlsoPlace[] | undefined) {
    const made: Station[] = [], items: StationOpenItem[] = []
    for (const a of also ?? []) {
      const loc = locateOpen(a.lineId, a)
      if (!loc) continue
      const id = genId()
      made.push({ id, name, reading, x: Math.round(loc.x * 100) / 100, y: Math.round(loc.y * 100) / 100, linkedTo: toId })
      items.push({ stationId: id, lineId: a.lineId, afterStationId: loc.afterStationId })
    }
    if (made.length === 0) return
    setAddedStations(prev => [...prev, ...made])
    setOpens(prev => [...prev, ...items])
  }
  // 延伸区間の駅を選んでから、別の路線の線の上をクリック: その路線に、選んだ駅の乗換駅を同時に開業する(路線ごとに1つ。置き直せる)
  // 駅開業・路線タイプ変更の編集では、このイベントで開業する駅を選ぶ(同時に開業する乗換駅のほうは選べない)
  const canSelectOpen = (id: string) => {
    const to = nowStations.find(s => s.id === id)?.linkedTo
    return opens.some(o => o.stationId === id) && !(to && opens.some(o => o.stationId === to))
  }
  const selOpenId = canPlaceOpen && selOpen && canSelectOpen(selOpen) ? selOpen : null
  const alsoPickId = editsStations ? (selSt && stIds.includes(selSt) ? selSt : null) : selOpenId
  function handleAlsoPick(lineId: string, at: { x: number; y: number }) {
    const sel = alsoPickId ? nowStations.find(s => s.id === alsoPickId) : undefined
    if (!sel) return
    const rootOfLine = (lid: string) => allLines.find(l => l.id === lid)?.parentLineId ?? lid
    const old = opens.filter(o => rootOfLine(o.lineId) === rootOfLine(lineId)
      && nowStations.find(s => s.id === o.stationId)?.linkedTo === sel.id).map(o => o.stationId)
    // 乗換駅の駅は、すべて別の路線にする
    const keyOf = makeGroupKey(pvStations)
    if (afterState.activeLines.some(al => rootOfLine(al.line.id) === rootOfLine(lineId)
      && al.stationIds.some(sid => !old.includes(sid) && keyOf(sid) === keyOf(sel.id)))) {
      alert('この駅は、すでにその路線との乗換駅です')
      return
    }
    if (old.length > 0) {
      // すでに置いてある: その駅を、クリックした位置へ置き直す
      const loc = locateOpen(lineId, at)
      if (!loc) return
      const was = opens.find(o => o.stationId === old[0])
      const after = loc.afterStationId === old[0] ? was?.afterStationId ?? null : loc.afterStationId
      setOpens(prev => prev.map(o => (o.stationId === old[0] ? { ...o, afterStationId: after } : o)))
      patchStation(old[0], { x: Math.round(loc.x * 100) / 100, y: Math.round(loc.y * 100) / 100 })
      return
    }
    addAlso(sel.id, sel.name, sel.reading, [{ lineId, ...at }])
  }
  function handlePlace(name: string, x: number, y: number, reading?: string, seg?: SegmentRef, linkTo?: string, also?: AlsoPlace[]) {
    const onLine = !!seg && seg.lineId === editLineId
    if (onLine) {
      // 路線上をクリック: 駅を線の上にぴったり乗せる(線の形を変えずに駅を置ける)
      const pts = buildLinePoints(editLineStationIds, new Map(nowStations.map(st => [st.id, st])), pvGeometries.find(g => g.lineId === editLineId))
      ;({ x, y } = nearestOnLine(pts, { x, y }, getMapStyle(data.styleScale).scale))
    }
    const s: Station = { id: genId(), name, x, y, reading, linkedTo: linkTo }
    setAddedStations(prev => [...prev, s])
    if (seg && seg.lineId === editLineId) {
      // 路線上をクリック: その駅間の、両端の駅の間に入れる
      const iFrom = stIds.indexOf(seg.fromStationId)
      const iTo   = stIds.indexOf(seg.toStationId)
      const at = iTo !== -1 ? iTo : iFrom + 1
      setStIds([...stIds.slice(0, at), s.id, ...stIds.slice(at)])
      setSegs(prev => splitSegment(prev, seg.fromStationId, seg.toStationId, s.id, { x, y }, posOf))
    } else {
      // 路線上以外をクリック: 終点から伸びる次の駅
      setStIds(appendOutward(stIds, s.id))
    }
    addAlso(s.id, name, reading, also)
    setSelSt(s.id)
  }

  // ── 駅の分離・別座標の乗換駅 ──
  // この路線以外の路線も、同じ駅(同じ座標)を使っているか
  const isSharedId = (id: string) => data.events.some(e =>
    e.id !== event.id
    && (e.type === 'station_open'
      ? stationOpenItems(e).some(it => it.lineId !== editLineId && it.stationId === id)
      : (e.type === 'line_open' || e.type === 'line_extend') && e.lineId !== editLineId && e.stationIds.includes(id)))
  // 別座標の駅と「同じ駅」として結ばれているか
  const inLinkGroup = (id: string) =>
    !!pvStations.find(s => s.id === id)?.linkedTo || pvStations.some(s => s.linkedTo === id)

  // 他路線と共有している駅を、この路線専用の駅(同じ名前・同じ位置の複製)に付け替える。
  // 他路線側の駅はそのまま残るので、以後この駅を動かしても他路線は動かない。戻り値は付け替え後の駅 id
  function detachShared(id: string): string {
    const s = pvStations.find(x => x.id === id)
    if (!s || !isSharedId(id)) return id
    const clone: Station = { ...s, id: genId(), linkedTo: undefined }
    setAddedStations(prev => [...prev, clone])
    setStIds(prev => prev.map(x => (x === id ? clone.id : x)))
    setSegs(prev => prev.map(seg => ({
      ...seg,
      fromStationId: seg.fromStationId === id ? clone.id : seg.fromStationId,
      toStationId:   seg.toStationId === id ? clone.id : seg.toStationId,
    })))
    setReplacements(prev => [...prev, { oldId: id, newId: clone.id }])
    setSelSt(clone.id)
    return clone.id
  }

  // 分離: 乗換駅の関係を解いて、この路線だけの独立した駅にする
  function separateStation(id: string) {
    if (isSharedId(id)) { detachShared(id); return }
    // 別座標の乗換駅: 「同じ駅」の結びつきから外す(残りの駅どうしの結びつきは保つ)
    const s = pvStations.find(x => x.id === id)
    if (!s) return
    const members = pvStations.filter(x => x.linkedTo === id)
    const next: Record<string, Partial<Station>> = { [id]: { linkedTo: undefined, ownName: undefined, transferPart: undefined, transferLook: undefined } }
    members.forEach((m, i) => {
      next[m.id] = { linkedTo: s.linkedTo ?? (i === 0 ? undefined : members[0].id) }
    })
    setPatches(prev => {
      const out = { ...prev }
      for (const [k, v] of Object.entries(next)) out[k] = { ...out[k], ...v }
      return out
    })
  }

  // 別座標の乗換駅にする: 駅 id を、相手の駅 targetId と「同じ駅」として扱う(駅名は相手に合わせる)
  function linkStation(id: string, targetId: string) {
    const target = pvStations.find(x => x.id === targetId)
    if (!target || targetId === id) return
    const own = detachShared(id)   // 他路線と共有している駅なら、先にこの路線専用の駅にする
    setPatches(prev => ({ ...prev, [own]: { ...prev[own], linkedTo: targetId, name: target.name, reading: target.reading, ownName: undefined, transferLook: undefined, transferPart: inheritPart(target, own).transferPart } }))
    setSelSt(own)
  }

  // 同じ乗換駅の駅(結ばれている駅すべて)
  const groupOf = (id: string) => {
    const keyOf = makeGroupKey(pvStations)
    return pvStations.filter(s => keyOf(s.id) === keyOf(id))
  }
  // 駅 → その駅を持つ路線の路線名(乗換駅のまとまりを、路線名で呼ぶ)
  const lineNameOfStation = (sid: string): string | undefined => {
    for (const e of pvEvents) {
      const lid = e.type === 'station_open' ? stationOpenItems(e).find(it => it.stationId === sid)?.lineId
        : (e.type === 'line_open' || e.type === 'line_extend' || e.type === 'line_repaint') && e.stationIds.includes(sid) ? e.lineId
        : undefined
      if (lid) return allLines.find(l => l.id === (allLines.find(x => x.id === lid)?.parentLineId ?? lid))?.name
    }
    return undefined
  }
  // 同じ乗換駅の中の、ほかのまとまり(サブグループ)。その駅が入れる先の候補
  const otherParts = (id: string): { key: string; label: string }[] => {
    const out: { key: string; names: string[] }[] = []
    for (const m of groupOf(id)) {
      // このイベントの時点にある駅だけ(廃止済みの駅・まだ無い駅は出さない)。まとまりは、その時点のもの
      if (m.id === id || !mapState.activeStationIds.has(m.id)) continue
      const key = partOf(nowStations.find(x => x.id === m.id) ?? m)
      let part = out.find(x => x.key === key)
      if (!part) { part = { key, names: [] }; out.push(part) }
      const name = lineNameOfStation(m.id) ?? m.name
      if (!part.names.includes(name)) part.names.push(name)
    }
    return out.map(x => ({ key: x.key, label: x.names.join('・') }))
  }
  // 駅を、乗換駅の中のまとまりに入れる(key = null: この駅だけのまとまりにする)
  function setTransferPart(id: string, key: string | null) {
    const solo = groupOf(id).some(m => m.id !== id && partOf(m) === id) ? genId() : id
    patchStation(id, { transferPart: key === null ? solo : key || undefined, transferLook: undefined })
  }

  function handleStationClick(id: string) {
    if (linkingId) {
      // 「別座標の乗換駅にする」の相手を選んだ
      if (id !== linkingId) linkStation(linkingId, id)
      setLinkingId(null)
      return
    }
    if (stIds.includes(id)) { setSelSt(prev => (prev === id ? null : id)); return }
    if (editLineStationIds.includes(id)) return   // 延伸前からこの路線にある駅
    // 同じ路線の別の線(分かれた区間・離れた区間)の駅: 乗換駅にはせず、その駅にそのままつなぐ
    // (端の駅どうしがつながれば、1本の線にまとまる)
    const rootOfLine = (lid: string) => allLines.find(l => l.id === lid)?.parentLineId ?? lid
    if (mapState.activeLines.some(al => al.line.id !== editLineId && rootOfLine(al.line.id) === rootOfLine(editLineId) && al.stationIds.includes(id))) {
      setStIds(appendOutward(stIds, id))
      setSelSt(id)
      return
    }
    // 別の路線の駅: 同じ位置に、この路線の駅を新しく作り(乗換駅になる)、終点から伸びる次の駅として加える
    const target = nowStations.find(st => st.id === id)
    if (!target) return
    const nid = genId()
    const own: Station = { id: nid, name: target.name, reading: target.reading, x: target.x, y: target.y, linkedTo: id, ...inheritPart(target, nid) }
    setAddedStations(prev => [...prev, own])
    setStIds(appendOutward(stIds, own.id))
    setSelSt(own.id)
  }

  // 別の路線の駅から、同じ路線の別の駅までドラッグ → その間の区間を、この路線に置き換える(なぞって塗り替える)。
  // 戻り値: 置き換える区間と、それを編集内容に反映する関数。置き換えられなければ null
  // wrap = true: 元の路線が環状線で、並びの継ぎ目をまたぐ側の区間。戻り値の loop = 元の路線が環状線(どちら周りかを選べる)
  function planTakeover(fromId: string, toId: string, wrap = false): { section: SegmentRef; apply: () => void; loop: boolean; names: string[] } | null {
    if (!editsStations || linkingId) return null
    const keyOf = makeGroupKey(pvStations)
    const kf = keyOf(fromId), kt = keyOf(toId)
    if (kf === kt) return null
    const rootOfLine = (lid: string) => allLines.find(l => l.id === lid)?.parentLineId ?? lid
    // 両方の駅を通る、別の路線(すでに置き換えた区間は、もうその路線に無い)
    let hit: { lineId: string; xs: string[]; a: string; b: string } | null = null
    for (const al of afterState.activeLines) {
      if (rootOfLine(al.line.id) === rootOfLine(editLineId)) continue
      const a = al.stationIds.find(sid => keyOf(sid) === kf), b = al.stationIds.find(sid => keyOf(sid) === kt)
      if (a && b && a !== b) { hit = { lineId: al.line.id, xs: al.stationIds, a, b }; break }
    }
    if (!hit) return null
    const { lineId, a, b } = hit
    // 環状線の、継ぎ目をまたぐ側: 並びを回して、区間がひと続きになるようにする
    const loop = isLoop(hit.xs)
    const xs = wrap ? rotateForWrap(hit.xs, a, b) : hit.xs
    const i = xs.indexOf(a), j = xs.indexOf(b)
    const lo = Math.min(i, j), hi = Math.max(i, j)
    // 区間の端は、元の路線がその先に残るなら乗換駅(この路線の駅を別に作る)、残らないなら元の路線の駅をそのまま使う
    // (環状線は、区間を外しても両端の駅が元の路線に残る)
    const headKeeps = lo >= 1, tailKeeps = hi <= xs.length - 2
    const keepsAt = (idx: number) => loop || (idx === lo ? headKeeps : tailKeeps)
    const interior = i < j ? xs.slice(i + 1, j) : xs.slice(j + 1, i).reverse()
    if ([a, b, ...interior].some(x => stIds.includes(x))) return null
    const cloneOf = (id: string): Station | null => {
      const t = nowStations.find(st => st.id === id)
      if (!t) return null
      const nid = genId()
      return { id: nid, name: t.name, reading: t.reading, x: t.x, y: t.y, linkedTo: id, ...inheritPart(t, nid) }
    }
    // この路線の、いまの外側の端(延伸でまだ駅が無ければ、延伸の起点)
    const junction = event.type === 'line_extend' ? (extDir === 'end' ? lineIdsBefore[lineIdsBefore.length - 1] : lineIdsBefore[0]) : undefined
    const tail = stIds.length === 0 ? junction : event.type === 'line_extend' && extDir === 'start' ? stIds[0] : stIds[stIds.length - 1]
    let ids = stIds
    const added: Station[] = []
    let asFrom: string
    if (tail && keyOf(tail) === kf) asFrom = tail
    else if (!keepsAt(i)) { asFrom = a; ids = appendOutward(ids, a) }   // 端の駅から離れた所から: まずその駅まで新しい線路で結ぶ
    else {
      const own = cloneOf(a)
      if (!own) return null
      added.push(own); asFrom = own.id; ids = appendOutward(ids, own.id)
    }
    for (const x of interior) ids = appendOutward(ids, x)
    let asTo = b
    if (keepsAt(j)) {
      const own = cloneOf(b)
      if (!own) return null
      added.push(own); asTo = own.id
    }
    ids = appendOutward(ids, asTo)
    const src = allLines.find(l => l.id === lineId)
    const tailLine: Line | undefined = headKeeps && tailKeeps && src ? { ...src, id: genId(), parentLineId: src.parentLineId ?? src.id } : undefined
    return {
      loop,
      names: [a, ...interior, b].map(x => nowStations.find(st => st.id === x)?.name ?? ''),
      section: { lineId, fromStationId: a, toStationId: b },
      apply: () => {
        setAddedStations(prev => [...prev, ...added])
        setStIds(ids)
        if (tailLine) setAddedLines(prev => [...prev, tailLine])
        setTakeovers(prev => [...prev, { lineId, fromStationId: a, toStationId: b, as: [asFrom, asTo], tailLineId: tailLine?.id, ...(wrap && loop ? { wrap: true } : {}) }])
        setSelSt(null)
      },
    }
  }

  // その駅から始めるドラッグが、区間を置き換える操作になるか: その駅(と同じ乗換駅)を、別の路線が通っている
  function canTakeFrom(id: string): boolean {
    if (!editsStations || linkingId) return false
    const keyOf = makeGroupKey(pvStations)
    const rootOfLine = (lid: string) => allLines.find(l => l.id === lid)?.parentLineId ?? lid
    return afterState.activeLines.some(al =>
      rootOfLine(al.line.id) !== rootOfLine(editLineId) && al.stationIds.some(sid => keyOf(sid) === keyOf(id)))
  }

  // この路線の駅 id を含む、置き換える区間(区間の端の駅・途中の駅)
  const takeoversAt = (id: string): number[] => takeovers.flatMap((t, k) => {
    const i = editLineStationIds.indexOf(t.as[0]), j = editLineStationIds.indexOf(t.as[1]), at = editLineStationIds.indexOf(id)
    return i !== -1 && j !== -1 && at >= Math.min(i, j) && at <= Math.max(i, j) ? [k] : []
  })

  // 駅を路線から外す。置き換える区間の駅なら、その区間の置き換えもやめる:
  // 区間は元の路線に戻り、区間の途中の駅はこの路線から外れ、残った端の駅はこの路線の新しい線路で結ぶ
  // 外す駅の乗換駅として、別の路線に同時に開業する駅(このイベントで足したもの)の id
  const companionsOf = (ids: string[]) =>
    addedStations.filter(s => !!s.linkedTo && ids.includes(s.linkedTo) && opens.some(o => o.stationId === s.id)).map(s => s.id)
  function dropCompanions(ids: string[]) {
    const withIt = companionsOf(ids)
    if (withIt.length === 0) return
    setOpens(prev => prev.filter(o => !withIt.includes(o.stationId)))
    setAddedStations(prev => prev.filter(s => !withIt.includes(s.id)))
  }
  function removeStation(id: string) {
    const min = event.type === 'line_open' ? 2 : 1
    const tooFew = () => alert(event.type === 'line_open' ? '路線の駅は2つ以上必要です' : '延伸する駅は1つ以上必要です')
    const ks = takeoversAt(id)
    if (ks.length === 0) {
      if (stIds.length <= min) { tooFew(); return }
      setSegs(prev => mergeSegments(prev, editLineStationIds, id))
      setStIds(stIds.filter(x => x !== id))
      setAddedStations(prev => prev.filter(s => s.id !== id))
      dropCompanions([id])
      if (selSt === id) setSelSt(null)
      return
    }
    const rootOfLine = (lid: string) => allLines.find(l => l.id === lid)?.parentLineId ?? lid
    const gone = ks.map(k => takeovers[k])
    if (takeovers.some((u, n) => !ks.includes(n) && gone.some(t => n > takeovers.indexOf(t) && rootOfLine(u.lineId) === rootOfLine(t.lineId)))) {
      alert('同じ路線から置き換えた区間が、このあとにもあります。あとの区間の駅から先に外してください')
      return
    }
    // 区間の途中の駅
    const interior = gone.flatMap(t => {
      const i = editLineStationIds.indexOf(t.as[0]), j = editLineStationIds.indexOf(t.as[1])
      return editLineStationIds.slice(Math.min(i, j) + 1, Math.max(i, j))
    })
    let ids = stIds.filter(x => x !== id && !interior.includes(x))
    if (ids.length < min) { tooFew(); return }
    // 区間の端に元の路線の駅をそのまま使っていた場合、その駅は元の路線に戻るので、この路線の駅を別に作る(乗換駅になる)
    const clones: Station[] = []
    const reps: { oldId: string; newId: string }[] = []
    for (const t of gone) {
      for (const e of t.as) {
        if ((e !== t.fromStationId && e !== t.toStationId) || !ids.includes(e) || reps.some(r => r.oldId === e)) continue
        const src = nowStations.find(st => st.id === e)
        if (!src) continue
        const nid = genId()
        const own: Station = { id: nid, name: src.name, reading: src.reading, x: src.x, y: src.y, linkedTo: e, ...inheritPart(src, nid) }
        clones.push(own)
        reps.push({ oldId: e, newId: own.id })
        ids = ids.map(x => (x === e ? own.id : x))
      }
    }
    const re = (x: string) => reps.find(r => r.oldId === x)?.newId ?? x
    const dropped = [id, ...interior]
    const tails = gone.flatMap(t => (t.tailLineId ? [{ tail: t.tailLineId, src: t.lineId }] : []))
    setStIds(ids)
    setAddedStations(prev => [...prev.filter(st => st.id !== id), ...clones])
    dropCompanions(dropped)
    setReplacements(prev => [...prev, ...reps])
    setSegs(prev => prev
      .filter(sg => (sg.lineId ?? ownLine) !== ownLine || (!dropped.includes(sg.fromStationId) && !dropped.includes(sg.toStationId)))
      .map(sg => ((sg.lineId ?? ownLine) !== ownLine ? sg : { ...sg, fromStationId: re(sg.fromStationId), toStationId: re(sg.toStationId) })))
    setTakeovers(prev => prev.filter((_, n) => !ks.includes(n)).map(u => ({
      ...u,
      lineId: tails.find(d => d.tail === u.lineId)?.src ?? u.lineId,
      as: [re(u.as[0]), re(u.as[1])] as [string, string],
    })))
    if (tails.length > 0) {
      setAddedLines(prev => prev.filter(l => !tails.some(d => d.tail === l.id)))
      setDroppedTails(prev => [...prev, ...tails])
    }
    setSelSt(null)
  }

  const highlightLineId =
    event.type === 'line_open' || event.type === 'line_extend' || event.type === 'line_close' || event.type === 'station_open' || event.type === 'section_close'
      || event.type === 'line_style_change' || event.type === 'line_repaint'
      ? event.lineId
      : event.type === 'section_replace' ? event.oldLineId : undefined
  const highlightStationIds =
    event.type === 'station_close' ? [event.stationId]
      : event.type === 'station_open' ? opens.map(o => o.stationId)
      : event.type === 'station_change' ? rows.map(r => r.stationId)
      : event.type === 'line_style_change' ? [...(sectionOf(lineIdsBefore, styleSpec)?.stations ?? []), ...rows.map(r => r.stationId)]
      : event.type === 'section_close' ? [...(sectionOf(lineIdsBefore, event)?.stations ?? [event.fromStationId, event.toStationId]), ...rows.map(r => r.stationId)]
      : rows.map(r => r.stationId)

  return (
    <div className="flex flex-col gap-5 text-slate-200">
      {mapHost && createPortal(
        labelMode ? (
          // 駅名の位置: このイベントの時点の路線図で、駅名をドラッグして動かす
          <StationLabelEditor
            stations={stationsAt(pvStations, pvEvents, event.date, event.orderIndex)}
            mapState={mergedState}
            geometries={geometriesAt({ stations: pvStations, events: pvEvents, geometries: data.geometries, lines: allLines }, event.date, event.orderIndex)}
            canvas={data.canvas} styleScale={data.styleScale} backgrounds={data.backgrounds}
            selectedId={labelSel} onSelect={setLabelSel}
            onMove={(id, offset) => setLabelOffs(prev => {
              const next = { ...prev }
              if (offset) next[id] = offset
              else delete next[id]
              return next
            })}
            canReset={id => id in labelOffs}
            resetLabel="の位置を、このイベントの前の位置に戻す"
            badgeOffsets={pvBadges.offsets}
            onBadgeMove={(key, offset) => setBadgeOffs(prev => {
              const next = { ...prev }
              if (offset) next[key] = offset
              else delete next[key]
              return next
            })}
            canResetBadge={key => key in badgeOffs}
            badgeShown={pvBadges.shown}
            onBadgeShow={(key, shown) => setBadgeVis(prev => {
              // 前のイベントまでの状態に戻すだけなら、このイベントでの指定を消す
              const before = !!badgesAt({ stations: pvStations, lines: allLines,
                events: pvEvents.map(e => (e.id === event.id ? { ...e, badgeShown: undefined } : e)) }, event.date, event.orderIndex).shown[key]
              const next = { ...prev }
              if (shown === before) delete next[key]
              else next[key] = shown
              return next
            })}
          />
        ) : moveMode ? (
          // 線・駅の移動: 前からある駅をドラッグで動かし、全路線の駅間の形(曲がり点)を変える
          <ShapeEditor
            stations={nowStations}
            mapState={mapState} geometries={pvGeometries}
            segments={moveSegmentsShown}
            onSegmentChange={seg => (editSegments.some(t => t.lineId === seg.lineId && t.fromStationId === seg.fromStationId && t.toStationId === seg.toStationId)
              ? putSegments([seg]) : putMoveSegment(seg))}
            defaultTension={defaultTension}
            movableStationIds={moveStationIds}
            onStationMove={moveOne}
            canvas={data.canvas} styleScale={data.styleScale} backgrounds={data.backgrounds}
          />
        ) : shapeMode && (editSegments.length > 0 || editsStations) ? (
          // 形状設定: このイベントでできる駅をドラッグで動かし、新しくできる駅間に曲がり点を置く
          <ShapeEditor
            movableStationIds={editsStations ? stIds.filter(id => arisesHere(id) || addedStations.some(st => st.id === id)) : undefined}
            onStationMove={editsStations ? moveOne : undefined}
            stations={stationsAt(pvStations, pvEvents, event.date, event.orderIndex)}
            mapState={afterState} geometries={pvGeometries}
            segments={editSegments}
            onSegmentChange={seg => putSegments([seg])}
            defaultTension={defaultTension}
            canvas={data.canvas} styleScale={data.styleScale} backgrounds={data.backgrounds}
          />
        ) : editsStations ? (
          // 路線開業・延伸: 地図上で駅を追加・移動できる
          <>
          {takeAsk && (
            <div className="absolute top-14 left-1/2 -translate-x-1/2 z-20 w-[min(26rem,92%)] bg-slate-800 border border-amber-500/60 rounded-lg shadow-xl p-3 space-y-2">
              <p className="text-sm text-amber-200 font-medium">環状線です。どちら周りの区間をなぞって塗り替えますか？</p>
              {[false, true].map(wrap => {
                const plan = planTakeover(takeAsk.fromId, takeAsk.toId, wrap)
                if (!plan) return null
                const shown = plan.names.length > 6 ? [...plan.names.slice(0, 3), '…', ...plan.names.slice(-3)] : plan.names
                return (
                  <button key={String(wrap)} onClick={() => { plan.apply(); setTakeAsk(null) }}
                    className="w-full text-left text-sm bg-slate-700 hover:bg-blue-600 text-white rounded px-3 py-2">
                    {shown.join(' → ')}
                    <span className="block text-xs text-slate-300">途中の駅 {Math.max(0, plan.names.length - 2)}駅</span>
                  </button>
                )
              })}
              <button onClick={() => setTakeAsk(null)} className="text-xs text-slate-400 hover:text-white">やめる</button>
            </div>
          )}
          <MapEditor
            stations={stationsAt(data.stations.map(applyMove), pvEvents, event.date, event.orderIndex)}
            pendingStations={addedStations.map(applyMove).map(s => (suspendedStationIds?.includes(s.id) ? { ...s, suspended: true } : s))}
            mapState={mapState} geometries={pvGeometries}
            mode="single-select" selectedIds={selSt ? [selSt] : []}
            highlightLineId={highlightLineId}
            onStationClick={handleStationClick}
            onStationDrag={(a, b) => { const plan = planTakeover(a, b); if (plan?.loop) setTakeAsk({ fromId: a, toId: b }); else plan?.apply() }}
            stationDragSection={(a, b) => planTakeover(a, b)?.section ?? null}
            stationDragFrom={canTakeFrom}
            onPlace={handlePlace}
            alsoPlace placeLineId={editLineId}
            onAlsoPick={alsoPickId && !linkingId ? handleAlsoPick : undefined}
            segmentMode="place"
            segmentFilter={seg => seg.lineId === editLineId && (stIds.includes(seg.fromStationId) || stIds.includes(seg.toStationId))}
            allowLink
            hint={linkingId
              ? '同じ駅として扱う相手の駅をクリックしてください'
              : selSt && stIds.includes(selSt)
              ? '別の路線の線の上をクリック: 選んだ駅の乗換駅を、その路線に同時に開業 ／ 路線上をクリック: 途中に駅を追加 ／ それ以外をクリック: 終点の先に駅を追加'
              : '路線上をクリック: 途中に駅を追加 ／ それ以外をクリック: 終点の先に駅を追加 ／ 別の路線が通る駅から、その路線の駅へドラッグ: その間をなぞって塗り替え(駅の移動は「形状設定」)'}
            canvas={data.canvas} styleScale={data.styleScale} backgrounds={data.backgrounds}
          />
          </>
        ) : (
          // 駅の開業・変更: 地図で駅を置く(線の上に乗る)・駅をクリックして変更の対象にする
          <MapEditor
            stations={event.type === 'station_change' ? stationsBefore : stationsAt(pvStations, pvEvents, event.date, event.orderIndex)} pendingStations={[]}
            mapState={mapState} geometries={pvGeometries}
            mode={canPlaceOpen || event.type === 'station_change' || opCandidateIds.length > 0 ? 'single-select' : 'readonly'} selectedIds={selOpenId ? [selOpenId] : []}
            highlightLineId={highlightLineId}
            highlightStationIds={highlightStationIds}
            onStationClick={id => {
              if (canPlaceOpen && canSelectOpen(id)) setSelOpen(prev => (prev === id ? null : id))
              else handleChangeClick(id)
            }}
            onAlsoPick={selOpenId ? handleAlsoPick : undefined}
            alsoPickLineId={selOpenId ? opens.find(o => o.stationId === selOpenId)?.lineId : undefined}
            onPlace={canPlaceOpen ? handleOpenPlace : undefined}
            allowLink={canPlaceOpen}
            alsoPlace={canPlaceOpen} placeLineId={openLineId || undefined}
            movableIds={canPlaceOpen ? opens.map(o => o.stationId).filter(arisesHere) : undefined}
            onStationMove={canPlaceOpen ? handleOpenMove : undefined}
            segmentMode={canPlaceOpen ? 'place' : undefined}
            segmentFilter={seg => event.type === 'station_open' || seg.lineId === openLineId}
            snapPlace={canPlaceOpen ? p => locateOpen(openLineId, p) ?? p : undefined}
            hint={selOpenId
              ? '別の路線の線の上をクリック: 選んだ駅の乗換駅を、その路線に同時に開業(もう一度クリックで置き直し) ／ 選んだ駅をクリック: 選択を外す'
              : canPlaceOpen
              ? `線の上をクリック: その位置に駅を開業${event.type === 'line_style_change' ? '(区間の中だけ) ／ 区間の駅をクリック: 変更・廃止の対象にする' : '(続けて何駅でも置けます)'} ／ 開業する駅をドラッグ: 線の上を移動 ／ 開業する駅をクリック: 選んで、別の路線に乗換駅を同時に開業`
              : event.type === 'station_change' ? '駅をクリック: 変更の対象に加える(もう一度クリックで外す)'
              : opCandidateIds.length > 0 ? 'この区間の駅をクリック: 同時に変更する駅に加える' : undefined}
            markPoints={event.type === 'line_style_change' ? [event.fromPoint, event.toPoint].filter((p): p is { x: number; y: number } => !!p) : undefined}
            canvas={data.canvas} styleScale={data.styleScale} backgrounds={data.backgrounds}
          />
        ),
        mapHost
      )}

      {/* Type badge + read-only info */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className={`text-xs px-2 py-1 rounded font-medium ${TYPE_BADGE[event.type]}`}>
          {TYPE_LABELS[event.type]}
        </span>
        {lineName    && <span className="text-sm text-slate-400">路線: <span className="text-white">{lineName}</span></span>}
        {stationName && <span className="text-sm text-slate-400">駅: <span className="text-white">{stationName}</span></span>}
      </div>

      {/* 別の路線から置き換える(塗り替える)区間 */}
      {editsStations && takeovers.length > 0 && (
        <div>
          <Label>別の路線から置き換える区間(なぞって塗り替え)</Label>
          <ul className="space-y-1">
            {takeovers.map(t => (
              <li key={`${t.lineId}-${t.fromStationId}-${t.toStationId}`} className="flex items-center gap-2 bg-fuchsia-900/40 rounded px-2 py-1">
                <span className="flex-1 min-w-0 text-sm text-white">
                  {allLines.find(l => l.id === t.lineId)?.name ?? '路線'} {beforeName(t.fromStationId)}〜{beforeName(t.toStationId)}
                </span>
              </li>
            ))}
          </ul>
          <p className="text-xs text-slate-500 mt-1 leading-relaxed">
            置き換えをやめるには、下の駅の一覧で、この区間の駅を ✕ で外します(区間は元の路線に戻ります)。
          </p>
        </div>
      )}
      {event.type === 'line_repaint' && (event.takeovers ?? []).length > 0 && (
        <p className="text-xs text-fuchsia-200 bg-fuchsia-900/40 rounded px-2 py-1 leading-relaxed">
          {(event.takeovers ?? []).map(t =>
            `${allLines.find(l => l.id === t.lineId)?.name ?? '路線'} の ${beforeName(t.fromStationId)}〜${beforeName(t.toStationId)}`).join('、')}
          {' '}を、この路線に置き換えます
        </p>
      )}

      {/* Date + label(同じ日の中での順番は、イベント一覧で並べ替える) */}
      <div className="flex flex-wrap gap-3">
        <div className="flex-1 min-w-0">
          <Label>日付</Label>
          <input
            type="date"
            value={date}
            onChange={e => setDate(e.target.value)}
            className="w-full bg-slate-700 text-white text-sm rounded px-3 py-1.5 border border-slate-600 focus:border-blue-400 outline-none"
          />
        </div>
        <div className="w-full">
          <Label>説明</Label>
          <input
            type="text"
            value={label}
            onChange={e => setLabel(e.target.value)}
            className="w-full bg-slate-700 text-white text-sm rounded px-3 py-1.5 border border-slate-600 focus:border-blue-400 outline-none"
          />
        </div>
      </div>

      {/* 駅名の位置: このイベントの時点で駅名を動かす */}
      <div className="rounded-lg border border-slate-700 p-3 space-y-2">
        <div className="flex items-center gap-2">
          <button
            onClick={() => { setLabelMode(v => !v); setLinkingId(null) }}
            aria-pressed={labelMode}
            className={`text-sm px-3 py-1.5 rounded ${labelMode ? 'bg-blue-600 text-white font-medium' : 'bg-slate-700 text-slate-200 hover:bg-slate-600'}`}
          >
            {labelMode ? '駅名・路線記号の位置の編集を終える' : '駅名・路線記号の位置を編集'}
          </button>
        </div>
        {/* このイベントで、前のイベントから変えたもの。✕ で、このイベントでの変更を取り消す(前の状態に戻る) */}
        {(labelOffsets || badgeOffsets || badgeShown) && (
          <ul className="space-y-1">
            {[
              ...Object.keys(labelOffs).map(id => ({
                key: `l:${id}`, text: `駅名「${nowStations.find(x => x.id === id)?.name ?? '(無くなった駅)'}」の位置`,
                remove: () => setLabelOffs(prev => { const next = { ...prev }; delete next[id]; return next }),
              })),
              ...Object.keys(badgeOffs).map(key => ({
                key: `b:${key}`, text: `路線記号 ${badgeName(key)} の位置`,
                remove: () => setBadgeOffs(prev => { const next = { ...prev }; delete next[key]; return next }),
              })),
              ...Object.entries(badgeVis).map(([key, shown]) => ({
                key: `v:${key}`, text: `路線記号 ${badgeName(key)} を${shown ? '表示' : '非表示'}`,
                remove: () => setBadgeVis(prev => { const next = { ...prev }; delete next[key]; return next }),
              })),
            ].map(row => (
              <li key={row.key} className="flex items-center gap-2 bg-slate-700/60 rounded px-2 py-1">
                <span className="flex-1 min-w-0 text-xs text-slate-200 truncate">{row.text}</span>
                <button onClick={row.remove} aria-label={`${row.text}の変更を取り消す`} title="このイベントでの変更を取り消す"
                  className="text-red-400 hover:text-red-300 text-xs px-1">✕</button>
              </li>
            ))}
          </ul>
        )}
        <p className="text-xs text-slate-500 leading-relaxed">
          右の地図で駅名・路線記号(路線の両端に出る記号)をドラッグすると、このイベントの時点からの位置になります。
          前からある駅を動かした場合、再生時はこのイベントの始めに駅名が新しい位置へ移動します。
          路線記号は、最初は非表示です(地図に薄く出ます)。選んで「表示する」を押した端にだけ出ます。動かすと、いったん消えてから新しい位置に出ます。
        </p>
      </div>

      {/* カメラ: 再生時に、動いている場所を追跡するか、全体を映すか */}
      <div>
        <Label>再生時のカメラ</Label>
        {canFollow(event) ? (
          <ToggleGroup value={camera} onChange={setCamera}
            options={[
              { value: 'follow',   label: '追跡(拡大して追う)' },
              { value: 'overview', label: '全体表示' },
            ]} />
        ) : (
          <p className="text-xs text-slate-400">このイベントは全体表示で再生します(一度に切り替わるため、追跡はできません)</p>
        )}
      </div>

      {/* 凡例の順番: このイベントが終わった時点の並び */}
      {(() => {
        const entries = legendEntriesAt(pvEvents, afterState.activeLines.map(al => al.line), event.date, event.orderIndex)
        if (entries.length < 2 && !legendOrder) return null
        const move = (i: number, d: -1 | 1) => {
          const next = [...entries]
          ;[next[i], next[i + d]] = [next[i + d], next[i]]
          setLegendOrder(next.flatMap(en => en.rootIds))
        }
        return (
          <div>
            <Label>凡例の順番（このイベントが終わった時点）</Label>
            <div className="space-y-1">
              {entries.map((en, i) => (
                <div key={en.sig} className="flex items-center gap-2 bg-slate-700 rounded px-2 py-1">
                  <LineBadge line={en.line} size={20} />
                  <span className="text-sm text-white flex-1 truncate">{en.line.name}</span>
                  <button onClick={() => move(i, -1)} disabled={i === 0}
                    className="text-xs text-slate-300 hover:text-white disabled:opacity-30 px-1.5">▲</button>
                  <button onClick={() => move(i, 1)} disabled={i === entries.length - 1}
                    className="text-xs text-slate-300 hover:text-white disabled:opacity-30 px-1.5">▼</button>
                </div>
              ))}
            </div>
            <p className="text-xs text-slate-500 leading-relaxed mt-1">
              {legendOrder
                ? 'このイベントで順番を決めています。以降のイベントで決め直すまで、この順番になります。'
                : '前のイベントの順番のままです(決めていなければ、最初に登場した順)。▲▼で動かすと、このイベントで順番を決めます。'}
              再生時、順番が変わる項目は、このイベントのアニメーションの開始と同時に動きます。
              {legendOrder && (
                <button onClick={() => setLegendOrder(undefined)} className="ml-1 text-slate-300 hover:text-white underline">
                  このイベントでは決めない
                </button>
              )}
            </p>
          </div>
        )
      })()}

      {/* 右の地図で編集するもの: 路線設定 / 形状設定 / 既存編集 */}
      {!labelMode && (
        <div className="rounded-lg border border-slate-700 p-3 space-y-3">
          <div>
            <Label>右の地図で編集するもの</Label>
            <ToggleGroup
              value={mapMode}
              onChange={v => { setMapMode(v); setLinkingId(null) }}
              options={[
                { value: 'main' as const,  label: editsStations ? '路線設定' : canPlaceOpen ? '駅設定' : '表示のみ' },
                ...(editSegments.length > 0 || editsStations ? [{ value: 'shape' as const, label: '形状設定' }] : []),
                { value: 'move' as const, label: '既存編集' },
              ]}
            />
            {editsStations && (
              <p className="text-xs text-slate-500 leading-relaxed mt-1">
                「路線設定」: 駅・路線の追加、削除、編集。別の路線が通る駅から、その路線の駅へドラッグすると、その間をなぞって塗り替えます。<br />
                「形状設定」: このイベントでできる駅をドラッグで動かし、曲がり点で線の形を整えます。<br />
                「既存編集」: 前からある駅・線を、このイベントで動かします。
              </p>
            )}
          </div>
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="text-xs text-slate-400 flex-1">
                このイベントでの移動: {Object.keys(moves).length} 駅 ／ 形の変更 {moveSegs.length} 駅間
              </span>
              {(stationMoves || moveSegs.length > 0) && (
                <button onClick={() => { setMoves({}); setMoveSegs([]) }} className="text-xs text-slate-300 hover:text-white underline">
                  移動を取り消す
                </button>
              )}
            </div>
            <p className="text-xs text-slate-500 leading-relaxed">
              「既存編集」にすると、右の地図で前からある駅をドラッグして動かし、全路線の曲がり点の追加・移動・設定ができます。
              乗換駅は路線ごとに別の駅なので、動くのはつかんだ1駅だけです(ほかの路線の駅は元の位置に残ります)。
              再生時は、まず線や駅が新しい位置へ動き、そのあとでこのイベントのアニメーションが始まります。
            </p>
            {moveMode && (
              <div>
                <Label>動かす路線</Label>
                <select value={moveLine ? moveLineId : ''} onChange={e => setMoveLineId(e.target.value)}
                  className="w-full bg-slate-700 text-white text-sm rounded px-2 py-1.5 border border-slate-600 focus:border-blue-400 outline-none">
                  <option value="">すべての路線</option>
                  {mapState.activeLines.map(al => <option key={al.line.id} value={al.line.id}>{al.line.name}</option>)}
                </select>
                <p className="text-xs text-slate-500 leading-relaxed mt-1">
                  路線を選ぶと、その路線の駅と線だけを操作できます。駅や線が重なっている場所では、路線を選んでから動かしてください。
                </p>
              </div>
            )}
          </div>
          {editSegments.length > 0 && (<>
          <div>
            <Label>路線タイプ（このイベントでできる {editSegments.length} 駅間すべて）</Label>
            <select
              value={wholeStyle}
              onChange={e => { if (e.target.value) setWholeStyle(e.target.value as LineStyleKind) }}
              className="w-full bg-slate-700 text-white text-sm rounded px-3 py-1.5 border border-slate-600 focus:border-blue-400 outline-none"
            >
              {wholeStyle === '' && <option value="">(駅間ごとに設定)</option>}
              {LINE_STYLE_KINDS.map(k => <option key={k} value={k}>{LINE_STYLE_LABELS[k]}</option>)}
            </select>
          </div>
          <p className="text-xs text-slate-500 leading-relaxed">
            「形状設定」にすると、右の地図で路線上をクリックして曲がり点を置き、形を整えられます。
            駅や曲がり点を選ぶと、そこから先の路線タイプを個別に変えられます。変更は「保存」で反映されます。
          </p>
          </>)}
        </div>
      )}

      {/* line_open / line_extend: このイベントの駅(追加・削除・移動) */}
      {editsStations && mapMode === 'main' && (
        <div>
          <Label>{event.type === 'line_open' ? '路線の駅' : '延伸する駅'}（{stIds.length}駅）</Label>
          <ol className="space-y-1">
            {stIds.map((id, i) => {
              const s = pvStations.find(x => x.id === id)
              const isNew = addedStations.some(x => x.id === id)
              const shared = isSharedId(id)     // 他路線と同じ駅(同じ座標)を共有している
              const linked = inLinkGroup(id)    // 別座標の駅と「同じ駅」として結ばれている
              const isSel = selSt === id
              return (
                <li
                  key={id}
                  onClick={() => setSelSt(prev => (prev === id ? null : id))}
                  className={`rounded px-2 py-1 cursor-pointer
                    ${isSel ? 'bg-blue-900/60 ring-1 ring-blue-500' : 'bg-slate-700'}`}
                >
                  <div className="flex items-center gap-2">
                    <span className="text-slate-400 text-xs w-4">{i + 1}</span>
                    <span className="flex-1 text-white text-sm truncate">{shownName(id) ?? id}</span>
                    {shared && <span className="text-xs text-amber-300 shrink-0">他路線と共有</span>}
                    {linked && <span className="text-xs text-purple-300 shrink-0">別座標の乗換駅</span>}
                    {takeoversAt(id).length > 0 && <span className="text-xs text-fuchsia-300 shrink-0">置き換え区間</span>}
                    {isNew && !shared && <span className="text-xs text-yellow-400 shrink-0">新規</span>}
                    <button
                      onClick={e => { e.stopPropagation(); setSusIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id])) }}
                      aria-pressed={susIds.includes(id)}
                      title="休止駅として開業する(灰色で表示)"
                      className={`text-xs px-1.5 py-0.5 rounded shrink-0 ${susIds.includes(id) ? 'bg-slate-400 text-slate-900 font-medium' : 'bg-slate-600 text-slate-400 hover:text-white'}`}
                    >
                      休止
                    </button>
                    <button
                      onClick={e => { e.stopPropagation(); removeStation(id) }}
                      aria-label={`${s?.name ?? '駅'}を削除`}
                      className="text-red-400 hover:text-red-300 text-xs px-1"
                    >
                      ✕
                    </button>
                  </div>
                  {/* 選択中の駅: 乗換駅の分離・設定 */}
                  {isSel && (
                    <div className="flex flex-wrap items-center gap-2 mt-1.5 pl-6" onClick={e => e.stopPropagation()}>
                      {/* このイベントでできる駅: 駅名・読みを編集できる(別座標の乗換駅は、相手の駅と駅名が共通) */}
                      {arisesHere(id) && (!s?.linkedTo || s.ownName) && nameFields(id)}
                      {/* 後からできた路線の駅: 結んだ先の駅の駅名を引き継ぐ。独自の駅名にすると、この駅の駅名も路線図に出る */}
                      {arisesHere(id) && s?.linkedTo && (
                        <label className="flex items-center gap-1.5 w-full text-xs text-slate-300">
                          <input type="checkbox" checked={!!s.ownName}
                            onChange={e => patchStation(id, { ownName: e.target.checked || undefined })} />
                          独自の駅名を持つ
                          {!s.ownName && <span className="text-slate-500 truncate">(オフ: 「{s.name}」を引き継ぎ、駅名は出さない)</span>}
                        </label>
                      )}
                      {linked && s && (() => {
                        // 乗換駅の中のまとまり(サブグループ): 同じまとまりの駅は1つの印になり、まとまりどうしは黒線でつながる
                        const mine = partOf(s)
                        const parts = otherParts(id)
                        const alone = !parts.some(p => p.key === mine)
                        const btn = (on: boolean) => `text-xs px-2 py-0.5 rounded ${on ? 'bg-blue-600 text-white font-medium' : 'bg-slate-600 text-slate-300 hover:text-white'}`
                        return (
                          <div className="w-full">
                            <div className="flex flex-wrap items-center gap-1">
                              <span className="text-xs text-slate-400 mr-1">乗換駅のまとまり</span>
                              {parts.map(p => (
                                <button key={p.key} onClick={() => setTransferPart(id, p.key)} aria-pressed={p.key === mine} className={btn(p.key === mine)}>
                                  {p.label} とまとめる
                                </button>
                              ))}
                              <button onClick={() => setTransferPart(id, null)} aria-pressed={alone} className={btn(alone)}>
                                単独(黒線でつなぐ)
                              </button>
                            </div>
                            <p className="text-[11px] text-slate-500 mt-0.5">
                              まとまりに2路線以上あれば四角、1路線だけなら丸になります。まとまりどうしは黒線でつながります。
                            </p>
                          </div>
                        )
                      })()}
                      {(shared || linked) && (
                        <button
                          onClick={() => { setLinkingId(null); separateStation(id) }}
                          title={shared
                            ? 'この路線専用の駅にします。他路線側の駅は動きません'
                            : '「同じ駅」の扱いを解除して、独立した駅にします'}
                          className="text-xs px-2 py-0.5 rounded bg-amber-700 hover:bg-amber-600 text-white"
                        >
                          分離
                        </button>
                      )}
                      {!linked && (linkingId === id ? (
                        <>
                          <span className="text-xs text-purple-200">相手の駅を地図でクリック</span>
                          <button onClick={() => setLinkingId(null)} className="text-xs text-slate-300 hover:text-white">キャンセル</button>
                        </>
                      ) : (
                        <button
                          onClick={() => setLinkingId(id)}
                          title="別の座標にある駅と同じ駅として扱い、両方をつないだ乗換駅アイコンで描きます"
                          className="text-xs px-2 py-0.5 rounded bg-purple-700 hover:bg-purple-600 text-white"
                        >
                          別座標の乗換駅にする
                        </button>
                      ))}
                    </div>
                  )}
                </li>
              )
            })}
          </ol>
          <p className="text-xs text-slate-500 mt-2 leading-relaxed">
            右の地図で、この路線の上をクリックするとその位置(両端の駅の間)に駅を追加し、
            それ以外の場所をクリックすると終点の先に駅を追加します。駅はドラッグで移動、一覧の ✕ で削除できます。
            乗換駅の駅名は、最初にできた路線の駅で決めます(後からできた路線の駅は引き継ぎます。「独自の駅名を持つ」で路線ごとの駅名も出せます)。
            駅を選ぶと、このイベントでできる駅の駅名・読みの編集や、乗換駅の見た目の切り替え、乗換駅の「分離」(他路線の駅を動かさずに、この路線の駅だけ動かせるようにする)や
            「別座標の乗換駅にする」が使えます。変更は「保存」で反映されます。
          </p>
        </div>
      )}

      {/* line_open: animation direction */}
      {event.type === 'line_open' && (
        <div>
          <Label>アニメーション開始端</Label>
          <ToggleGroup
            value={animDir}
            onChange={setAnimDir}
            options={[
              // 編集中の駅の並び(追加・削除を反映)の両端
              { value: 'start', label: shownName(stIds[0]) ?? startStName },
              { value: 'end',   label: shownName(stIds[stIds.length - 1]) ?? endStName },
            ]}
          />
        </div>
      )}

      {/* line_extend: extension direction + anim */}
      {event.type === 'line_extend' && (
        <>
          <div>
            <Label>延伸方向</Label>
            <ToggleGroup value={extDir} onChange={setExtDir}
              options={[
                { value: 'start', label: '始点方向に延伸' },
                { value: 'end',   label: '終点方向に延伸' },
              ]} />
          </div>
          <div>
            <Label>アニメーション開始端</Label>
            <ToggleGroup value={extAnimFrom} onChange={setExtAnimFrom}
              options={[
                { value: 'junction', label: junctionStName },
                { value: 'tip',      label: tipStName },
              ]} />
          </div>
        </>
      )}

      {/* line_close: anim direction */}
      {event.type === 'line_close' && (
        <div>
          <Label>消去開始端</Label>
          <ToggleGroup value={closeAnimDir} onChange={setCloseAnimDir}
            options={[
              { value: 'start', label: clStartStName },
              { value: 'end',   label: clEndStName },
            ]} />
        </div>
      )}

      {/* section_close: 廃止区間と、消去アニメーションを始める側 */}
      {event.type === 'section_close' && (
        <div>
          <Label>廃止区間: {stName(event.fromStationId)} 〜 {stName(event.toStationId)} ／ 消去アニメーションを始める側</Label>
          <ToggleGroup value={eraseFrom} onChange={setEraseFrom}
            options={[
              { value: 'start', label: stName(event.fromStationId) || '始点側' },
              { value: 'end',   label: stName(event.toStationId) || '終点側' },
            ]} />
        </div>
      )}

      {/* line_style_change: 区間と新しい路線タイプ */}
      {event.type === 'line_style_change' && (
        <div>
          <Label>区間: {stName(event.fromStationId)}{event.fromPoint ? 'の先の点' : ''} 〜 {stName(event.toStationId)}{event.toPoint ? 'の手前の点' : ''} ／ 新しい路線タイプ</Label>
          <select
            value={lineStyle}
            onChange={e => setLineStyle(e.target.value as LineStyleKind)}
            className="w-full bg-slate-700 text-white text-sm rounded px-3 py-1.5 border border-slate-600 focus:border-blue-400 outline-none"
          >
            {LINE_STYLE_KINDS.map(k => <option key={k} value={k}>{LINE_STYLE_LABELS[k]}</option>)}
          </select>
          {(() => {
            // 環状線: どちら周りの区間か(通る駅の名前で選ぶ)
            const choices = loopChoices(lineIdsBefore, styleSpec)
            if (choices.length !== 2) return null
            const fromName = `${stName(event.fromStationId)}${event.fromPoint ? 'の先の点' : ''}`, toName = `${stName(event.toStationId)}${event.toPoint ? 'の手前の点' : ''}`
            return (
              <div className="mt-3 space-y-1">
                <Label>環状線: どちら周りの区間か</Label>
                {choices.map(c => {
                  const mid = c.stations.filter(id => !(id === event.fromStationId && !event.fromPoint) && !(id === event.toStationId && !event.toPoint)).map(stName)
                  const shown = mid.length > 4 ? [...mid.slice(0, 2), '…', ...mid.slice(-2)] : mid
                  const ends = c.wrap ? [toName, fromName] : [fromName, toName]
                  return (
                    <button key={String(c.wrap)} onClick={() => setStyleWrap(c.wrap)} aria-pressed={styleWrap === c.wrap}
                      className={`w-full text-left text-xs rounded px-2 py-1 ${styleWrap === c.wrap ? 'bg-blue-600 text-white' : 'bg-slate-700 text-slate-300 hover:bg-slate-600'}`}>
                      {[ends[0], ...shown, ends[1]].join(' → ')}
                    </button>
                  )
                })}
              </div>
            )
          })()}
          <div className="mt-3">
            <Label>アニメーション開始端</Label>
            <ToggleGroup value={styleAnimFrom} onChange={setStyleAnimFrom}
              options={[
                { value: 'start', label: `${stName(event.fromStationId)}${event.fromPoint ? 'の先の点' : ''}` || '始点側' },
                { value: 'end',   label: `${stName(event.toStationId)}${event.toPoint ? 'の手前の点' : ''}` || '終点側' },
              ]} />
          </div>
        </div>
      )}

      {/* 駅の変更: 駅の変更イベントの各駅 */}
      {event.type === 'station_change' && (
        <div>
          <Label>変更する駅（{rows.length}駅。右の地図で駅をクリックして追加）</Label>
          <StationChangeRows rows={rows} onChange={setRows} nameOf={beforeName} transferOf={transferOf} />
        </div>
      )}

      {/* 開業する駅: 駅開業イベントの各駅 / 路線タイプ変更と同時に開業する駅 */}
      {(event.type === 'station_open' || (canPlaceOpen && mapMode === 'main' && !labelMode) || opens.length > 0) && (
        <div className="space-y-2">
          <Label>{event.type === 'station_open' ? '開業する駅' : event.type === 'line_style_change' ? 'この区間に同時に開業する駅' : '別の路線に同時に開業する乗換駅'}（{opens.length}駅{canPlaceOpen ? '。右の地図で線の上をクリックして追加' : ''}）</Label>
          {opens.length === 0 && <p className="text-xs text-slate-500">なし</p>}
          {opens.map(o => (
            <div key={o.stationId} className="bg-slate-700/50 rounded-lg p-2 space-y-1.5">
              <div className="flex items-center gap-2">
                <span className="flex-1 min-w-0 text-sm text-white font-medium truncate">
                  {shownName(o.stationId) ?? ''}
                  <span className="text-xs text-slate-400 font-normal ml-2">
                    {(event.type === 'station_open' || (isLineEvent(event) && o.lineId !== event.lineId)) && `${allLines.find(l => l.id === o.lineId)?.name ?? ''} ／ `}
                    {o.afterStationId ? `${shownName(o.afterStationId) ?? ''} の次` : '先頭'}
                  </span>
                </span>
                <button
                  onClick={() => setOpens(opens.map(x => (x.stationId === o.stationId ? { ...x, suspended: !x.suspended || undefined } : x)))}
                  aria-pressed={!!o.suspended} title="休止駅として開業する(灰色で表示)"
                  className={`text-xs px-1.5 py-0.5 rounded shrink-0 ${o.suspended ? 'bg-slate-400 text-slate-900 font-medium' : 'bg-slate-600 text-slate-400 hover:text-white'}`}>
                  休止
                </button>
                <button onClick={() => removeOpen(o.stationId)}
                  aria-label={`${shownName(o.stationId) ?? '駅'}を削除`}
                  className="text-red-400 hover:text-red-300 text-xs px-1">✕</button>
              </div>
              {arisesHere(o.stationId) && pvStations.find(x => x.id === o.stationId)?.linkedTo
                ? (() => {
                  const ls = pvStations.find(x => x.id === o.stationId)!
                  return (
                    <>
                      <label className="flex items-center gap-1.5 w-full text-xs text-purple-300">
                        <input type="checkbox" checked={!!ls.ownName}
                          onChange={e => patchStation(o.stationId, { ownName: e.target.checked || undefined })} />
                        乗換駅: 独自の駅名を持つ
                        {!ls.ownName && <span className="text-slate-500 truncate">(オフ: 別の路線の「{ls.name}」と駅名が共通)</span>}
                      </label>
                      {ls.ownName && nameFields(o.stationId)}
                    </>
                  )
                })()
                : arisesHere(o.stationId)
                ? nameFields(o.stationId)
                : <p className="text-xs text-slate-500">以前からある駅のため、駅名はここでは変更できません(「駅の変更」を使います)</p>}
            </div>
          ))}
        </div>
      )}

      {/* 路線のイベントと同時に行う駅の変更・廃止 */}
      {isLineEvent(event) && opCandidateIds.length > 0 && (
        <div>
          <Label>同時に行う駅の変更（この区間の駅。任意）</Label>
          <StationChangeRows
            rows={rows.filter(r => opCandidateIds.includes(r.stationId))}
            onChange={setRows} nameOf={beforeName}
            candidates={opCandidateIds.map(id => { const st = stationsBefore.find(x => x.id === id); return { id, name: nodeName(id, st?.name ?? id), reading: st?.reading } })}
            allowClose={opCanClose} transferOf={transferOf}
          />
          <p className="text-xs text-slate-500 mt-1 leading-relaxed">
            再生時は、線のアニメーションがその駅に届いたときに駅が変化します。
          </p>
        </div>
      )}

      {/* Actions */}
      <div className="flex gap-2 pt-1">
        <button
          onClick={onCancel}
          className="flex-1 text-sm bg-slate-700 hover:bg-slate-600 rounded-lg py-2"
        >
          キャンセル
        </button>
        <button
          onClick={handleSave}
          className="flex-1 text-sm bg-green-600 hover:bg-green-500 rounded-lg py-2 font-medium"
        >
          保存
        </button>
      </div>
    </div>
  )
}
