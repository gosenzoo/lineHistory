'use client'

import { useState } from 'react'
import { createPortal } from 'react-dom'
import type { RailwayData, RailwayEvent, Line, LineStyleKind, StationStateKind, LineSegmentGeometry } from '@/lib/types'
import { LINE_STYLE_KINDS, LINE_STYLE_LABELS } from '@/lib/types'
import { computeMapState, stationsAt, geometriesAt } from '@/lib/engine'
import { buildLinePoints, nearestOnLine, locateOnLine } from '@/lib/geometry'
import { getMapStyle } from '@/lib/mapStyle'
import MapEditor, { type PendingStation, type MapEditorMode, type SegmentRef } from './MapEditor'

// ── Helpers ────────────────────────────────────────────────────

function genId() {
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

const EVENT_TYPES: RailwayEvent['type'][] = [
  'line_open', 'line_extend', 'station_open',
  'line_close', 'station_close', 'station_change', 'line_style_change', 'section_replace',
]

const EVENT_TYPE_LABELS: Record<RailwayEvent['type'], string> = {
  line_open:       '路線開業',
  station_open:    '駅開業',
  line_extend:     '路線延伸',
  line_close:      '廃線',
  station_close:   '廃駅',
  section_close:   '区間廃止',
  station_change:  '駅の変更(駅名・状態)',
  line_style_change: '路線タイプ変更',
  section_replace: '区間改編',
}

// ── Wizard state ───────────────────────────────────────────────

interface SectionDef {
  sectionId: string
  useExisting: boolean
  existingLineId: string
  newLineName: string
  newLineColor: string
}

interface WizardState {
  date: string
  type: RailwayEvent['type'] | ''
  label: string
  pendingStations: PendingStation[]

  // Unified line open/extend
  lineExistingId: string            // 既存路線ID ('' = 新規路線)
  lineNewName: string               // 新規路線名
  lineNewColor: string              // 新規路線色
  lineJunctionId: string | null     // 延伸起点駅 (既存路線選択時のみ)
  lineStationIds: string[]          // 追加する駅 (新規の場合は全駅)
  lineAnimDir: 'start' | 'end'      // 新規路線のアニメーション開始端
  lineExtAnimFrom: 'junction' | 'tip'  // 延伸のアニメーション開始端
  lineStyle: LineStyleKind          // 開業・延伸する区間の路線タイプ
  lineSuspendedIds: string[]        // 休止駅として開業する駅

  lsLineId: string                  // 路線タイプ変更: 対象の路線
  lsEnds: LsEnd[]                   // 区間の両端(選んだ順。駅、または線の途中の点)
  lsStyle: LineStyleKind            // 新しい路線タイプ

  soLineId: string
  soAfterStationId: string | null
  soStationId: string

  clLineId: string
  clAnimDirection: 'start' | 'end'
  clPartial: boolean                // true = 一部区間だけ廃止
  clFromId: string | null           // 廃止区間の両端の駅(選んだ順)
  clToId: string | null

  scStationId: string

  rnStationId: string               // 駅の変更: 対象の駅
  rnName: string                    // 変更後の駅名(空欄 = 変えない)
  rnReading: string                 // 変更後の読み(任意)
  rnState: StationStateKind | ''    // 変更後の状態('' = 変えない)
  scAllLines: boolean
  scLineIds: string[]

  srOldLineId: string
  srSections: SectionDef[]
  srAssignments: Record<string, string>
}

// date: 日付の初期値(省略時は今日)
function initState(date?: string): WizardState {
  return {
    date: date ?? new Date().toISOString().slice(0, 10),
    type: '',
    label: '',
    pendingStations: [],
    lineExistingId: '',
    lineNewName: '',
    lineNewColor: '#3B82F6',
    lineJunctionId: null,
    lineStationIds: [],
    lineAnimDir: 'start',
    lineExtAnimFrom: 'junction',
    lineStyle: 'normal',
    lineSuspendedIds: [],
    lsLineId: '',
    lsEnds: [],
    lsStyle: 'suspended',
    soLineId: '',
    soAfterStationId: null,
    soStationId: '',
    clLineId: '',
    clAnimDirection: 'end',
    clPartial: false,
    clFromId: null,
    clToId: null,
    scStationId: '',
    rnStationId: '',
    rnName: '',
    rnReading: '',
    rnState: '',
    scAllLines: true,
    scLineIds: [],
    srOldLineId: '',
    srSections: [
      { sectionId: genId(), useExisting: false, existingLineId: '', newLineName: '', newLineColor: '#EF4444' },
      { sectionId: genId(), useExisting: false, existingLineId: '', newLineName: '', newLineColor: '#3B82F6' },
    ],
    srAssignments: {},
  }
}

// ── Small UI parts ─────────────────────────────────────────────

function Label({ children }: { children: React.ReactNode }) {
  return <label className="block text-xs text-slate-400 mb-1">{children}</label>
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <Label>{label}</Label>
      {children}
    </div>
  )
}

function Inp({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder?: string }) {
  return (
    <input
      type="text"
      value={value}
      onChange={e => onChange(e.target.value)}
      placeholder={placeholder}
      className="w-full bg-slate-700 text-white text-sm rounded px-3 py-1.5 border border-slate-600 focus:border-blue-400 outline-none"
    />
  )
}

function Sel({ value, onChange, children }: { value: string; onChange: (v: string) => void; children: React.ReactNode }) {
  return (
    <select
      value={value}
      onChange={e => onChange(e.target.value)}
      className="w-full bg-slate-700 text-white text-sm rounded px-3 py-1.5 border border-slate-600 focus:border-blue-400 outline-none"
    >
      {children}
    </select>
  )
}

function LineSelector({ lines, value, onChange, placeholder = '路線を選択' }: { lines: Line[]; value: string; onChange: (v: string) => void; placeholder?: string }) {
  return (
    <Sel value={value} onChange={onChange}>
      <option value="">{placeholder}</option>
      {lines.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
    </Sel>
  )
}

function StationOrderList({ stationIds, allStations, pendingStations, onReorder, onRemove, suspendedIds, onToggleSuspended }: {
  stationIds: string[]
  allStations: { id: string; name: string }[]
  pendingStations: PendingStation[]
  onReorder: (ids: string[]) => void
  onRemove: (id: string) => void
  suspendedIds: string[]                    // 休止駅として開業する駅
  onToggleSuspended: (id: string) => void
}) {
  const nameOf = (id: string) =>
    allStations.find(s => s.id === id)?.name ?? pendingStations.find(s => s.id === id)?.name ?? id

  function move(idx: number, dir: -1 | 1) {
    const next = [...stationIds]
    const swap = idx + dir
    if (swap < 0 || swap >= next.length) return
    ;[next[idx], next[swap]] = [next[swap], next[idx]]
    onReorder(next)
  }

  if (stationIds.length === 0) return <p className="text-slate-500 text-xs">右の地図をクリックして駅を追加</p>

  return (
    <ol className="space-y-1">
      {stationIds.map((id, i) => (
        <li key={id} className="flex items-center gap-2 bg-slate-700 rounded px-2 py-1">
          <span className="text-slate-400 text-xs w-4">{i + 1}</span>
          <span className="flex-1 text-white text-sm">{nameOf(id)}</span>
          <button onClick={() => onToggleSuspended(id)} aria-pressed={suspendedIds.includes(id)}
            title="休止駅として開業する(灰色で表示)"
            className={`text-xs px-1.5 py-0.5 rounded ${suspendedIds.includes(id) ? 'bg-slate-400 text-slate-900 font-medium' : 'bg-slate-600 text-slate-400 hover:text-white'}`}>
            休止
          </button>
          <button onClick={() => move(i, -1)} disabled={i === 0} className="text-slate-400 hover:text-white disabled:opacity-20 text-xs px-1">↑</button>
          <button onClick={() => move(i, 1)} disabled={i === stationIds.length - 1} className="text-slate-400 hover:text-white disabled:opacity-20 text-xs px-1">↓</button>
          <button onClick={() => onRemove(id)} className="text-red-400 hover:text-red-300 text-xs px-1">✕</button>
        </li>
      ))}
    </ol>
  )
}

// 路線タイプ変更の区間の端: 駅、または線の途中の点(その点がある駅間つき)
type LsEnd =
  | { stationId: string }
  | { point: { x: number; y: number }; fromStationId: string; toStationId: string }

// ── Main component ─────────────────────────────────────────────

interface Props {
  data: RailwayData
  onSave: (data: RailwayData) => void
  onCancel: () => void
  mapHost: HTMLElement | null   // 地図を描く先(右側のキャンバス領域)
}

// 路線タイプの選択
function StyleSelect({ value, onChange }: { value: LineStyleKind; onChange: (v: LineStyleKind) => void }) {
  return (
    <Sel value={value} onChange={v => onChange(v as LineStyleKind)}>
      {LINE_STYLE_KINDS.map(k => <option key={k} value={k}>{LINE_STYLE_LABELS[k]}</option>)}
    </Sel>
  )
}

export default function EventWizard({ data, onSave, onCancel, mapHost }: Props) {
  // 日付の初期値は、登録済みのイベントのうち最も新しい日付(イベントがなければ今日)
  const [w, setW] = useState<WizardState>(() =>
    initState(data.events.reduce<string | undefined>((max, e) => (max === undefined || e.date > max ? e.date : max), undefined)))
  const patch = (p: Partial<WizardState>) => setW(prev => ({ ...prev, ...p }))

  // 地図に出すのは、入力した日付の時点の路線(当日のイベントも反映。新しいイベントは同じ日の既存イベントの後に入る)
  const previewDate = w.date || '1899-12-31'
  // 駅名はその日付の時点のもの(それまでの駅名変更を反映)
  const datedStations = stationsAt(data.stations, data.events, previewDate)
  const allStations = [...datedStations, ...w.pendingStations]
  const mapState = computeMapState(allStations, data.lines, data.events, previewDate)
  const geometries = geometriesAt(data, previewDate)   // その日付の時点の路線の形
  const activeStationsOnLine = (lineId: string) =>
    mapState.activeLines.find(al => al.line.id === lineId)?.stationIds ?? []
  // その日付の時点で存在する路線(延伸・駅開業・廃線などの対象になる)
  const activeLines = mapState.activeLines.map(al => al.line)
  // 駅 id を端(始点か終点)に持つ路線
  const linesEndingAt = (stationId: string) =>
    mapState.activeLines
      .filter(al => al.stationIds[0] === stationId || al.stationIds[al.stationIds.length - 1] === stationId)
      .map(al => al.line.id)

  const toggleLineStation = (id: string) =>
    patch({ lineStationIds: w.lineStationIds.includes(id)
      ? w.lineStationIds.filter(x => x !== id)
      : [...w.lineStationIds, id] })

  // 区間改編: 対象路線を選ぶ(全駅をひとまず区間1に割り当てる)
  function selectOldLine(lineId: string) {
    const stIds = activeStationsOnLine(lineId)
    const defaultAssign: Record<string, string> = {}
    stIds.forEach(sid => { defaultAssign[sid] = w.srSections[0]?.sectionId ?? '' })
    patch({ srOldLineId: lineId, srAssignments: defaultAssign })
  }

  // ── Map interactions ──

  function handleStationClick(id: string) {
    switch (w.type) {
      case 'line_open':
        // 新規路線: 駅を順番に選択
        toggleLineStation(id)
        break
      case 'line_extend': {
        if (!w.lineJunctionId) {
          // まず端駅をクリック → 延伸する路線と起点が決まる
          const cands = linesEndingAt(id).filter(lid => !w.lineExistingId || lid === w.lineExistingId)
          if (cands.length > 0) patch({ lineExistingId: cands[0], lineJunctionId: id, lineStationIds: [] })
        } else if (id !== w.lineJunctionId) {
          // 次に、延伸先の駅を順番に選択
          toggleLineStation(id)
        }
        break
      }
      case 'station_open':
        patch({ soStationId: id })
        break
      case 'station_close':
        patch({ scStationId: id })
        break
      case 'line_style_change': {
        // 区間の両端を順にクリック(駅)
        if (!w.lsLineId || !activeStationsOnLine(w.lsLineId).includes(id)) break
        patch({ lsEnds: w.lsEnds.length === 1 ? [w.lsEnds[0], { stationId: id }] : [{ stationId: id }] })
        break
      }
      case 'station_change': {
        // 駅を選ぶ。変更後の読みは、今の読みを初期値にしておく
        const cur = allStations.find(s => s.id === id)
        patch({ rnStationId: id, rnReading: w.rnStationId === id ? w.rnReading : cur?.reading ?? '' })
        break
      }
      case 'line_close': {
        // 一部区間の廃止: 区間の両端の駅を順にクリック
        if (!w.clPartial || !w.clLineId || !activeStationsOnLine(w.clLineId).includes(id)) break
        if (!w.clFromId || w.clToId) patch({ clFromId: id, clToId: null })
        else if (id !== w.clFromId) patch({ clToId: id })
        break
      }
      case 'section_replace': {
        // 改編する路線の駅をクリック → 割り当て先の区間を順に切り替える
        if (!w.srOldLineId || !activeStationsOnLine(w.srOldLineId).includes(id)) break
        const secIds = w.srSections.map(sec => sec.sectionId)
        const next = secIds[(secIds.indexOf(w.srAssignments[id] ?? '') + 1) % secIds.length]
        patch({ srAssignments: { ...w.srAssignments, [id]: next } })
        break
      }
    }
  }

  // 路線の途中(区間)をクリックしたとき
  function handleSegmentClick(seg: SegmentRef, at: { x: number; y: number }) {
    switch (w.type) {
      case 'line_close':
        // 路線を選ぶ。一部区間の廃止では、クリックした駅間をそのまま廃止区間にする(駅クリックで広げられる)
        patch(w.clPartial
          ? { clLineId: seg.lineId, clFromId: seg.fromStationId, clToId: seg.toStationId }
          : { clLineId: seg.lineId, clFromId: null, clToId: null })
        break
      case 'line_style_change':
      {
        // 線の途中をクリック: その位置(線の上にぴったり乗せる)を区間の端にする
        const al = mapState.activeLines.find(l => l.line.id === seg.lineId)
        if (!al) break
        const pts = buildLinePoints(al.stationIds, new Map(allStations.map(st => [st.id, st])), geometries.find(g => g.lineId === seg.lineId))
        const end: LsEnd = { point: nearestOnLine(pts, at, getMapStyle(data.styleScale).scale), fromStationId: seg.fromStationId, toStationId: seg.toStationId }
        const sameLine = w.lsLineId === seg.lineId
        patch({ lsLineId: seg.lineId, lsEnds: sameLine && w.lsEnds.length === 1 ? [w.lsEnds[0], end] : [end] })
        break
      }
      case 'section_replace':
        selectOldLine(seg.lineId)
        break
      case 'station_open':
        // 路線をクリック: 駅を追加する路線を選ぶ(置きかけの駅は破棄する)
        patch({ soLineId: seg.lineId, soAfterStationId: null, soStationId: '', pendingStations: [] })
        break
    }
  }

  // 路線タイプ変更: 選んだ2つの端を路線上の並び順にそろえた区間。
  // fromId / toId は区間を挟む駅、fromPoint / toPoint は端が線の途中の点の場合の位置
  const lsSection = (() => {
    if (w.type !== 'line_style_change' || w.lsEnds.length < 2) return null
    const ids = activeStationsOnLine(w.lsLineId)
    // 並び順での位置(点は、その駅間の途中 = 手前の駅 + 0.5)
    const posOfEnd = (e: LsEnd) => {
      if ('stationId' in e) return ids.indexOf(e.stationId)
      const i = ids.indexOf(e.fromStationId)
      return i === -1 || ids[i + 1] !== e.toStationId ? -1 : i + 0.5
    }
    let [lo, hi] = w.lsEnds
    if (posOfEnd(lo) === -1 || posOfEnd(hi) === -1) return null
    if (posOfEnd(lo) > posOfEnd(hi)) [lo, hi] = [hi, lo]
    if ('stationId' in lo && 'stationId' in hi && lo.stationId === hi.stationId) return null
    return {
      fromId: 'stationId' in lo ? lo.stationId : lo.fromStationId,
      toId:   'stationId' in hi ? hi.stationId : hi.toStationId,
      fromPoint: 'point' in lo ? lo.point : undefined,
      toPoint:   'point' in hi ? hi.point : undefined,
    }
  })()
  // 区間の端の呼び名(駅名、または「A〜B間の点」)
  const lsEndName = (stationId: string | undefined, other: 'next' | 'prev', isPoint: boolean) => {
    const nm = (id?: string) => allStations.find(s => s.id === id)?.name ?? ''
    if (!isPoint) return nm(stationId)
    const ids = activeStationsOnLine(w.lsLineId)
    const i = ids.indexOf(stationId ?? '')
    const o = ids[other === 'next' ? i + 1 : i - 1]
    return other === 'next' ? `${nm(stationId)}〜${nm(o)}間の点` : `${nm(o)}〜${nm(stationId)}間の点`
  }
  const lsFromName = lsSection ? lsEndName(lsSection.fromId, 'next', !!lsSection.fromPoint) : ''
  const lsToName   = lsSection ? lsEndName(lsSection.toId, 'prev', !!lsSection.toPoint) : ''

  // 駅開業: 選んだ路線の線の上で、点にいちばん近い位置と、その直前の駅
  function soLocate(p: { x: number; y: number }): { x: number; y: number; afterStationId: string } | null {
    const al = mapState.activeLines.find(l => l.line.id === w.soLineId)
    if (!al) return null
    const stMap = new Map(allStations.map(st => [st.id, st]))
    const ids = al.stationIds.filter(id => stMap.has(id))
    if (ids.length < 2) return null
    const pts = buildLinePoints(ids, stMap, geometries.find(g => g.lineId === w.soLineId))
    const loc = locateOnLine(pts, p, getMapStyle(data.styleScale).scale)
    return { x: loc.x, y: loc.y, afterStationId: ids[loc.after] }
  }

  function handlePlace(name: string, x: number, y: number, reading?: string, seg?: SegmentRef, linkTo?: string) {
    // 駅開業: 選んだ路線の線の上に駅をぴったり乗せ(線の形を変えずに駅を置ける)、挿入位置もその位置から決める
    let soAfter: string | null = null
    if (w.type === 'station_open') {
      const loc = soLocate({ x, y })
      if (!loc) return   // 路線を選ぶまでは置けない
      ;({ x, y } = loc)
      soAfter = loc.afterStationId
    }
    // linkTo: 既存の駅と同じ駅として扱う(座標違いの乗換駅)
    const s: PendingStation = { id: genId(), name, x, y, reading, linkedTo: linkTo }
    switch (w.type) {
      case 'line_open':
      case 'line_extend':
        setW(prev => ({ ...prev, pendingStations: [...prev.pendingStations, s], lineStationIds: [...prev.lineStationIds, s.id] }))
        break
      case 'station_open':
        // 置き直した場合は、前に置いた駅と入れ替える
        setW(prev => ({ ...prev, pendingStations: [s], soStationId: s.id, soAfterStationId: soAfter }))
        break
    }
  }

  // 一部区間の廃止: 選んだ2駅を路線上の並び順にそろえた区間
  const clSection = (() => {
    if (w.type !== 'line_close' || !w.clPartial || !w.clFromId || !w.clToId) return null
    const ids = activeStationsOnLine(w.clLineId)
    const a = ids.indexOf(w.clFromId), b = ids.indexOf(w.clToId)
    if (a === -1 || b === -1 || a === b) return null
    const i = Math.min(a, b), j = Math.max(a, b)
    return {
      fromId: ids[i], toId: ids[j],
      whole: i === 0 && j === ids.length - 1,     // 全線にあたる
      headKeeps: i + 1 >= 2,                      // 手前側が路線として残る
      tailKeeps: ids.length - j >= 2,             // 先側が路線として残る
    }
  })()

  // ── Validate & Save ──

  function validate(): string | null {
    if (!w.date || !/^\d{4}-\d{2}-\d{2}$/.test(w.date)) return '日付を正しく入力してください'
    if (!w.type) return 'イベント種別を選択してください'
    switch (w.type) {
      case 'line_open':
        if (!w.lineNewName.trim()) return '路線名を入力してください'
        if (w.lineStationIds.length < 2) return '新規路線は駅を2つ以上選択してください'
        break
      case 'line_extend':
        if (!w.lineExistingId || !w.lineJunctionId) return '延伸の起点となる端駅を地図で選択してください'
        if (w.lineStationIds.length === 0) return '延伸先の駅を選択してください'
        break
      case 'station_open':
        if (!w.soLineId) return '路線を選択してください'
        if (!w.soStationId) return '開業する駅を選択してください'
        break
      case 'line_close':
        if (!w.clLineId) return '廃線にする路線を選択してください'
        if (w.clPartial && !clSection) return '廃止する区間の両端の駅を地図で選択してください'
        break
      case 'station_close':
        if (!w.scStationId) return '廃駅にする駅を選択してください'
        break
      case 'station_change':
        if (!w.rnStationId) return '変更する駅を地図で選択してください'
        if (!w.rnName.trim() && !w.rnState) return '変更後の駅名か、駅の状態を指定してください'
        break
      case 'line_style_change':
        if (!w.lsLineId) return '路線タイプを変更する路線を選択してください'
        if (!lsSection) return '路線タイプを変更する区間の両端(駅、または線の途中)を地図で選択してください'
        break
      case 'section_replace':
        if (!w.srOldLineId) return '改編する路線を選択してください'
        if (w.srSections.some(s => !s.useExisting && !s.newLineName.trim())) return '各区間の路線名を入力してください'
        if (Object.keys(w.srAssignments).length < activeStationsOnLine(w.srOldLineId).length)
          return 'すべての駅を区間に割り当ててください'
        break
    }
    return null
  }

  function handleSave() {
    const err = validate()
    if (err) { alert(err); return }

    const newStations = [...data.stations, ...w.pendingStations]
    let newLines = [...data.lines]
    let newEvents = [...data.events]
    let newGeometries = [...data.geometries]
    const date = w.date

    const sameDateEvents = newEvents.filter(e => e.date === date)
    const orderIndex = sameDateEvents.length === 0
      ? 0
      : Math.max(...sameDateEvents.map(e => e.orderIndex)) + 1

    const updateGeo = (lineId: string, p: Partial<import('@/lib/types').LineGeometry>) => {
      const exists = newGeometries.some(g => g.lineId === lineId)
      newGeometries = exists
        ? newGeometries.map(g => g.lineId === lineId ? { ...g, ...p } : g)
        : [...newGeometries, { lineId, segments: [], ...p }]
    }

    const autoLabel = (): string => {
      switch (w.type) {
        case 'line_open':   return `${w.lineNewName} 開業`
        case 'line_extend': return `${data.lines.find(l => l.id === w.lineExistingId)?.name} 延伸`
        case 'station_open': return `${allStations.find(s => s.id === w.soStationId)?.name} 開業`
        case 'line_close': {
          const name = data.lines.find(l => l.id === w.clLineId)?.name
          if (clSection && !clSection.whole) {
            const nm = (id: string) => allStations.find(s => s.id === id)?.name ?? ''
            return `${name} ${nm(clSection.fromId)}〜${nm(clSection.toId)} 廃止`
          }
          return `${name} 廃線`
        }
        case 'station_close': return `${allStations.find(s => s.id === w.scStationId)?.name} 廃駅`
        case 'station_change': {
          const cur = allStations.find(s => s.id === w.rnStationId)?.name
          const state = w.rnState === 'suspended' ? ' 休止' : w.rnState === 'active' ? ' 営業再開' : ''
          return w.rnName.trim() ? `${cur} → ${w.rnName.trim()} 改称${state}` : `${cur}${state}`
        }
        case 'line_style_change': {
          return `${data.lines.find(l => l.id === w.lsLineId)?.name} ${lsFromName}〜${lsToName} ${LINE_STYLE_LABELS[w.lsStyle]}に変更`
        }
        case 'section_replace': return `${data.lines.find(l => l.id === w.srOldLineId)?.name} 区間改編`
        default: return '(イベント)'
      }
    }
    const label = w.label.trim() || autoLabel()

    let event: RailwayEvent
    // 開業・延伸する区間の路線タイプ(通常以外なら、できる駅間すべてに設定する)
    // 休止駅として開業する駅(このイベントの駅に含まれるものだけ)
    const suspendedOf = (ids: string[]) => {
      const list = w.lineSuspendedIds.filter(id => ids.includes(id))
      return list.length > 0 ? list : undefined
    }
    const styledSegments = (ids: string[]): LineSegmentGeometry[] | undefined =>
      w.lineStyle === 'normal'
        ? undefined
        : ids.slice(0, -1).map((id, i) => ({ fromStationId: id, toStationId: ids[i + 1], waypoints: [], style: w.lineStyle }))

    switch (w.type) {
      case 'line_open': {
        // 新規路線を開業
        const lineId = genId()
        newLines = [...newLines, { id: lineId, name: w.lineNewName.trim(), color: w.lineNewColor }]
        event = { id: genId(), date, orderIndex, type: 'line_open', lineId, stationIds: w.lineStationIds, label,
          suspendedStationIds: suspendedOf(w.lineStationIds),
          segments: styledSegments(w.lineStationIds) }
        updateGeo(lineId, { animDirection: w.lineAnimDir })
        break
      }
      case 'line_extend': {
        // 既存路線を延伸。駅は起点から近い順に選んでいるので、始点側への延伸では並びを逆にする
        const lineIds = activeStationsOnLine(w.lineExistingId)
        const direction = w.lineJunctionId === lineIds[0] ? 'start' : 'end'
        const stationIds = direction === 'start' ? [...w.lineStationIds].reverse() : w.lineStationIds
        event = { id: genId(), date, orderIndex, type: 'line_extend', lineId: w.lineExistingId, stationIds, direction, label,
          suspendedStationIds: suspendedOf(stationIds),
          // 新しくできる駅間: 起点の駅と、延伸する駅(路線の並び順)
          segments: styledSegments(direction === 'start' ? [...stationIds, w.lineJunctionId!] : [w.lineJunctionId!, ...stationIds]) }
        updateGeo(w.lineExistingId, { extAnimFrom: w.lineExtAnimFrom })
        break
      }
      case 'station_open':
        event = { id: genId(), date, orderIndex, type: 'station_open', stationId: w.soStationId, lineId: w.soLineId, afterStationId: w.soAfterStationId, label }
        break
      case 'line_close':
        if (clSection && !clSection.whole) {
          // 一部区間の廃止。両側が路線として残るなら、後ろ側は同じ名前・色の別路線として扱う
          let tailLineId: string | undefined
          if (clSection.headKeeps && clSection.tailKeeps) {
            const src = data.lines.find(l => l.id === w.clLineId)
            if (src) {
              tailLineId = genId()
              newLines = [...newLines, { ...src, id: tailLineId, parentLineId: src.parentLineId ?? src.id }]
              // アニメーションの向きの設定を引き継ぐ(路線の形は、元の路線のものがそのまま使われる)
              const srcGeo = newGeometries.find(g => g.lineId === w.clLineId)
              if (srcGeo) newGeometries = [...newGeometries, { ...srcGeo, lineId: tailLineId, segments: [] }]
            }
          }
          event = {
            id: genId(), date, orderIndex, type: 'section_close', lineId: w.clLineId,
            fromStationId: clSection.fromId, toStationId: clSection.toId,
            tailLineId, eraseFrom: w.clAnimDirection, label,
          }
        } else {
          event = { id: genId(), date, orderIndex, type: 'line_close', lineId: w.clLineId, label }
          updateGeo(w.clLineId, { closeAnimDirection: w.clAnimDirection })
        }
        break
      case 'station_close':
        event = { id: genId(), date, orderIndex, type: 'station_close', stationId: w.scStationId, lineIds: w.scAllLines ? undefined : w.scLineIds, label }
        break
      case 'station_change':
        event = {
          id: genId(), date, orderIndex, type: 'station_change', stationId: w.rnStationId,
          newName: w.rnName.trim() || undefined,
          newReading: w.rnName.trim() ? w.rnReading.trim() || undefined : undefined,
          newState: w.rnState || undefined, label,
        }
        break
      case 'line_style_change':
        event = {
          id: genId(), date, orderIndex, type: 'line_style_change', lineId: w.lsLineId,
          fromStationId: lsSection!.fromId, toStationId: lsSection!.toId, style: w.lsStyle, label,
          fromPoint: lsSection!.fromPoint, toPoint: lsSection!.toPoint,
        }
        break
      case 'section_replace': {
        const subLines: { lineId: string; stationIds: string[] }[] = []
        const oldStationIds = activeStationsOnLine(w.srOldLineId)
        for (const sec of w.srSections) {
          let lineId = sec.existingLineId
          if (!sec.useExisting || !lineId) {
            lineId = genId()
            newLines = [...newLines, { id: lineId, name: sec.newLineName.trim(), color: sec.newLineColor }]
          }
          subLines.push({ lineId, stationIds: oldStationIds.filter(sid => w.srAssignments[sid] === sec.sectionId) })
        }
        event = { id: genId(), date, orderIndex, type: 'section_replace', oldLineId: w.srOldLineId, newLines: subLines, label }
        break
      }
      default: return
    }

    newEvents = [...newEvents, event].sort((a, b) => {
      const d = a.date.localeCompare(b.date)
      return d !== 0 ? d : a.orderIndex - b.orderIndex
    })

    onSave({ ...data, stations: newStations, lines: newLines, events: newEvents, geometries: newGeometries })
  }

  // ── Map (右側のキャンバスに描く) ──

  const isExtend = w.type === 'line_extend'
  // 延伸の起点にできる端駅(路線を先に選んだ場合はその路線の両端、未選択なら全路線の両端)
  const extEndpoints = isExtend
    ? [...new Set(mapState.activeLines
        .filter(al => !w.lineExistingId || al.line.id === w.lineExistingId)
        .flatMap(al => [al.stationIds[0], al.stationIds[al.stationIds.length - 1]])
        .filter(Boolean))]
    : []

  // 休止駅として開業する駅は、地図でも灰色で見せる
  const markSuspended = <T extends { id: string; suspended?: boolean }>(s: T): T =>
    (w.type === 'line_open' || w.type === 'line_extend') && w.lineStationIds.includes(s.id) && w.lineSuspendedIds.includes(s.id)
      ? { ...s, suspended: true } : s

  const map: {
    mode: MapEditorMode
    selectedIds: string[]
    markPoints?: { x: number; y: number }[]
    previewFromId?: string
    highlightStationIds?: string[]
    highlightLineId?: string
    canPlace?: boolean
    snapOntoLine?: boolean   // 駅を置く位置を、選んだ路線の線の上に乗せる(駅開業)
    segmentMode?: 'place' | 'select'
    hint?: string
  } = (() => {
    switch (w.type) {
      case 'line_open':
        return { mode: 'multi-select', selectedIds: w.lineStationIds, canPlace: true,
          hint: '駅をクリックして順番に選択 / 空白をクリックして新駅を配置' }
      case 'line_extend':
        if (!w.lineJunctionId) {
          return { mode: 'single-select', selectedIds: [], highlightStationIds: extEndpoints,
            highlightLineId: w.lineExistingId || undefined, hint: '紫色の端駅をクリックして、延伸する路線と起点を選択' }
        }
        return { mode: 'multi-select', selectedIds: w.lineStationIds,
          previewFromId: w.lineJunctionId,   // 起点の既存駅から、延伸先の駅へ点線をつなぐ
          highlightStationIds: [w.lineJunctionId],
          highlightLineId: w.lineExistingId || undefined, canPlace: true,
          hint: '延伸先の駅を起点から近い順にクリック / 空白をクリックして新駅を配置' }
      case 'station_open':
        // 路線を選ぶまでは駅を置けない(地図で路線をクリックして選ぶ)。選んだ後は、クリックした位置に近い線の上に駅を置く
        if (!w.soLineId) {
          return { mode: 'single-select', selectedIds: [], segmentMode: 'select',
            hint: 'まず、駅を追加する路線をクリックして選択' }
        }
        return { mode: 'single-select', selectedIds: w.soStationId ? [w.soStationId] : [],
          highlightLineId: w.soLineId, canPlace: true, snapOntoLine: true,
          hint: 'クリックした位置にいちばん近い線の上に新駅を配置(挿入位置も自動で決まります)' }
      case 'station_close':
        return { mode: 'single-select', selectedIds: w.scStationId ? [w.scStationId] : [],
          hint: '廃駅にする駅をクリックして選択' }
      case 'station_change':
        return { mode: 'single-select', selectedIds: w.rnStationId ? [w.rnStationId] : [],
          hint: '駅名・状態を変更する駅をクリックして選択' }
      case 'line_style_change':
        return { mode: 'multi-select', selectedIds: w.lsEnds.flatMap(e => ('stationId' in e ? [e.stationId] : [])),
          markPoints: w.lsEnds.flatMap(e => ('point' in e ? [e.point] : [])),
          highlightLineId: w.lsLineId || undefined, segmentMode: 'select',
          hint: '区間の両端を順にクリック(駅、または線の途中のどこでも)' }
      case 'line_close':
        if (w.clPartial) {
          return { mode: 'multi-select', selectedIds: [w.clFromId, w.clToId].filter((id): id is string => !!id),
            highlightLineId: w.clLineId || undefined, segmentMode: 'select',
            hint: '廃止する区間をクリック / 区間の両端の駅を順にクリックして範囲を指定' }
        }
        return { mode: 'readonly', selectedIds: [], highlightLineId: w.clLineId || undefined, segmentMode: 'select',
          hint: '廃線にする路線をクリックして選択' }
      case 'section_replace':
        return { mode: 'single-select', selectedIds: [], highlightLineId: w.srOldLineId || undefined, segmentMode: 'select',
          hint: w.srOldLineId ? '駅をクリックすると割り当て先の区間が切り替わります' : '改編する路線をクリックして選択' }
      default:
        return { mode: 'readonly', selectedIds: [] }
    }
  })()

  // ── Render ──

  return (
    <div className="flex flex-col gap-4 text-slate-200">
      {mapHost && createPortal(
        <MapEditor
          stations={datedStations.map(markSuspended)} pendingStations={w.pendingStations.map(markSuspended)}
          mapState={mapState} geometries={geometries}
          mode={map.mode} selectedIds={map.selectedIds} previewFromId={map.previewFromId}
          highlightStationIds={map.highlightStationIds}
          highlightLineId={map.highlightLineId}
          onStationClick={handleStationClick}
          onPlace={map.canPlace ? handlePlace : undefined}
          segmentMode={map.segmentMode}
          allowLink={w.type === 'line_open' || w.type === 'line_extend'}
          onSegmentClick={handleSegmentClick}
          markPoints={map.markPoints}
          snapPlace={map.snapOntoLine ? p => soLocate(p) ?? p : undefined}
          hint={map.hint}
          canvas={data.canvas} styleScale={data.styleScale} backgrounds={data.backgrounds}
        />,
        mapHost
      )}

      {/* イベント種別 */}
      <div>
        <p className="text-xs text-slate-400 mb-2">イベント種別</p>
        <div className="grid grid-cols-2 gap-1.5">
          {EVENT_TYPES.map(t => (
            <button
              key={t}
              // 種別を変えたら、地図での選択や置きかけの新駅は破棄する(日付と説明は残す)
              onClick={() => setW(prev => ({ ...initState(), date: prev.date, label: prev.label, type: t }))}
              className={`text-left px-3 py-2 text-sm rounded-lg border transition-colors
                ${w.type === t ? 'bg-blue-600 border-blue-500 text-white font-medium' : 'border-slate-600 text-slate-300 hover:bg-slate-700'}`}
            >
              {EVENT_TYPE_LABELS[t]}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-col gap-4">

        {/* 日付 + 説明 */}
        <div>
          <Label>日付</Label>
          <input
            type="date"
            value={w.date}
            onChange={e => patch({ date: e.target.value })}
            className="w-full bg-slate-700 text-white text-sm rounded px-3 py-1.5 border border-slate-600 focus:border-blue-400 outline-none"
          />
        </div>
        <div>
          <Label>説明（省略で自動生成）</Label>
          <Inp value={w.label} onChange={v => patch({ label: v })} placeholder="イベントの説明..." />
        </div>

        {/* Empty state */}
        {!w.type && (
          <p className="text-slate-500 text-sm">イベント種別を選択してください。右の地図には、入力した日付の時点の路線が表示されます。</p>
        )}

        {/* ──── line_open (新規開業) / line_extend (延伸) ──── */}
        {(w.type === 'line_open' || w.type === 'line_extend') && (() => {
          const junctionName = allStations.find(s => s.id === w.lineJunctionId)?.name ?? ''
          const tipId = w.lineStationIds[w.lineStationIds.length - 1]
          const tipName = allStations.find(s => s.id === tipId)?.name ?? '新端駅'
          const startName = allStations.find(s => s.id === w.lineStationIds[0])?.name ?? '始点'
          const endName   = allStations.find(s => s.id === w.lineStationIds[w.lineStationIds.length - 1])?.name ?? '終点'

          return (
            <>
              {/* 延伸: 対象の路線(地図で端駅をクリックすれば自動で入る) */}
              {isExtend && (
                <Field label="延伸する路線">
                  <LineSelector
                    lines={activeLines}
                    value={w.lineExistingId}
                    onChange={v => patch({ lineExistingId: v, lineJunctionId: null, lineStationIds: [] })}
                    placeholder="地図で端駅をクリック（または選択）"
                  />
                </Field>
              )}
              {/* 新規開業: 路線名と色 */}
              <div className={isExtend ? 'hidden' : ''}>
                <Field label="新規路線名 + 色">
                  <div className="flex gap-2">
                    <div className="flex-1">
                      <Inp value={w.lineNewName} onChange={v => patch({ lineNewName: v })} placeholder="路線名" />
                    </div>
                    <input type="color" value={w.lineNewColor} onChange={e => patch({ lineNewColor: e.target.value })}
                      className="w-10 h-9 rounded cursor-pointer bg-transparent border border-slate-600" />
                  </div>
                </Field>
              </div>

              {/* 延伸モード: 端駅を選択 */}
              {isExtend && !w.lineJunctionId && (
                <Field label="延伸の起点">
                  <p className="text-xs text-slate-400">右の地図で、紫色の端駅をクリックしてください。延伸する路線と起点が決まります</p>
                </Field>
              )}

              {isExtend && w.lineJunctionId && (
                <div className="flex items-center gap-2">
                  <span className="text-xs text-slate-400">延伸起点:</span>
                  <span className="text-sm text-white bg-purple-800 px-2 py-0.5 rounded">{junctionName}</span>
                  <button onClick={() => patch({ lineExistingId: '', lineJunctionId: null, lineStationIds: [] })}
                    className="text-xs text-slate-400 hover:text-white">変更</button>
                </div>
              )}

              {/* 駅選択 */}
              {(!isExtend || w.lineJunctionId) && (
                <Field label={isExtend ? '延伸先の駅（右の地図で、起点から近い順にクリック）' : '経由駅（右の地図で順番にクリック）'}>
                  <StationOrderList stationIds={w.lineStationIds} allStations={datedStations} pendingStations={w.pendingStations}
                    onReorder={ids => patch({ lineStationIds: ids })}
                    onRemove={id => patch({ lineStationIds: w.lineStationIds.filter(x => x !== id) })}
                    suspendedIds={w.lineSuspendedIds}
                    onToggleSuspended={id => patch({ lineSuspendedIds: w.lineSuspendedIds.includes(id)
                      ? w.lineSuspendedIds.filter(x => x !== id) : [...w.lineSuspendedIds, id] })} />
                  <p className="text-xs text-slate-500 mt-1">「休止」を押した駅は、休止駅(灰色)として開業します</p>
                </Field>
              )}

              {/* 路線タイプ(形は、保存後にイベントの編集で整える) */}
              {(!isExtend || w.lineJunctionId) && (
                <Field label={isExtend ? '延伸する区間の路線タイプ' : '路線タイプ'}>
                  <StyleSelect value={w.lineStyle} onChange={v => patch({ lineStyle: v })} />
                  <p className="text-xs text-slate-500 mt-1">路線の形(曲がり点)は、保存後にこのイベントの「編集」で整えられます</p>
                </Field>
              )}

              {/* アニメーション設定 */}
              {isExtend && w.lineJunctionId && w.lineStationIds.length > 0 && (
                <Field label="アニメーション開始端">
                  <div className="flex gap-2">
                    {(['junction', 'tip'] as const).map(v => (
                      <button key={v} onClick={() => patch({ lineExtAnimFrom: v })}
                        className={`flex-1 text-sm py-1.5 rounded ${w.lineExtAnimFrom === v ? 'bg-blue-600' : 'bg-slate-700'}`}>
                        {v === 'junction' ? junctionName : tipName}
                      </button>
                    ))}
                  </div>
                </Field>
              )}
              {!isExtend && w.lineStationIds.length >= 2 && (
                <Field label="アニメーション開始端">
                  <div className="flex gap-2">
                    {(['start', 'end'] as const).map(v => (
                      <button key={v} onClick={() => patch({ lineAnimDir: v })}
                        className={`flex-1 text-sm py-1.5 rounded ${w.lineAnimDir === v ? 'bg-blue-600' : 'bg-slate-700'}`}>
                        {v === 'start' ? startName : endName}
                      </button>
                    ))}
                  </div>
                </Field>
              )}
            </>
          )
        })()}

        {/* ──── station_open ──── */}
        {w.type === 'station_open' && (
          <>
            <p className="text-xs text-slate-400">まず路線を選び(右の地図で路線をクリックしても選べます)、次に地図をクリックして新駅を置きます。駅は線の上に乗り、挿入位置も自動で入ります</p>
            <Field label="追加する路線">
              <LineSelector lines={activeLines} value={w.soLineId}
                onChange={v => patch({ soLineId: v, soAfterStationId: null, soStationId: '', pendingStations: [] })} />
            </Field>
            {w.soLineId && (
              <Field label="挿入位置（直前の駅）">
                <Sel value={w.soAfterStationId ?? ''} onChange={v => patch({ soAfterStationId: v || null })}>
                  <option value="">先頭に追加</option>
                  {activeStationsOnLine(w.soLineId).map(sid => {
                    const st = allStations.find(s => s.id === sid)
                    return st ? <option key={sid} value={sid}>{st.name}</option> : null
                  })}
                </Sel>
              </Field>
            )}
            <Field label="開業する駅（右の地図をクリック）">
              {w.soStationId
                ? <p className="text-sm text-blue-300">選択: {allStations.find(s => s.id === w.soStationId)?.name}</p>
                : <p className="text-xs text-slate-500">未選択</p>}
            </Field>
          </>
        )}

        {/* ──── line_close ──── */}
        {w.type === 'line_close' && (
          <>
            <Field label="廃止する範囲">
              <div className="flex gap-2">
                {([false, true] as const).map(partial => (
                  <button key={String(partial)}
                    onClick={() => patch({ clPartial: partial, clFromId: null, clToId: null, clAnimDirection: 'end' })}
                    className={`flex-1 text-sm py-1.5 rounded ${w.clPartial === partial ? 'bg-blue-600' : 'bg-slate-700'}`}>
                    {partial ? '一部区間のみ' : '全線'}
                  </button>
                ))}
              </div>
            </Field>
            <Field label="廃止する路線（右の地図で路線をクリック）">
              <LineSelector lines={activeLines} value={w.clLineId}
                onChange={v => patch({ clLineId: v, clFromId: null, clToId: null })} />
            </Field>
            {w.clPartial && w.clLineId && (
              <Field label="廃止する区間（右の地図で区間か、両端の駅をクリック）">
                {clSection ? (
                  <div className="flex items-center gap-2">
                    <span className="text-sm text-white bg-red-900/70 px-2 py-0.5 rounded">
                      {allStations.find(s => s.id === clSection.fromId)?.name} 〜 {allStations.find(s => s.id === clSection.toId)?.name}
                    </span>
                    <button onClick={() => patch({ clFromId: null, clToId: null })}
                      className="text-xs text-slate-400 hover:text-white">選び直す</button>
                  </div>
                ) : (
                  <p className="text-xs text-slate-500">
                    {w.clFromId ? 'もう一方の端の駅をクリックしてください' : '未選択'}
                  </p>
                )}
                {clSection?.whole && (
                  <p className="text-xs text-amber-400 mt-1">路線の端から端までなので、全線の廃線として保存されます</p>
                )}
              </Field>
            )}
            {w.clLineId && (!w.clPartial || clSection) && (() => {
              // 消去アニメーションを始める側: 全線なら路線の両端、一部区間ならその区間の両端
              const ids   = activeStationsOnLine(w.clLineId)
              const sId   = clSection ? clSection.fromId : ids[0]
              const eId   = clSection ? clSection.toId : ids[ids.length - 1]
              const sName = allStations.find(s => s.id === sId)?.name ?? '始点'
              const eName = allStations.find(s => s.id === eId)?.name ?? '終点'
              return (
                <Field label="消去アニメーションを始める側">
                  <div className="flex gap-2">
                    {(['start', 'end'] as const).map(v => (
                      <button key={v} onClick={() => patch({ clAnimDirection: v })}
                        className={`flex-1 text-sm py-1.5 rounded ${w.clAnimDirection === v ? 'bg-blue-600' : 'bg-slate-700'}`}>
                        {v === 'start' ? sName : eName}
                      </button>
                    ))}
                  </div>
                </Field>
              )
            })()}
          </>
        )}

        {/* ──── station_close ──── */}
        {w.type === 'station_close' && (
          <>
            <Field label="廃駅にする駅（右の地図をクリック）">
              {w.scStationId
                ? <p className="text-sm text-blue-300">選択: {allStations.find(s => s.id === w.scStationId)?.name}</p>
                : <p className="text-xs text-slate-500">未選択</p>}
            </Field>
            <Field label="対象路線">
              <div className="flex gap-2 mb-2">
                <button onClick={() => patch({ scAllLines: true })} className={`flex-1 text-sm py-1.5 rounded ${w.scAllLines ? 'bg-blue-600' : 'bg-slate-700'}`}>すべての路線</button>
                <button onClick={() => patch({ scAllLines: false })} className={`flex-1 text-sm py-1.5 rounded ${!w.scAllLines ? 'bg-blue-600' : 'bg-slate-700'}`}>特定の路線のみ</button>
              </div>
              {!w.scAllLines && (
                <div className="space-y-1">
                  {data.lines.map(l => (
                    <label key={l.id} className="flex items-center gap-2 text-sm cursor-pointer">
                      <input type="checkbox" checked={w.scLineIds.includes(l.id)}
                        onChange={e => patch({ scLineIds: e.target.checked ? [...w.scLineIds, l.id] : w.scLineIds.filter(x => x !== l.id) })} />
                      <span style={{ color: l.color }}>■</span> {l.name}
                    </label>
                  ))}
                </div>
              )}
            </Field>
          </>
        )}

        {/* ──── line_style_change ──── */}
        {w.type === 'line_style_change' && (
          <>
            <Field label="路線（右の地図で線か駅をクリック）">
              <LineSelector lines={activeLines} value={w.lsLineId}
                onChange={v => patch({ lsLineId: v, lsEnds: [] })} />
            </Field>
            {w.lsLineId && (
              <Field label="路線タイプを変える区間（右の地図で、両端にする駅か線の途中をクリック）">
                {lsSection ? (
                  <div className="flex items-center gap-2">
                    <span className="text-sm text-white bg-amber-800/70 px-2 py-0.5 rounded">
                      {lsFromName} 〜 {lsToName}
                    </span>
                    <button onClick={() => patch({ lsEnds: [] })}
                      className="text-xs text-slate-400 hover:text-white">選び直す</button>
                  </div>
                ) : (
                  <p className="text-xs text-slate-500">
                    {w.lsEnds.length === 1 ? 'もう一方の端(駅、または線の途中)をクリックしてください' : '未選択'}
                  </p>
                )}
              </Field>
            )}
            <Field label="新しい路線タイプ">
              <StyleSelect value={w.lsStyle} onChange={v => patch({ lsStyle: v })} />
            </Field>
          </>
        )}

        {/* ──── station_change ──── */}
        {w.type === 'station_change' && (
          <>
            <Field label="変更する駅（右の地図をクリック）">
              {w.rnStationId
                ? <p className="text-sm text-blue-300">選択: {allStations.find(s => s.id === w.rnStationId)?.name}</p>
                : <p className="text-xs text-slate-500">未選択</p>}
            </Field>
            <Field label="駅の状態">
              <div className="flex gap-2">
                {([['', '変更なし'], ['active', '営業'], ['suspended', '休止']] as const).map(([v, label]) => (
                  <button key={v} onClick={() => patch({ rnState: v })}
                    className={`flex-1 text-sm py-1.5 rounded ${w.rnState === v ? 'bg-blue-600' : 'bg-slate-700'}`}>
                    {label}
                  </button>
                ))}
              </div>
            </Field>
            <Field label="変更後の駅名（空欄なら駅名は変えない）">
              <Inp value={w.rnName} onChange={v => patch({ rnName: v })} placeholder="新しい駅名" />
            </Field>
            <Field label="変更後の読み（任意）">
              <Inp value={w.rnReading} onChange={v => patch({ rnReading: v })} placeholder="読み" />
            </Field>
          </>
        )}

        {/* ──── section_replace ──── */}
        {w.type === 'section_replace' && (
          <>
            <Field label="改編する路線（右の地図で路線をクリック）">
              <LineSelector lines={activeLines} value={w.srOldLineId} onChange={selectOldLine} />
            </Field>
            {w.srOldLineId && (
              <>
                <Field label="駅を各区間に割り当て（地図の駅クリックでも切り替え可）">
                  <div className="space-y-1">
                    {activeStationsOnLine(w.srOldLineId).map((sid, i) => {
                      const st = allStations.find(s => s.id === sid)
                      return (
                        <div key={sid} className="flex items-center gap-2 bg-slate-700/50 rounded px-2 py-1">
                          <span className="text-slate-400 text-xs w-4">{i + 1}</span>
                          <span className="flex-1 text-sm text-white">{st?.name ?? sid}</span>
                          <Sel value={w.srAssignments[sid] ?? ''} onChange={v => patch({ srAssignments: { ...w.srAssignments, [sid]: v } })}>
                            <option value="">未割当</option>
                            {w.srSections.map((sec, si) => <option key={sec.sectionId} value={sec.sectionId}>区間 {si + 1}</option>)}
                          </Sel>
                        </div>
                      )
                    })}
                  </div>
                </Field>
                <Field label="新区間の路線情報">
                  <div className="space-y-2">
                    {w.srSections.map((sec, si) => (
                      <div key={sec.sectionId} className="bg-slate-700/50 rounded-lg p-3 space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs text-slate-400 font-medium">区間 {si + 1}</span>
                          {w.srSections.length > 2 && (
                            <button onClick={() => patch({ srSections: w.srSections.filter(s => s.sectionId !== sec.sectionId) })} className="text-xs text-red-400 hover:text-red-300">削除</button>
                          )}
                        </div>
                        <div className="flex gap-2 mb-1">
                          {[false, true].map(ue => (
                            <button key={String(ue)} onClick={() => { const u = w.srSections.map(s => s.sectionId === sec.sectionId ? { ...s, useExisting: ue } : s); patch({ srSections: u }) }}
                              className={`text-xs px-2 py-0.5 rounded ${sec.useExisting === ue ? 'bg-blue-600' : 'bg-slate-600'}`}>
                              {ue ? '既存路線' : '新規作成'}
                            </button>
                          ))}
                        </div>
                        {sec.useExisting ? (
                          <LineSelector lines={data.lines.filter(l => l.id !== w.srOldLineId)} value={sec.existingLineId}
                            onChange={v => { const u = w.srSections.map(s => s.sectionId === sec.sectionId ? { ...s, existingLineId: v } : s); patch({ srSections: u }) }} />
                        ) : (
                          <div className="flex gap-2">
                            <div className="flex-1">
                              <Inp value={sec.newLineName} onChange={v => { const u = w.srSections.map(s => s.sectionId === sec.sectionId ? { ...s, newLineName: v } : s); patch({ srSections: u }) }} placeholder="路線名" />
                            </div>
                            <input type="color" value={sec.newLineColor}
                              onChange={e => { const u = w.srSections.map(s => s.sectionId === sec.sectionId ? { ...s, newLineColor: e.target.value } : s); patch({ srSections: u }) }}
                              className="w-10 h-9 rounded cursor-pointer bg-transparent border border-slate-600" />
                          </div>
                        )}
                      </div>
                    ))}
                    <button onClick={() => patch({ srSections: [...w.srSections, { sectionId: genId(), useExisting: false, existingLineId: '', newLineName: '', newLineColor: '#10B981' }] })}
                      className="text-xs text-blue-400 hover:text-blue-300">+ 区間を追加</button>
                  </div>
                </Field>
              </>
            )}
          </>
        )}

        {/* Actions */}
        {w.type && (
          <div className="flex gap-2 pt-2">
            <button onClick={onCancel} className="flex-1 text-sm bg-slate-700 hover:bg-slate-600 rounded-lg py-2">キャンセル</button>
            <button onClick={handleSave} className="flex-1 text-sm bg-green-600 hover:bg-green-500 rounded-lg py-2 font-medium">保存</button>
          </div>
        )}
      </div>
    </div>
  )
}
