'use client'

import { useState } from 'react'
import { createPortal } from 'react-dom'
import type { RailwayData, RailwayEvent, Line, LineStyleKind, LineSegmentGeometry, StationOpenItem, StationOpenEvent, StationChangeEvent, StationOp, Takeover, CameraMode } from '@/lib/types'
import { LINE_STYLE_KINDS, LINE_STYLE_LABELS } from '@/lib/types'
import { computeMapState, stationsAt, geometriesAt, linesAt } from '@/lib/engine'
import { buildLinePoints, nearestOnLine, locateOnLine } from '@/lib/geometry'
import { getMapStyle } from '@/lib/mapStyle'
import MapEditor, { type PendingStation, type MapEditorMode, type SegmentRef, type AlsoPlace } from './MapEditor'
import StationChangeRows, { type ChangeRow, rowsToItems, rowIsEmpty } from './StationChangeRows'
import { withOpenItems, withChangeItems } from '@/lib/stationOps'
import { makeGroupKey, inheritPart, transferMembers } from '@/lib/stationGroups'
import { sectionOf, loopChoices, isLoop, rotateForWrap } from '@/lib/section'
import { canFollow } from '@/lib/camera'

// ── Helpers ────────────────────────────────────────────────────

function genId() {
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

const EVENT_TYPES: RailwayEvent['type'][] = [
  'line_open', 'station_open',   // 路線延伸(line_extend)は「路線開業・延伸」の「既存路線」タブで作る
  'line_close', 'station_close', 'station_change', 'line_style_change', 'line_repaint', 'section_replace', 'line_rename',
]

const EVENT_TYPE_LABELS: Record<RailwayEvent['type'], string> = {
  line_open:       '路線開業・延伸',
  station_open:    '駅開業',
  line_extend:     '路線延伸',
  line_close:      '廃線',
  station_close:   '廃駅',
  section_close:   '区間廃止',
  station_change:  '駅の変更(駅名・状態)',
  line_style_change: '路線タイプ変更',
  section_replace: '区間改編',
  line_repaint:    '路線の塗り替え(一括)',
  line_rename:     '路線名変更',
}

// ── Wizard state ───────────────────────────────────────────────

interface SectionDef {
  sectionId: string
  useExisting: boolean
  existingLineId: string
  newLineName: string
  newLineColor: string
}

// なぞって塗り替える区間: 別の路線 lineId の fromId〜toId を、いま作っている路線に置き換える
interface TakeoverDraft {
  lineId: string
  fromId: string        // 区間の両端(元の路線の駅)。選んだ順
  toId: string
  fromOwn: string       // 区間の両端にあたる、いま作っている路線の駅(延伸の起点、または選んだときに作った駅)
  toOwn: string
  interior: string[]    // 区間の途中の駅(元の路線の駅。選んだ向きの並び)
  wrap?: boolean        // 元の路線が環状線で、並びの継ぎ目をまたぐ側の区間
}

interface WizardState {
  date: string
  camera: CameraMode                // 再生時のカメラ
  cloneSrc: Record<string, string>  // 別の路線の駅を選んで作った駅 → 元の駅
  lineTakeovers: TakeoverDraft[]    // なぞって塗り替える区間

  rpUseExisting: boolean            // 路線の塗り替え: 既存の路線にする
  rpExistingId: string              // 塗り替え後の路線(既存)
  rpNewName: string                 // 塗り替え後の路線(新規)
  rpNewColor: string
  rpItems: RepaintItem[]            // 同時に塗り替える、追加済みの区間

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
  lsWrap: boolean | null            // 環状線: どちら周りの区間か(true = 並びの継ぎ目をまたぐ側。null = まだ選んでいない)
  lsAnimFrom: 'start' | 'end'       // 塗り替えアニメーションを始める側(start = 路線の始点に近い側)
  lsStyle: LineStyleKind            // 新しい路線タイプ

  soLineId: string                  // 駅開業: 今、駅を置いている路線
  soItems: { stationId: string; lineId: string; suspended?: boolean }[]   // 開業する駅(置いた順。挿入位置は駅の位置から決まる)
  // 路線開業・延伸: 置いた新駅の乗換駅として、別の路線の線の上に同時に開業する駅(駅と、開業する路線)
  lineAlso: { stationId: string; lineId: string }[]

  clLineId: string
  clAnimDirection: 'start' | 'end'
  clPartial: boolean                // true = 一部区間だけ廃止
  clFromId: string | null           // 廃止区間の両端の駅(選んだ順)
  clToId: string | null
  clWrap: boolean | null            // 環状線: どちら周りの区間か(true = 並びの継ぎ目をまたぐ側。null = まだ選んでいない)

  scStationId: string

  // 駅の変更: 対象の駅と変更内容(複数可)。路線のイベントでは、同時に行う駅の変更・廃止
  rows: ChangeRow[]
  scAllLines: boolean
  scLineIds: string[]

  srOldLineId: string

  // 路線名変更: 対象の路線(元の路線の ID)と、変更後の路線名・路線記号・路線色
  rnLineId: string
  rnName: string
  rnBadge: string
  rnColor: string
  srSections: SectionDef[]
  srAssignments: Record<string, string>
}

// 路線の塗り替え(一括)で塗り替える区間ひとつ(区間の駅は、元の路線の並び順)と、塗り替え後の路線
interface RepaintItem {
  lineId: string
  fromId: string
  toId: string
  wrap?: boolean   // 環状線で、並びの継ぎ目をまたぐ側の区間
  useExisting: boolean
  existingId: string
  newName: string
  newColor: string
}

// date: 日付の初期値(省略時は今日)
function initState(date?: string): WizardState {
  return {
    date: date ?? new Date().toISOString().slice(0, 10),
    camera: 'follow',
    cloneSrc: {},
    lineTakeovers: [],
    rpUseExisting: false,
    rpExistingId: '',
    rpNewName: '',
    rpNewColor: '#10B981',
    rpItems: [],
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
    lsWrap: null,
    lsAnimFrom: 'start',
    lsStyle: 'suspended',
    soLineId: '',
    soItems: [],
    lineAlso: [],
    clLineId: '',
    clAnimDirection: 'end',
    clPartial: false,
    clFromId: null,
    clToId: null,
    clWrap: null,
    scStationId: '',
    rows: [],
    scAllLines: true,
    scLineIds: [],
    srOldLineId: '',
    rnLineId: '', rnName: '', rnBadge: '', rnColor: '#3B82F6',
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
  // 環状線の駅から駅へドラッグした: どちら周りの区間をなぞるかを尋ねている(ドラッグの両端の駅)
  const [takeAsk, setTakeAsk] = useState<{ fromId: string; toId: string } | null>(null)

  // 地図に出すのは、入力した日付の時点の路線(当日のイベントも反映。新しいイベントは同じ日の既存イベントの後に入る)
  const previewDate = w.date || '1899-12-31'
  // 駅名はその日付の時点のもの(それまでの駅名変更を反映)
  const datedStations = stationsAt(data.stations, data.events, previewDate)
  const allStations = [...datedStations, ...w.pendingStations]
  const baseStations = [...data.stations, ...w.pendingStations]   // 置いたときの位置の駅(路線の形を求めるのに使う)
  const keyOf = makeGroupKey(allStations)
  const scale = getMapStyle(data.styleScale).scale
  // 駅の変更で、乗換駅のまとまりを変える対象(その日付の時点にある、同じ乗換駅の駅)
  const transferOf = (id: string) => transferMembers(id, datedStations, computeMapState(data.stations, data.lines, data.events, previewDate).activeLines)

  // 駅開業: 置いた駅を順に路線へ入れていき、それぞれの挿入位置(直前の駅)を駅の位置から決める。
  // 地図には、置いた駅が入った状態の路線を出す
  const soEvent = (items: StationOpenItem[]): StationOpenEvent => withOpenItems(
    { id: '__so', date: previewDate, orderIndex: 1e9, label: '', type: 'station_open', stationId: '', lineId: '', afterStationId: null }, items)
  const stateWith = (items: StationOpenItem[]) => {
    const events = items.length > 0 ? [...data.events, soEvent(items)] : data.events
    return {
      mapState: computeMapState(allStations, data.lines, events, previewDate),
      geometries: geometriesAt({ stations: baseStations, events, geometries: data.geometries, lines: data.lines }, previewDate),
    }
  }
  // 路線 lineId の線の上で、点 p にいちばん近い位置と、その直前の駅(state = その時点の路線)
  const locateOn = (state: ReturnType<typeof stateWith>, lineId: string, p: { x: number; y: number }) => {
    const al = state.mapState.activeLines.find(l => l.line.id === lineId)
    if (!al) return null
    const stMap = new Map(allStations.map(st => [st.id, st]))
    const ids = al.stationIds.filter(id => stMap.has(id))
    if (ids.length < 2) return null
    const loc = locateOnLine(buildLinePoints(ids, stMap, state.geometries.find(g => g.lineId === lineId)), p, scale)
    return { x: loc.x, y: loc.y, afterStationId: ids[loc.after] }
  }
  // 路線開業・延伸で、別の路線に同時に開業する乗換駅(相手の新駅が、まだ選んだ駅の列にあるものだけ)
  const lineAlsoItems = w.type === 'line_open' || w.type === 'line_extend'
    ? w.lineAlso.filter(a => {
      const to = w.pendingStations.find(st => st.id === a.stationId)?.linkedTo
      return !!to && w.lineStationIds.includes(to)
    }) : []
  const soResolved: StationOpenItem[] = (() => {
    const out: StationOpenItem[] = []
    if (w.type !== 'station_open' && lineAlsoItems.length === 0) return out
    for (const it of w.type === 'station_open' ? w.soItems : lineAlsoItems) {
      const s = allStations.find(x => x.id === it.stationId)
      const loc = s ? locateOn(stateWith(out), it.lineId, s) : null
      if (loc) out.push({ ...it, afterStationId: loc.afterStationId })
    }
    return out
  })()

  const { mapState, geometries } = stateWith(soResolved)   // その日付の時点の路線と、その形
  const activeStationsOnLine = (lineId: string) =>
    mapState.activeLines.find(al => al.line.id === lineId)?.stationIds ?? []
  // その日付の時点で存在する路線(延伸・駅開業・廃線などの対象になる)
  const activeLines = mapState.activeLines.map(al => al.line)
  // 路線名変更の対象にできる路線: その時点にある路線(分かれた区間は元の路線にまとめる)。名前・記号・色は、その時点のもの
  const rnLines = linesAt(data.lines, data.events, previewDate)
    .filter(l => !l.parentLineId && mapState.activeLines.some(al => (al.line.parentLineId ?? al.line.id) === l.id))
  const rnLine = rnLines.find(l => l.id === w.rnLineId)
  const rnSelect = (id: string) => {
    const l = rnLines.find(x => x.id === id)
    patch({ rnLineId: id, rnName: l?.name ?? '', rnBadge: l?.badge ?? '', rnColor: l?.color ?? '#3B82F6' })
  }
  // 変わる項目だけ(変わらなければ undefined)
  const rnChange = rnLine ? {
    name: w.rnName.trim() && w.rnName.trim() !== rnLine.name ? w.rnName.trim() : undefined,
    badge: w.rnBadge.trim() !== (rnLine.badge ?? '') ? w.rnBadge.trim() : undefined,
    color: w.rnColor.toLowerCase() !== rnLine.color.toLowerCase() ? w.rnColor : undefined,
  } : null
  // 駅 id を端(始点か終点)に持つ路線
  const linesEndingAt = (stationId: string) =>
    mapState.activeLines
      .filter(al => al.stationIds[0] === stationId || al.stationIds[al.stationIds.length - 1] === stationId)
      .map(al => al.line.id)

  // 線 → 大元の路線(分かれた区間・離れた区間は、元の路線と同じ路線)
  const rootOfLine = (id: string) => data.lines.find(l => l.id === id)?.parentLineId ?? id
  // 既存路線に足す場合の、その路線(大元)。同じ路線の線(区間)すべてが延伸の対象になる
  const extRoot = w.type === 'line_extend' && w.lineExistingId ? rootOfLine(w.lineExistingId) : ''
  // 既存路線の「離れた区間」として開業する(端駅からではなく、離れた所から駅を選び始めた)
  const isIsland = w.type === 'line_extend' && !w.lineJunctionId && !!w.lineExistingId && w.lineStationIds.length > 0

  // 別の路線の駅と同じ位置に、いま作っている路線の駅を作る(乗換駅は、路線ごとに別の駅を持つ)
  const ownStationAt = (id: string): PendingStation | null => {
    const src = allStations.find(st => st.id === id)
    if (!src) return null
    const nid = genId()
    return { id: nid, name: src.name, reading: src.reading, x: src.x, y: src.y, linkedTo: id, ...inheritPart(src, nid) }
  }

  // 路線開業・延伸: 駅を選ぶ(選択済みの駅をもう一度クリックすると外す)
  function pickLineStation(id: string) {
    if (w.lineStationIds.includes(id)) { removeLineStation(id); return }
    const ownLine = w.type === 'line_extend' ? activeStationsOnLine(w.lineExistingId) : []
    // 置いた新駅、または同じ路線の駅(環状線・ループ線の合流地点は、同じ駅を2回通る)
    // 同じ路線の別の線(分かれた区間・離れた区間)の駅も、乗換駅にはせず、その駅にそのままつなぐ
    // (端の駅どうしがつながれば、1本の線にまとまる)
    const sameLine = !!extRoot && mapState.activeLines.some(al => rootOfLine(al.line.id) === extRoot && al.stationIds.includes(id))
    if (!mapState.activeStationIds.has(id) || ownLine.includes(id) || sameLine) {
      patch({ lineStationIds: [...w.lineStationIds, id] })
      return
    }
    // 別の路線の駅: 同じ位置に、この路線の駅を作る(乗換駅になる。元の路線の線路は使わず、新しい線路で結ぶ)
    const next = withOtherStation(w, id, false)
    if (next) setW(next)
  }

  // 選んだ駅の列の、最後の駅(無ければ延伸の起点)と、その駅がある乗換駅のまとまり
  const tailOf = (s: WizardState) => {
    const last = s.lineStationIds[s.lineStationIds.length - 1] as string | undefined
    const own = last ?? (s.type === 'line_extend' ? s.lineJunctionId ?? undefined : undefined)
    return { last, own, key: own ? keyOf(last ? s.cloneSrc[last] ?? last : own) : undefined }
  }

  // 別の路線の駅 id を、選んだ駅の列の最後に足す(同じ位置に、この路線の駅を作る)。
  // take = true なら、直前の駅(同じ路線の別の駅)との間の区間を、なぞって塗り替える。できなければ null
  // wrap = true: 元の路線が環状線で、並びの継ぎ目をまたぐ側の区間を塗り替える
  function withOtherStation(s: WizardState, id: string, take: boolean, wrap = false): WizardState | null {
    const own = ownStationAt(id)
    const other = mapState.activeLines.find(al => al.stationIds.includes(id))
    if (!own || !other) return null
    let xs = other.stationIds
    const { last, own: lastOwn, key } = tailOf(s)
    // 直前までなぞっていた区間の続き(同じ路線の、同じ向きの先の駅)なら、その区間を延ばす
    // (継ぎ目をまたぐ区間は、延ばさない)
    const run = take && last && !wrap ? s.lineTakeovers.find(t => t.toOwn === last && t.lineId === other.line.id && !t.wrap) : undefined
    if (run) {
      const a = xs.indexOf(run.fromId), b = xs.indexOf(run.toId), c = xs.indexOf(id)
      if (a !== -1 && b !== -1 && (c - b) * (b - a) > 0) {
        const between = b < c ? xs.slice(b + 1, c) : xs.slice(c + 1, b).reverse()
        if ([run.toId, ...between].some(sid => s.lineStationIds.includes(sid))) return null   // すでに選んだ区間と重なる
        const cloneSrc = { ...s.cloneSrc, [own.id]: id }
        delete cloneSrc[run.toOwn]
        return {
          ...s,
          // 区間の端だった駅は途中の駅になるので、作っておいた駅はやめて、元の路線の駅をそのまま使う
          pendingStations: [...s.pendingStations.filter(st => st.id !== run.toOwn), own],
          cloneSrc,
          lineStationIds: [...s.lineStationIds.map(x => (x === run.toOwn ? run.toId : x)), ...between, own.id],
          lineTakeovers: s.lineTakeovers.map(t => (t.toOwn === run.toOwn
            ? { ...t, toId: id, toOwn: own.id, interior: [...t.interior, run.toId, ...between] } : t)),
        }
      }
    }
    // 直前の駅が、同じ路線の別の駅(と同じ乗換駅)なら、その間の区間を塗り替える
    const lastSrc = take && key ? xs.find(sid => keyOf(sid) === key) : undefined
    const takes = !!lastOwn && !!lastSrc && lastSrc !== id
      && !s.lineTakeovers.some(t => t.fromOwn === lastOwn || t.toOwn === lastOwn)
    if (take && !takes) return null
    // 継ぎ目をまたぐ側: 並びを回して、区間がひと続きになるようにする
    if (takes && wrap) xs = rotateForWrap(xs, lastSrc!, id)
    const i = takes ? xs.indexOf(lastSrc!) : -1, j = xs.indexOf(id)
    const interior = !takes ? [] : i < j ? xs.slice(i + 1, j) : xs.slice(j + 1, i).reverse()
    if (takes && interior.some(sid => s.lineStationIds.includes(sid))) return null   // すでに選んだ区間と重なる
    return {
      ...s,
      pendingStations: [...s.pendingStations, own],
      cloneSrc: { ...s.cloneSrc, [own.id]: id },
      lineStationIds: [...s.lineStationIds, ...interior, own.id],
      lineTakeovers: takes
        ? [...s.lineTakeovers, { lineId: other.line.id, fromId: lastSrc!, toId: id, fromOwn: lastOwn!, toOwn: own.id, interior, ...(wrap && isLoop(other.stationIds) ? { wrap: true } : {}) }]
        : s.lineTakeovers,
    }
  }

  // 路線開業・延伸: 別の路線の駅から、同じ路線の別の駅までドラッグ → その間の区間を、なぞって塗り替える
  // 戻り値: 塗り替えたあとの入力内容と、塗り替える区間。塗り替えられなければ null
  // loop = 元の路線が環状線(どちら周りかを選べる)
  function planTakeover(fromId: string, toId: string, wrap = false): { next: WizardState; section: SegmentRef; loop: boolean } | null {
    if (w.type !== 'line_open' && w.type !== 'line_extend') return null
    let s = w
    const kf = keyOf(fromId), kt = keyOf(toId)
    if (kf === kt) return null
    if (s.type === 'line_extend' && !s.lineJunctionId && !isIsland) {
      // まだ起点を決めていない: 押した駅が端駅なら、そこを起点にして延伸する。違えば、離れた区間として始める
      // (端駅が重なっていて延伸する路線が決まっていなければ、離した駅を通らない路線のほうを延伸する)
      const ends = mapState.activeLines.flatMap(al => [al.stationIds[0], al.stationIds[al.stationIds.length - 1]]
        .filter(sid => keyOf(sid) === kf && (!extRoot || rootOfLine(al.line.id) === extRoot))
        .map(sid => ({ lineId: al.line.id, sid, through: al.stationIds.some(x => keyOf(x) === kt) })))
      const end = ends.find(x => !x.through) ?? ends[0]
      if (end) s = { ...s, lineExistingId: end.lineId, lineJunctionId: end.sid, lineStationIds: [], lineTakeovers: [] }
      else if (!s.lineExistingId) return null
    }
    const root = s.type === 'line_extend' && s.lineExistingId ? rootOfLine(s.lineExistingId) : ''
    // 両方の駅を通る、別の路線
    let pair: { a: string; b: string; loop: boolean } | null = null
    for (const al of mapState.activeLines) {
      if (root && rootOfLine(al.line.id) === root) continue
      const a = al.stationIds.find(sid => keyOf(sid) === kf), b = al.stationIds.find(sid => keyOf(sid) === kt)
      if (a && b && a !== b) { pair = { a, b, loop: isLoop(al.stationIds) }; break }
    }
    if (!pair) return null
    // 押した駅が、選んだ駅の列の最後(または延伸の起点)でなければ、まずその駅を足す
    if (tailOf(s).key !== kf) {
      const added = withOtherStation(s, pair.a, false)
      if (!added) return null
      s = added
    }
    const next = withOtherStation(s, pair.b, true, wrap)
    const t = next?.lineTakeovers.find(x => x.toId === pair!.b)
    return next && t ? { next, section: { lineId: t.lineId, fromStationId: t.fromId, toStationId: t.toId }, loop: pair.loop } : null
  }
  function dragTakeover(fromId: string, toId: string) {
    const plan = planTakeover(fromId, toId)
    if (!plan) return
    // 環状線: どちら周りの区間をなぞるかを選んでから、反映する
    if (plan.loop) setTakeAsk({ fromId, toId })
    else setW(plan.next)
  }
  // 環状線をなぞる区間の、2通りの選択肢(通る駅の名前)
  const takeChoices = (() => {
    if (!takeAsk) return []
    const nm = (id: string) => allStations.find(st => st.id === id)?.name ?? ''
    return [false, true].flatMap(wrap => {
      const plan = planTakeover(takeAsk.fromId, takeAsk.toId, wrap)
      const t = plan?.next.lineTakeovers.find(x => x.toId === plan.section.toStationId && x.lineId === plan.section.lineId)
      if (!plan || !t) return []
      const names = [t.fromId, ...t.interior, t.toId].map(nm)
      const shown = names.length > 6 ? [...names.slice(0, 3), '…', ...names.slice(-3)] : names
      return [{ wrap, next: plan.next, text: shown.join(' → '), count: t.interior.length }]
    })
  })()

  // 塗り替える区間のうち、駅の並びが崩れたもの(途中の駅を外した・順番を変えた)をやめる。途中の駅は一覧から外す
  function settleTakeovers(ids: string[], takeovers: TakeoverDraft[], dropped: TakeoverDraft[] = []) {
    let out = ids
    const kept: TakeoverDraft[] = []
    for (const t of takeovers) {
      const run = [...(out.includes(t.fromOwn) ? [t.fromOwn] : []), ...t.interior, t.toOwn]
      const at = out.indexOf(run[0])
      const ok = !dropped.includes(t) && at !== -1 && run.every((sid, k) => out[at + k] === sid)
        && (out.includes(t.fromOwn) || at === 0)
      if (ok) kept.push(t)
      else out = out.filter(sid => !t.interior.includes(sid))
    }
    return { lineStationIds: out, lineTakeovers: kept }
  }

  function removeLineStation(id: string) {
    const hit = w.lineTakeovers.filter(t => t.fromOwn === id || t.toOwn === id || t.interior.includes(id))
    patch({
      ...settleTakeovers(w.lineStationIds.filter(x => x !== id), w.lineTakeovers, hit),
      // 別の路線の駅を選んで作った駅は、外したら無くす。同時に開業する乗換駅も無くす
      pendingStations: w.pendingStations.filter(st => !(st.id === id && id in w.cloneSrc) && st.linkedTo !== id),
    })
  }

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
        pickLineStation(id)
        break
      case 'line_extend': {
        if (isIsland) {
          // 離れた区間として開業: 駅を順番に選択
          pickLineStation(id)
        } else if (!w.lineJunctionId) {
          // まず端駅をクリック → 延伸する線と起点が決まる。端駅以外から始めると、その路線の離れた区間になる
          const cands = linesEndingAt(id).filter(lid => !extRoot || rootOfLine(lid) === extRoot)
          if (cands.length > 0) patch({ lineExistingId: cands[0], lineJunctionId: id, lineStationIds: [], lineTakeovers: [] })
          else if (w.lineExistingId) pickLineStation(id)
        } else if (id !== w.lineJunctionId) {
          // 次に、延伸先の駅を順番に選択
          pickLineStation(id)
        }
        break
      }
      case 'station_open':
        // 既存の駅をクリック: 選んだ路線にその駅を開業する(すでにその路線にある駅は対象外)
        if (!w.soLineId || activeStationsOnLine(w.soLineId).includes(id)) break
        if (mapState.activeStationIds.has(id)) {
          // 別の路線の駅: 同じ位置に、この路線の駅を作って開業する(乗換駅になる)
          const own = ownStationAt(id)
          if (own) setW(prev => ({ ...prev, pendingStations: [...prev.pendingStations, own], soItems: [...prev.soItems, { stationId: own.id, lineId: prev.soLineId }] }))
        } else {
          patch({ soItems: [...w.soItems, { stationId: id, lineId: w.soLineId }] })
        }
        break
      case 'station_close':
        patch({ scStationId: id })
        break
      case 'line_style_change': {
        // 区間の両端を順にクリック(駅)
        if (!w.lsLineId || !activeStationsOnLine(w.lsLineId).includes(id)) break
        patch({ lsEnds: w.lsEnds.length === 1 ? [w.lsEnds[0], { stationId: id }] : [{ stationId: id }], lsWrap: null })
        break
      }
      case 'station_change': {
        // 駅を選ぶ(もう一度クリックで外す)。変更後の読みは、今の読みを初期値にしておく
        const cur = allStations.find(s => s.id === id)
        patch({ rows: w.rows.some(r => r.stationId === id)
          ? w.rows.filter(r => r.stationId !== id)
          : [...w.rows, { stationId: id, newName: '', newReading: cur?.reading ?? '', newState: '' }] })
        break
      }
      case 'line_close': case 'line_repaint': {
        // 一部区間の廃止・塗り替える区間: 区間の両端の駅を順にクリック
        if ((w.type === 'line_close' && !w.clPartial) || !w.clLineId || !activeStationsOnLine(w.clLineId).includes(id)) break
        if (!w.clFromId || w.clToId) patch({ clFromId: id, clToId: null, clWrap: null })
        else if (id !== w.clFromId) patch({ clToId: id, clWrap: null })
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

  // 環状線で、その駅間が並びの継ぎ目をまたぐ側にあたるか(最後の駅間: 終点側の駅が、並びの最初の駅でもある)
  const segCrossesSeam = (seg: SegmentRef) => {
    const ids = activeStationsOnLine(seg.lineId)
    return isLoop(ids) && ids.indexOf(seg.toStationId) !== ids.indexOf(seg.fromStationId) + 1
  }
  // 路線の途中(区間)をクリックしたとき
  function handleSegmentClick(seg: SegmentRef, at: { x: number; y: number }) {
    switch (w.type) {
      case 'line_close':
        // 路線を選ぶ。一部区間の廃止では、クリックした駅間をそのまま廃止区間にする(駅クリックで広げられる)
        // (環状線の最後の駅間は、並びの継ぎ目をまたぐ側にあたる)
        patch(w.clPartial
          ? { clLineId: seg.lineId, clFromId: seg.fromStationId, clToId: seg.toStationId, clWrap: segCrossesSeam(seg) }
          : { clLineId: seg.lineId, clFromId: null, clToId: null, clWrap: null })
        break
      case 'line_rename': {
        const al = mapState.activeLines.find(l => l.line.id === seg.lineId)
        if (al) rnSelect(al.line.parentLineId ?? al.line.id)
        break
      }
      case 'line_repaint':
        // クリックした駅間を、そのまま塗り替える区間にする(駅クリックで広げられる)
        patch({ clLineId: seg.lineId, clFromId: seg.fromStationId, clToId: seg.toStationId, clWrap: segCrossesSeam(seg) })
        break
      case 'line_style_change':
      {
        // 線の途中をクリック: その位置(線の上にぴったり乗せる)を区間の端にする
        const al = mapState.activeLines.find(l => l.line.id === seg.lineId)
        if (!al) break
        const pts = buildLinePoints(al.stationIds, new Map(allStations.map(st => [st.id, st])), geometries.find(g => g.lineId === seg.lineId))
        const end: LsEnd = { point: nearestOnLine(pts, at, getMapStyle(data.styleScale).scale), fromStationId: seg.fromStationId, toStationId: seg.toStationId }
        const sameLine = w.lsLineId === seg.lineId
        patch({ lsLineId: seg.lineId, lsEnds: sameLine && w.lsEnds.length === 1 ? [w.lsEnds[0], end] : [end], lsWrap: null })
        break
      }
      case 'section_replace':
        selectOldLine(seg.lineId)
        break
      case 'station_open':
        // 路線をクリック: 駅を追加する路線を選ぶ
        patch({ soLineId: seg.lineId })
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
    // 同じ駅間の途中の2点: 手前の駅に近いほうを先にする
    if ('point' in lo && 'point' in hi && posOfEnd(lo) === posOfEnd(hi)) {
      const first = lo.fromStationId, pl = lo.point, ph = hi.point
      const o = allStations.find(st => st.id === first)
      const d = (p: { x: number; y: number }) => (o ? Math.hypot(p.x - o.x, p.y - o.y) : 0)
      if (d(pl) === d(ph)) return null
      if (d(pl) > d(ph)) [lo, hi] = [hi, lo]
    }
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
  // 区間の指定(イベントに保存する形)。環状線では、どちら周りかも含む
  const lsSpec = lsSection
    ? { fromStationId: lsSection.fromId, toStationId: lsSection.toId, fromPoint: lsSection.fromPoint, toPoint: lsSection.toPoint, wrap: w.lsWrap || undefined }
    : null
  // 環状線: 2つの端の間の、2通りの区間(どちら周りか)。それぞれが通る駅の名前で呼ぶ
  const lsChoices = (() => {
    if (!lsSpec) return []
    const nm = (id: string) => allStations.find(s => s.id === id)?.name ?? ''
    return loopChoices(activeStationsOnLine(w.lsLineId), lsSpec).map(c => {
      // 区間をたどる順(またがない側は from → to、またぐ側は to → from)
      const ends = c.wrap ? [lsToName, lsFromName] : [lsFromName, lsToName]
      const mid = c.stations.filter(id => !(id === lsSpec.fromStationId && !lsSpec.fromPoint) && !(id === lsSpec.toStationId && !lsSpec.toPoint)).map(nm)
      const shown = mid.length > 4 ? [...mid.slice(0, 2), '…', ...mid.slice(-2)] : mid
      return { wrap: c.wrap, text: [ends[0], ...shown, ends[1]].join(' → '), count: mid.length }
    })
  })()
  const lsNeedsChoice = lsChoices.length === 2 && w.lsWrap === null

  // 駅開業: 選んだ路線の線(すでに置いた駅を含む)の上で、点にいちばん近い位置
  const soLocate = (p: { x: number; y: number }) => locateOn({ mapState, geometries }, w.soLineId, p)

  // 一部区間の廃止: 選んだ2駅を路線上の並び順にそろえた区間
  const clSection = (() => {
    if (!((w.type === 'line_close' && w.clPartial) || w.type === 'line_repaint') || !w.clFromId || !w.clToId) return null
    const ids = activeStationsOnLine(w.clLineId)
    const a = ids.indexOf(w.clFromId), b = ids.indexOf(w.clToId)
    if (a === -1 || b === -1 || a === b) return null
    const i = Math.min(a, b), j = Math.max(a, b)
    // 環状線では、どちら周りかを選ぶ(継ぎ目をまたぐ側なら、2駅の間が1本の線として残る)
    const loop = isLoop(ids)
    const wrap = loop && w.clWrap === true
    return {
      fromId: ids[i], toId: ids[j],
      whole: i === 0 && j === ids.length - 1,     // 全線にあたる
      headKeeps: !wrap && i + 1 >= 2,             // 手前側が路線として残る
      tailKeeps: !wrap && ids.length - j >= 2,    // 先側が路線として残る
      wrap,
      needsChoice: loop && w.clWrap === null,
    }
  })()
  // 環状線: 2駅の間の、2通りの区間(どちら周りか)
  const clChoices = (() => {
    if (!clSection) return []
    const nm = (id: string) => allStations.find(s => s.id === id)?.name ?? ''
    return loopChoices(activeStationsOnLine(w.clLineId), { fromStationId: clSection.fromId, toStationId: clSection.toId }).map(c => {
      const names = c.stations.map(nm)
      const shown = names.length > 6 ? [...names.slice(0, 3), '…', ...names.slice(-3)] : names
      return { wrap: c.wrap, text: shown.join(' → '), count: Math.max(0, names.length - 2) }
    })
  })()

  // ── 路線の塗り替え(一括): いま選んでいる区間と、追加済みの区間 ──
  const rpTargetOk = w.rpUseExisting ? !!w.rpExistingId : !!w.rpNewName.trim()
  const rpCurrent: RepaintItem | null = w.type === 'line_repaint' && clSection && !clSection.needsChoice && rpTargetOk
    ? { lineId: w.clLineId, fromId: clSection.fromId, toId: clSection.toId, wrap: clSection.wrap || undefined,
        useExisting: w.rpUseExisting, existingId: w.rpExistingId, newName: w.rpNewName.trim(), newColor: w.rpNewColor }
    : null
  // 区間の駅(元の路線の並び順)
  const rpSectionIds = (it: { lineId: string; fromId: string; toId: string; wrap?: boolean }): string[] => {
    const ids0 = activeStationsOnLine(it.lineId)
    const ids = it.wrap ? rotateForWrap(ids0, it.fromId, it.toId) : ids0
    const a = ids.indexOf(it.fromId), b = ids.indexOf(it.toId)
    return a === -1 || b === -1 ? [] : ids.slice(Math.min(a, b), Math.max(a, b) + 1)
  }
  // いま選んでいる区間が、追加済みの区間と重なっているか(同じ駅間を2回は塗り替えられない)
  const rpOverlaps = (() => {
    if (w.type !== 'line_repaint' || !clSection) return false
    const pairs = (ids: string[]) => ids.slice(0, -1).map((id, i) => `${id}|${ids[i + 1]}`)
    const cur = new Set(pairs(rpSectionIds({ lineId: w.clLineId, fromId: clSection.fromId, toId: clSection.toId, wrap: clSection.wrap })))
    return w.rpItems.some(it => it.lineId === w.clLineId && pairs(rpSectionIds(it)).some(k => cur.has(k)))
  })()
  const rpItemText = (it: RepaintItem) => {
    const nm = (id: string) => allStations.find(st => st.id === id)?.name ?? ''
    const to = it.useExisting ? data.lines.find(l => l.id === it.existingId)?.name : it.newName
    return `${data.lines.find(l => l.id === it.lineId)?.name} ${nm(it.fromId)}〜${nm(it.toId)} を ${to} に変更`
  }

  // 路線のイベントと同時に駅を変更できる駅: その路線の、変化する区間にある既存の駅
  // 乗換駅では、同じ乗換駅のほかの路線の駅(ノード)も対象にできる
  const withGroupNodes = (ids: string[]): string[] => {
    const out: string[] = []
    for (const id of ids) {
      for (const m of [id, ...allStations.filter(s => s.id !== id && keyOf(s.id) === keyOf(id)).map(s => s.id)]) {
        if (mapState.activeStationIds.has(m) && !out.includes(m)) out.push(m)
      }
    }
    return out
  }
  // 乗換駅の駅(ノード)は、どの路線のものか分かるように呼ぶ
  const nodeName = (id: string, name: string) => {
    if (!allStations.some(s => s.id !== id && keyOf(s.id) === keyOf(id) && mapState.activeStationIds.has(s.id))) return name
    const line = mapState.activeLines.find(al => al.stationIds.includes(id))?.line.name
    return line ? `${name}(${line})` : name
  }
  const opCandidateIds: string[] = withGroupNodes((() => {
    const between = (ids: string[], a: string, b: string) => {
      const i = ids.indexOf(a), j = ids.indexOf(b)
      return i === -1 || j === -1 ? [] : ids.slice(Math.min(i, j), Math.max(i, j) + 1)
    }
    switch (w.type) {
      case 'line_open':   return w.lineStationIds
      case 'line_extend': return w.lineJunctionId ? [w.lineJunctionId, ...w.lineStationIds] : w.lineStationIds
      case 'line_close':
        if (!w.clLineId) return []
        return clSection
          ? clSection.needsChoice ? [] : sectionOf(activeStationsOnLine(w.clLineId), { fromStationId: clSection.fromId, toStationId: clSection.toId, wrap: clSection.wrap })?.stations ?? []
          : w.clPartial ? [] : activeStationsOnLine(w.clLineId)
      case 'line_style_change':
        return lsSpec && !lsNeedsChoice ? sectionOf(activeStationsOnLine(w.lsLineId), lsSpec)?.stations ?? [] : []
      default: return []
    }
  })())
  const isLineType = w.type === 'line_open' || w.type === 'line_extend' || w.type === 'line_close' || w.type === 'line_style_change'
  // 駅の廃止を同時にできるのは路線タイプ変更だけ(路線の両端の駅は除く)
  const opCanClose = (id: string) => {
    if (w.type !== 'line_style_change') return false
    const ids = activeStationsOnLine(w.lsLineId)
    return ids[0] !== id && ids[ids.length - 1] !== id
  }
  // 路線のイベントに付ける駅の操作(今の区間にある駅のものだけ)
  const stationOps = (): StationOp[] | undefined => {
    const rows = w.rows.filter(r => opCandidateIds.includes(r.stationId))
    const ops: StationOp[] = [
      ...rows.filter(r => r.close && opCanClose(r.stationId)).map(r => ({ op: 'close' as const, stationId: r.stationId })),
      ...rowsToItems(rows).map(it => ({ op: 'change' as const, ...it })),
      // 路線開業・延伸: 別の路線に同時に開業する乗換駅
      ...(lineAlsoItems.length > 0 ? soResolved.map(o => ({ op: 'open' as const, stationId: o.stationId, afterStationId: o.afterStationId, lineId: o.lineId })) : []),
    ]
    return ops.length > 0 ? ops : undefined
  }
  const stationOpsField = isLineType && opCandidateIds.length > 0 && (
    <Field label="同時に行う駅の変更(この区間の駅。任意)">
      <StationChangeRows
        rows={w.rows.filter(r => opCandidateIds.includes(r.stationId))}
        onChange={rows => patch({ rows })}
        nameOf={id => nodeName(id, allStations.find(s => s.id === id)?.name ?? '')}
        candidates={opCandidateIds.map(id => { const s = datedStations.find(x => x.id === id) ?? allStations.find(x => x.id === id); return { id, name: nodeName(id, s?.name ?? id), reading: s?.reading } })}
        allowClose={opCanClose} transferOf={transferOf}
      />
      <p className="text-xs text-slate-500 mt-1">
        再生時は、線のアニメーションがその駅に届いたときに駅が変化します。
        {w.type === 'line_style_change' && 'この区間に新しい駅を開業する場合は、保存後にこのイベントの「編集」で追加できます。'}
      </p>
    </Field>
  )

  function handlePlace(name: string, x: number, y: number, reading?: string, seg?: SegmentRef, linkTo?: string, also?: AlsoPlace[]) {
    // 駅開業: 選んだ路線の線の上に駅をぴったり乗せる(線の形を変えずに駅を置ける)。挿入位置はその位置から決まる
    if (w.type === 'station_open') {
      const loc = soLocate({ x, y })
      if (!loc) return   // 路線を選ぶまでは置けない
      ;({ x, y } = loc)
    }
    // linkTo: 既存の駅と同じ駅として扱う(座標違いの乗換駅)
    const s: PendingStation = { id: genId(), name, x, y, reading, linkedTo: linkTo }
    // also: 別の路線の線の上に、同時に開業する乗換駅(この駅と同じ駅として扱う。駅名はこの駅と共通)
    const more = (also ?? []).map(a => ({ lineId: a.lineId, st: { id: genId(), name, x: a.x, y: a.y, reading, linkedTo: s.id } as PendingStation }))
    switch (w.type) {
      case 'line_open':
      case 'line_extend':
        if (w.type === 'line_extend' && !w.lineExistingId) break   // 路線を選ぶまでは置けない
        setW(prev => ({
          ...prev, pendingStations: [...prev.pendingStations, s, ...more.map(m => m.st)], lineStationIds: [...prev.lineStationIds, s.id],
          lineAlso: [...prev.lineAlso, ...more.map(m => ({ stationId: m.st.id, lineId: m.lineId }))],
        }))
        break
      case 'station_open':
        setW(prev => ({
          ...prev, pendingStations: [...prev.pendingStations, s, ...more.map(m => m.st)],
          soItems: [...prev.soItems, { stationId: s.id, lineId: prev.soLineId }, ...more.map(m => ({ stationId: m.st.id, lineId: m.lineId }))],
        }))
        break
    }
  }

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
        if (!w.lineExistingId) return '路線を選択してください'
        if (!w.lineJunctionId && w.lineStationIds.length < 2) return '延伸の起点となる端駅を地図で選ぶか、離れた区間の駅を2つ以上選択してください'
        if (w.lineStationIds.length === 0) return '延伸先の駅を選択してください'
        break
      case 'station_open':
        if (soResolved.length === 0) return '路線を選び、地図をクリックして開業する駅を置いてください'
        break
      case 'line_close':
        if (!w.clLineId) return '廃線にする路線を選択してください'
        if (w.clPartial && !clSection) return '廃止する区間の両端の駅を地図で選択してください'
        if (w.clPartial && clSection?.needsChoice) return '環状線です。廃止する区間がどちら周りかを選択してください'
        break
      case 'station_close':
        if (!w.scStationId) return '廃駅にする駅を選択してください'
        break
      case 'station_change':
        if (w.rows.length === 0) return '変更する駅を地図で選択してください'
        if (w.rows.some(rowIsEmpty)) return '各駅について、変更後の駅名・駅の状態・乗換駅のまとまりのどれかを指定してください'
        break
      case 'line_style_change':
        if (!w.lsLineId) return '路線タイプを変更する路線を選択してください'
        if (!lsSection) return '路線タイプを変更する区間の両端(駅、または線の途中)を地図で選択してください'
        if (lsNeedsChoice) return '環状線です。区間がどちら周りかを選択してください'
        break
      case 'line_rename':
        if (!rnLine || !rnChange) return '路線名を変更する路線を選択してください'
        if (!w.rnName.trim()) return '路線名を入力してください'
        if (rnChange.name === undefined && rnChange.badge === undefined && rnChange.color === undefined)
          return '路線名・路線記号・路線色のどれかを変更してください'
        break
      case 'line_repaint':
        if (w.rpItems.length > 0 && !w.clLineId) break   // 追加済みの区間だけを塗り替える
        if (!w.clLineId || !clSection) return '塗り替える路線と、区間の両端の駅を地図で選択してください'
        if (clSection.needsChoice) return '環状線です。塗り替える区間がどちら周りかを選択してください'
        if (!rpTargetOk) return '塗り替え後の路線を指定してください'
        if (rpOverlaps) return '選んだ区間が、追加済みの区間と重なっています'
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

    let newStations = [...data.stations, ...w.pendingStations]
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
        case 'line_extend': return `${data.lines.find(l => l.id === w.lineExistingId)?.name} ${w.lineJunctionId ? '延伸' : '開業'}`
        case 'station_open': return `${soResolved.map(it => allStations.find(s => s.id === it.stationId)?.name).join('・')} 開業`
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
          const nm = (id: string) => allStations.find(s => s.id === id)?.name
          if (w.rows.length > 1) return `${w.rows.map(r => nm(r.stationId)).join('・')} 変更`
          const r = w.rows[0]
          const state = r.newState === 'suspended' ? ' 休止' : r.newState === 'active' ? ' 営業再開' : ''
          return r.newName.trim() ? `${nm(r.stationId)} → ${r.newName.trim()} 改称${state}` : `${nm(r.stationId)}${state}`
        }
        case 'line_style_change': {
          return `${data.lines.find(l => l.id === w.lsLineId)?.name} ${lsFromName}〜${lsToName} ${LINE_STYLE_LABELS[w.lsStyle]}に変更`
        }
        case 'section_replace': return `${data.lines.find(l => l.id === w.srOldLineId)?.name} 区間改編`
        case 'line_repaint': {
          const first = w.rpItems[0] ?? rpCurrent
          return first ? rpItemText(first) : '(イベント)'
        }
        case 'line_rename':
          return rnChange?.name !== undefined ? `${rnLine?.name} → ${rnChange.name} 改称`
            : `${rnLine?.name} ${[rnChange?.badge !== undefined ? '路線記号' : '', rnChange?.color !== undefined ? '路線色' : ''].filter(Boolean).join('・')}変更`
        default: return '(イベント)'
      }
    }
    const label = w.label.trim() || autoLabel()

    let event: RailwayEvent
    let moreEvents: RailwayEvent[] = []   // 同時に起こる(同じ日付・順番の)イベント
    // 開業・延伸する区間の路線タイプ(通常以外なら、できる駅間すべてに設定する)
    // 休止駅として開業する駅(このイベントの駅に含まれるものだけ)
    const suspendedOf = (ids: string[]) => {
      const list = w.lineSuspendedIds.filter(id => ids.includes(id))
      return list.length > 0 ? list : undefined
    }
    // 区間の先に元の路線が残る場合の、後ろ側の路線(元の路線と同じ名前・色の別路線)を作る
    const makeTailLine = (srcLineId: string): string | undefined => {
      const src = newLines.find(l => l.id === srcLineId)
      if (!src) return undefined
      const id = genId()
      newLines = [...newLines, { ...src, id, parentLineId: src.parentLineId ?? src.id }]
      // アニメーションの向きの設定を引き継ぐ(路線の形は、元の路線のものがそのまま使われる)
      const srcGeo = newGeometries.find(g => g.lineId === srcLineId)
      if (srcGeo) newGeometries = [...newGeometries, { ...srcGeo, lineId: id, segments: [] }]
      return id
    }

    // なぞって塗り替える区間を、イベントに持たせる形にする。
    // 区間の端は、元の路線がその先に残るなら乗換駅(選んだときに作った駅を使う)、
    // 残らないなら元の路線の駅をそのままこの路線の駅にする(作った駅は使わない)
    let lineIds = w.lineStationIds
    const takenRuns: Set<string>[] = []   // 塗り替える区間ごとの、この路線の駅
    const takeovers: Takeover[] = []
    if (w.type === 'line_open' || w.type === 'line_extend') {
      for (const t of w.lineTakeovers) {
        const xs0 = activeStationsOnLine(t.lineId)
        const loop = isLoop(xs0)
        const xs = t.wrap ? rotateForWrap(xs0, t.fromId, t.toId) : xs0
        const i = xs.indexOf(t.fromId), j = xs.indexOf(t.toId)
        if (i === -1 || j === -1 || i === j) continue
        const lo = Math.min(i, j), hi = Math.max(i, j)
        const headKeeps = lo >= 1, tailKeeps = hi <= xs.length - 2
        // 環状線は、区間を外しても両端の駅が元の路線に残る
        const keepsAt = (idx: number) => loop || (idx === lo ? headKeeps : tailKeeps)
        const takeSource = (own: string, src: string) => {
          lineIds = lineIds.map(x => (x === own ? src : x))
          newStations = newStations.filter(st => st.id !== own)
          return src
        }
        const asFrom = !keepsAt(i) && lineIds.includes(t.fromOwn) ? takeSource(t.fromOwn, t.fromId) : t.fromOwn
        const asTo = !keepsAt(j) ? takeSource(t.toOwn, t.toId) : t.toOwn
        takeovers.push({
          lineId: t.lineId, fromStationId: t.fromId, toStationId: t.toId, as: [asFrom, asTo],
          tailLineId: headKeeps && tailKeeps ? makeTailLine(t.lineId) : undefined,
          ...(t.wrap && loop ? { wrap: true } : {}),
        })
        takenRuns.push(new Set([asFrom, ...t.interior, asTo]))
      }
    }
    // 塗り替える区間は元の路線の形と路線タイプを引き継ぐので、ここでは設定しない
    const styledSegments = (ids: string[]): LineSegmentGeometry[] | undefined => {
      if (w.lineStyle === 'normal') return undefined
      const segs = ids.slice(0, -1)
        .map((id, i) => ({ fromStationId: id, toStationId: ids[i + 1], waypoints: [], style: w.lineStyle }))
        .filter(sg => !takenRuns.some(run => run.has(sg.fromStationId) && run.has(sg.toStationId)))
      return segs.length > 0 ? segs : undefined
    }

    switch (w.type) {
      case 'line_open': {
        // 新規路線を開業
        const lineId = genId()
        newLines = [...newLines, { id: lineId, name: w.lineNewName.trim(), color: w.lineNewColor }]
        event = { id: genId(), date, orderIndex, type: 'line_open', lineId, stationIds: lineIds, label,
          suspendedStationIds: suspendedOf(lineIds), stationOps: stationOps(),
          takeovers: takeovers.length > 0 ? takeovers : undefined,
          segments: styledSegments(lineIds) }
        updateGeo(lineId, { animDirection: w.lineAnimDir })
        break
      }
      case 'line_extend': {
        if (!w.lineJunctionId) {
          // 既存路線の離れた区間: 元の路線と同じ路線名・色の、別の線として開業する
          const src = newLines.find(l => l.id === rootOfLine(w.lineExistingId)) ?? newLines.find(l => l.id === w.lineExistingId)
          if (!src) return
          const lineId = genId()
          newLines = [...newLines, { ...src, id: lineId, parentLineId: src.parentLineId ?? src.id }]
          event = { id: genId(), date, orderIndex, type: 'line_open', lineId, stationIds: lineIds, label,
            suspendedStationIds: suspendedOf(lineIds), stationOps: stationOps(),
            takeovers: takeovers.length > 0 ? takeovers : undefined,
            segments: styledSegments(lineIds) }
          updateGeo(lineId, { animDirection: w.lineAnimDir })
          break
        }
        // 既存路線を延伸。駅は起点から近い順に選んでいるので、始点側への延伸では並びを逆にする
        const curIds = activeStationsOnLine(w.lineExistingId)
        const direction = w.lineJunctionId === curIds[0] ? 'start' : 'end'
        const stationIds = direction === 'start' ? [...lineIds].reverse() : lineIds
        event = { id: genId(), date, orderIndex, type: 'line_extend', lineId: w.lineExistingId, stationIds, direction, label,
          suspendedStationIds: suspendedOf(stationIds), stationOps: stationOps(),
          takeovers: takeovers.length > 0 ? takeovers : undefined,
          // 新しくできる駅間: 起点の駅と、延伸する駅(路線の並び順)
          segments: styledSegments(direction === 'start' ? [...stationIds, w.lineJunctionId!] : [w.lineJunctionId!, ...stationIds]) }
        updateGeo(w.lineExistingId, { extAnimFrom: w.lineExtAnimFrom })
        break
      }
      case 'station_open':
        event = withOpenItems({ id: genId(), date, orderIndex, type: 'station_open', stationId: '', lineId: '', afterStationId: null, label }, soResolved)
        break
      case 'line_close':
        if (clSection && !clSection.whole) {
          // 一部区間の廃止。両側が路線として残るなら、後ろ側は同じ名前・色の別路線として扱う
          const tailLineId = clSection.headKeeps && clSection.tailKeeps ? makeTailLine(w.clLineId) : undefined
          event = {
            id: genId(), date, orderIndex, type: 'section_close', lineId: w.clLineId,
            fromStationId: clSection.fromId, toStationId: clSection.toId,
            tailLineId, wrap: clSection.wrap || undefined, eraseFrom: w.clAnimDirection, label, stationOps: stationOps(),
          }
        } else {
          event = { id: genId(), date, orderIndex, type: 'line_close', lineId: w.clLineId, label, stationOps: stationOps() }
          updateGeo(w.clLineId, { closeAnimDirection: w.clAnimDirection })
        }
        break
      case 'station_close':
        event = { id: genId(), date, orderIndex, type: 'station_close', stationId: w.scStationId, lineIds: w.scAllLines ? undefined : w.scLineIds, label }
        break
      case 'station_change': {
        const base: StationChangeEvent = { id: genId(), date, orderIndex, type: 'station_change', stationId: '', label }
        event = withChangeItems(base, rowsToItems(w.rows))
        break
      }
      case 'line_style_change':
        event = {
          id: genId(), date, orderIndex, type: 'line_style_change', lineId: w.lsLineId,
          fromStationId: lsSection!.fromId, toStationId: lsSection!.toId, style: w.lsStyle, label,
          fromPoint: lsSection!.fromPoint, toPoint: lsSection!.toPoint, wrap: w.lsWrap || undefined, stationOps: stationOps(),
          animFrom: w.lsAnimFrom === 'end' ? 'end' : undefined,
        }
        break
      case 'line_repaint': {
        // 塗り替える区間を、ひとつずつ順にイベントにする(すべて同じ日付・順番にして、同時に起こす)。
        // 2つ目からは、先の区間を塗り替えたあとの状態に対して作る(同じ路線の別の区間は、分かれた残り側の路線にあることがある)
        const built: RailwayEvent[] = []
        const made = new Map<string, string>()   // このイベントで作った新しい路線(名前と色 → id)
        const rootOf = (id: string) => newLines.find(l => l.id === id)?.parentLineId ?? id
        for (const it of [...w.rpItems, ...(rpCurrent ? [rpCurrent] : [])]) {
          const state = built.length === 0 ? mapState
            : computeMapState(newStations, newLines, [...data.events, ...built], date, orderIndex)
          const groupKey = makeGroupKey(newStations)
          const srcLine = state.activeLines.find(al => rootOf(al.line.id) === rootOf(it.lineId)
            && al.stationIds.includes(it.fromId) && al.stationIds.includes(it.toId))
          if (!srcLine) continue
          // 環状線の、継ぎ目をまたぐ側: 並びを回して、区間がひと続きになるようにする
          const loop = isLoop(srcLine.stationIds)
          const xs = it.wrap ? rotateForWrap(srcLine.stationIds, it.fromId, it.toId) : srcLine.stationIds
          const i = Math.min(xs.indexOf(it.fromId), xs.indexOf(it.toId)), j = Math.max(xs.indexOf(it.fromId), xs.indexOf(it.toId))
          if (i === j) continue
          const section = xs.slice(i, j + 1)
          const first = section[0], last = section[section.length - 1]
          const tailLineId = i >= 1 && j <= xs.length - 2 ? makeTailLine(srcLine.line.id) : undefined
          // 環状線は、区間を外しても両端の駅が元の路線に残る
          const headKeeps = loop || i >= 1, tailKeeps = loop || j <= xs.length - 2
          // 区間の端: 元の路線がその先に残るなら、同じ位置に塗り替え後の路線の駅を作る(乗換駅)。残らないなら元の駅を使う
          const endNode = (sid: string, keeps: boolean): string => {
            const own = keeps ? ownStationAt(sid) : null
            if (!own) return sid
            newStations = [...newStations, own]
            return own.id
          }
          // 塗り替え後の路線。新しい路線は、同じ名前・色なら同じ路線にまとめる
          const madeKey = `${it.newName}|${it.newColor}`
          const targetId = it.useExisting ? it.existingId : made.get(madeKey)
          let lineId: string
          let direction: 'start' | 'end' | undefined
          let stationIds: string[]
          let as: [string, string]
          // 塗り替え後の路線がすでにあり、その端が区間の端と同じ駅(乗換駅)なら、その路線を区間のぶん延ばす
          const pieces = targetId ? state.activeLines.filter(al => rootOf(al.line.id) === rootOf(targetId)) : []
          type Join = { al: typeof pieces[number]; dir: 'start' | 'end'; node: string; at: 'first' | 'last' }
          let join: Join | undefined
          for (const al of pieces) {
            const ends: [Join['dir'], string][] = [['end', al.stationIds[al.stationIds.length - 1]], ['start', al.stationIds[0]]]
            for (const [dir, node] of ends) {
              if (join) break
              if (groupKey(node) === groupKey(first)) join = { al, dir, node, at: 'first' }
              else if (groupKey(node) === groupKey(last)) join = { al, dir, node, at: 'last' }
            }
          }
          if (join) {
            lineId = join.al.line.id
            direction = join.dir
            as = join.at === 'first' ? [join.node, endNode(last, tailKeeps)] : [endNode(first, headKeeps), join.node]
            const full = [as[0], ...section.slice(1, -1), as[1]]
            // つなぐ駅から外側へ向かう並び
            const outward = join.at === 'first' ? full.slice(1) : full.slice(0, -1).reverse()
            stationIds = direction === 'end' ? outward : [...outward].reverse()
          } else {
            if (!targetId) {
              lineId = genId()
              newLines = [...newLines, { id: lineId, name: it.newName, color: it.newColor }]
              made.set(madeKey, lineId)
            } else if (pieces.length === 0) {
              lineId = targetId   // その時点に無い路線: 区間がそのままその路線になる
            } else {
              // その時点にある路線とつながらない: 同じ名前・色の、離れた区間として扱う
              const src = newLines.find(l => l.id === targetId)!
              lineId = genId()
              newLines = [...newLines, { ...src, id: lineId, parentLineId: src.parentLineId ?? src.id }]
            }
            as = [endNode(first, headKeeps), endNode(last, tailKeeps)]
            stationIds = [as[0], ...section.slice(1, -1), as[1]]
          }
          built.push({
            id: genId(), date, orderIndex, type: 'line_repaint', lineId, stationIds, direction,
            // 説明を入力した場合は最初のイベントに付け、ほかは自動の説明にする
            label: built.length === 0 ? label : rpItemText(it),
            takeovers: [{ lineId: srcLine.line.id, fromStationId: first, toStationId: last, tailLineId, as, ...(it.wrap && loop ? { wrap: true } : {}) }],
          })
        }
        if (built.length === 0) return
        event = built[0]
        moreEvents = built.slice(1)
        break
      }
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
      case 'line_rename':
        event = { id: genId(), date, orderIndex, type: 'line_rename', lineId: w.rnLineId, label, ...rnChange }
        break
      default: return
    }

    if (w.camera === 'overview' && canFollow(event)) event = { ...event, camera: 'overview' }

    newEvents = [...newEvents, event, ...moreEvents].sort((a, b) => {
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
        .filter(al => !extRoot || rootOfLine(al.line.id) === extRoot)
        .flatMap(al => [al.stationIds[0], al.stationIds[al.stationIds.length - 1]])
        .filter(Boolean))]
    : []

  // 休止駅として開業する駅は、地図でも灰色で見せる
  const markSuspended = <T extends { id: string; suspended?: boolean }>(s: T): T =>
    ((w.type === 'line_open' || w.type === 'line_extend') && w.lineStationIds.includes(s.id) && w.lineSuspendedIds.includes(s.id))
      || (w.type === 'station_open' && w.soItems.some(it => it.stationId === s.id && it.suspended))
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
          hint: '駅をクリックして順番に選択 / 空白をクリックして新駅を配置 / 別の路線の駅から駅へドラッグすると、その間をなぞって塗り替え' }
      case 'line_extend':
        if (isIsland) {
          return { mode: 'multi-select', selectedIds: w.lineStationIds, canPlace: true,
            hint: '離れた区間として開業: 駅をクリックして順番に選択 / 空白をクリックして新駅を配置 / 同じ路線の駅を選ぶと、その駅につながる / 別の路線の駅から駅へドラッグすると、その間をなぞって塗り替え' }
        }
        if (!w.lineJunctionId) {
          return { mode: 'single-select', selectedIds: [], highlightStationIds: extEndpoints, canPlace: !!w.lineExistingId,
            highlightLineId: w.lineExistingId || undefined,
            hint: w.lineExistingId
              ? '紫色の端駅をクリックすると、そこから延伸 / ほかの駅・空白から始めると、離れた区間として開業'
              : '紫色の端駅をクリックして、延伸する路線と起点を選択' }
        }
        return { mode: 'multi-select', selectedIds: w.lineStationIds,
          previewFromId: w.lineJunctionId,   // 起点の既存駅から、延伸先の駅へ点線をつなぐ
          highlightStationIds: [w.lineJunctionId],
          highlightLineId: w.lineExistingId || undefined, canPlace: true,
          hint: '延伸先の駅を起点から近い順にクリック / 空白をクリックして新駅を配置 / 別の路線の駅から駅へドラッグすると、その間をなぞって塗り替え' }
      case 'station_open':
        // 路線を選ぶまでは駅を置けない(地図で路線をクリックして選ぶ)。選んだ後は、クリックした位置に近い線の上に駅を置く
        if (!w.soLineId) {
          return { mode: 'single-select', selectedIds: [], segmentMode: 'select',
            hint: 'まず、駅を追加する路線をクリックして選択' }
        }
        return { mode: 'multi-select', selectedIds: [],
          highlightLineId: w.soLineId, canPlace: true, snapOntoLine: true,
          hint: 'クリックした位置にいちばん近い線の上に新駅を配置(続けて何駅でも置けます)' }
      case 'station_close':
        return { mode: 'single-select', selectedIds: w.scStationId ? [w.scStationId] : [],
          hint: '廃駅にする駅をクリックして選択' }
      case 'station_change':
        return { mode: 'single-select', selectedIds: [], highlightStationIds: w.rows.map(r => r.stationId),
          hint: '駅名・状態を変更する駅をクリックして選択(複数選べます。もう一度クリックで外す)' }
      case 'line_style_change':
        return { mode: 'multi-select', selectedIds: w.lsEnds.flatMap(e => ('stationId' in e ? [e.stationId] : [])),
          markPoints: w.lsEnds.flatMap(e => ('point' in e ? [e.point] : [])),
          // 選んだ区間の駅(環状線では、選んだ周りの側)
          highlightStationIds: lsSpec && !lsNeedsChoice ? sectionOf(activeStationsOnLine(w.lsLineId), lsSpec)?.stations : undefined,
          highlightLineId: w.lsLineId || undefined, segmentMode: 'select',
          hint: '区間の両端を順にクリック(駅、または線の途中のどこでも)' }
      case 'line_rename':
        return { mode: 'readonly', selectedIds: [], segmentMode: 'select',
          // 分かれた区間がある路線は、路線全体を選んでいるので、どれか1つだけを目立たせない
          highlightLineId: mapState.activeLines.filter(al => (al.line.parentLineId ?? al.line.id) === w.rnLineId).length === 1
            ? mapState.activeLines.find(al => (al.line.parentLineId ?? al.line.id) === w.rnLineId)?.line.id : undefined,
          hint: '路線名を変更する路線をクリックして選択' }
      case 'line_repaint':
        return { mode: 'multi-select',
          // 選んだ区間の駅すべて(どの範囲が塗り替わるかが分かるようにする)
          selectedIds: clSection && !clSection.needsChoice ? rpSectionIds({ lineId: w.clLineId, fromId: clSection.fromId, toId: clSection.toId, wrap: clSection.wrap })
            : [w.clFromId, w.clToId].filter((id): id is string => !!id),
          highlightLineId: w.clLineId || undefined, segmentMode: 'select',
          highlightStationIds: w.rpItems.flatMap(rpSectionIds),   // 追加済みの区間の駅
          hint: '塗り替える区間をクリック / 区間の両端の駅を順にクリックして範囲を指定(紫の駅 = 追加済みの区間)' }
      case 'line_close':
        if (w.clPartial) {
          return { mode: 'multi-select',
            // 選んだ区間の駅すべて(環状線では、選んだ周りの側)
            selectedIds: clSection && !clSection.needsChoice
              ? sectionOf(activeStationsOnLine(w.clLineId), { fromStationId: clSection.fromId, toStationId: clSection.toId, wrap: clSection.wrap })?.stations ?? []
              : [w.clFromId, w.clToId].filter((id): id is string => !!id),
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
        <>
        {/* 環状線で区間の両端を選んだ: どちら周りの区間かを選ぶ */}
        {takeAsk && takeChoices.length > 0 && (
          <div className="absolute top-14 left-1/2 -translate-x-1/2 z-20 w-[min(26rem,92%)] bg-slate-800 border border-amber-500/60 rounded-lg shadow-xl p-3 space-y-2">
            <p className="text-sm text-amber-200 font-medium">環状線です。どちら周りの区間をなぞって塗り替えますか？</p>
            {takeChoices.map(c => (
              <button key={String(c.wrap)} onClick={() => { setW(c.next); setTakeAsk(null) }}
                className="w-full text-left text-sm bg-slate-700 hover:bg-blue-600 text-white rounded px-3 py-2">
                {c.text}
                <span className="block text-xs text-slate-300">途中の駅 {c.count}駅</span>
              </button>
            ))}
            <button onClick={() => setTakeAsk(null)} className="text-xs text-slate-400 hover:text-white">やめる</button>
          </div>
        )}
        {clSection?.needsChoice && (
          <div className="absolute top-14 left-1/2 -translate-x-1/2 z-20 w-[min(26rem,92%)] bg-slate-800 border border-amber-500/60 rounded-lg shadow-xl p-3 space-y-2">
            <p className="text-sm text-amber-200 font-medium">環状線です。どちら周りの区間を{w.type === 'line_repaint' ? '塗り替え' : '廃止し'}ますか？</p>
            {clChoices.map(c => (
              <button key={String(c.wrap)} onClick={() => patch({ clWrap: c.wrap })}
                className="w-full text-left text-sm bg-slate-700 hover:bg-blue-600 text-white rounded px-3 py-2">
                {c.text}
                <span className="block text-xs text-slate-300">途中の駅 {c.count}駅</span>
              </button>
            ))}
            <button onClick={() => patch({ clFromId: null, clToId: null, clWrap: null })} className="text-xs text-slate-400 hover:text-white">選び直す</button>
          </div>
        )}
        {lsNeedsChoice && (
          <div className="absolute top-14 left-1/2 -translate-x-1/2 z-20 w-[min(26rem,92%)] bg-slate-800 border border-amber-500/60 rounded-lg shadow-xl p-3 space-y-2">
            <p className="text-sm text-amber-200 font-medium">環状線です。どちら周りの区間にしますか？</p>
            {lsChoices.map(c => (
              <button key={String(c.wrap)} onClick={() => patch({ lsWrap: c.wrap })}
                className="w-full text-left text-sm bg-slate-700 hover:bg-blue-600 text-white rounded px-3 py-2">
                {c.text}
                <span className="block text-xs text-slate-300">途中の駅 {c.count}駅</span>
              </button>
            ))}
            <button onClick={() => patch({ lsEnds: [], lsWrap: null })} className="text-xs text-slate-400 hover:text-white">選び直す</button>
          </div>
        )}
        <MapEditor
          stations={datedStations.map(markSuspended)} pendingStations={w.pendingStations.map(markSuspended)}
          mapState={mapState} geometries={geometries}
          mode={map.mode} selectedIds={map.selectedIds} previewFromId={map.previewFromId}
          highlightStationIds={map.highlightStationIds}
          highlightLineId={map.highlightLineId}
          onStationClick={handleStationClick}
          onStationDrag={w.type === 'line_open' || w.type === 'line_extend' ? dragTakeover : undefined}
          stationDragSection={(a, b) => planTakeover(a, b)?.section ?? null}
          onPlace={map.canPlace ? handlePlace : undefined}
          segmentMode={map.segmentMode}
          allowLink={w.type === 'line_open' || w.type === 'line_extend'}
          alsoPlace={w.type === 'line_open' || w.type === 'line_extend' || w.type === 'station_open'}
          placeLineId={w.type === 'station_open' ? w.soLineId || undefined : w.type === 'line_extend' ? w.lineExistingId || undefined : undefined}
          onSegmentClick={handleSegmentClick}
          markPoints={map.markPoints}
          snapPlace={map.snapOntoLine ? p => soLocate(p) ?? p : undefined}
          hint={map.hint}
          canvas={data.canvas} styleScale={data.styleScale} backgrounds={data.backgrounds}
        />
        </>,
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
                ${w.type === t || (t === 'line_open' && w.type === 'line_extend') ? 'bg-blue-600 border-blue-500 text-white font-medium' : 'border-slate-600 text-slate-300 hover:bg-slate-700'}`}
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
              {/* 新しい路線か、すでにある路線か */}
              <div className="flex gap-1 bg-slate-800 rounded-lg p-1">
                {([['line_open', '新規路線'], ['line_extend', '既存路線']] as const).map(([t, text]) => (
                  <button key={t}
                    onClick={() => { if (w.type !== t) setW(prev => ({ ...initState(), date: prev.date, label: prev.label, camera: prev.camera, type: t })) }}
                    aria-pressed={w.type === t}
                    className={`flex-1 text-sm py-1.5 rounded-md ${w.type === t ? 'bg-blue-600 text-white font-medium' : 'text-slate-300 hover:bg-slate-700'}`}>
                    {text}
                  </button>
                ))}
              </div>
              {/* 既存路線: 対象の路線(地図で端駅をクリックすれば自動で入る) */}
              {isExtend && (
                <Field label="路線(延伸、または離れた区間の開業)">
                  <LineSelector
                    lines={rnLines}
                    value={extRoot}
                    onChange={v => patch({ lineExistingId: v, lineJunctionId: null, lineStationIds: [], lineTakeovers: [] })}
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
              {isExtend && !w.lineJunctionId && !isIsland && (
                <Field label="延伸の起点">
                  <p className="text-xs text-slate-400 leading-relaxed">
                    右の地図で、紫色の端駅をクリックすると、そこから延伸します。
                    路線を選んでから、端駅以外の駅や空白から始めると、その路線の離れた区間として開業します。
                    延伸先で同じ路線の駅を選ぶと、乗換駅にはならず、その駅につながります(端どうしがつながれば1本の線になります)。
                  </p>
                </Field>
              )}

              {isExtend && w.lineJunctionId && (
                <div className="flex items-center gap-2">
                  <span className="text-xs text-slate-400">延伸起点:</span>
                  <span className="text-sm text-white bg-purple-800 px-2 py-0.5 rounded">{junctionName}</span>
                  <button onClick={() => patch({ lineExistingId: '', lineJunctionId: null, lineStationIds: [], lineTakeovers: [] })}
                    className="text-xs text-slate-400 hover:text-white">変更</button>
                </div>
              )}

              {isIsland && (
                <div className="flex items-center gap-2">
                  <span className="text-sm text-white bg-emerald-800 px-2 py-0.5 rounded">離れた区間として開業</span>
                  <button onClick={() => patch({ lineStationIds: [], lineTakeovers: [], pendingStations: [] })}
                    className="text-xs text-slate-400 hover:text-white">やり直す</button>
                </div>
              )}
              {/* 駅選択 */}
              {(!isExtend || w.lineJunctionId || isIsland) && (
                <Field label={isIsland ? '経由駅（右の地図で順番にクリック）' : isExtend ? '延伸先の駅（右の地図で、起点から近い順にクリック）' : '経由駅（右の地図で順番にクリック）'}>
                  <StationOrderList stationIds={w.lineStationIds} allStations={datedStations} pendingStations={w.pendingStations}
                    onReorder={ids => patch(settleTakeovers(ids, w.lineTakeovers))}
                    onRemove={removeLineStation}
                    suspendedIds={w.lineSuspendedIds}
                    onToggleSuspended={id => patch({ lineSuspendedIds: w.lineSuspendedIds.includes(id)
                      ? w.lineSuspendedIds.filter(x => x !== id) : [...w.lineSuspendedIds, id] })} />
                  <p className="text-xs text-slate-500 mt-1">「休止」を押した駅は、休止駅(灰色)として開業します</p>
                </Field>
              )}

              {/* なぞって塗り替える区間 */}
              {w.lineTakeovers.length > 0 && (
                <Field label="なぞって塗り替える区間(別の路線から、この路線に置き換える)">
                  <ul className="space-y-1">
                    {w.lineTakeovers.map(t => {
                      const nm = (id: string) => allStations.find(st => st.id === id)?.name ?? ''
                      return (
                        <li key={t.toOwn} className="flex items-center gap-2 bg-fuchsia-900/40 rounded px-2 py-1">
                          <span className="flex-1 text-sm text-white">
                            {data.lines.find(l => l.id === t.lineId)?.name} {nm(t.fromId)}〜{nm(t.toId)}
                          </span>
                          <button onClick={() => patch(settleTakeovers(w.lineStationIds, w.lineTakeovers, [t]))}
                            title="この区間を置き換えず、2つの駅を新しい線路で結びます"
                            className="text-xs text-slate-300 hover:text-white underline">塗り替えをやめる</button>
                        </li>
                      )
                    })}
                  </ul>
                  <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                    この区間は元の路線から外れ、この路線の区間になります(形と路線タイプは引き継ぎます)。
                    区間の端に元の路線が残る場合、その駅は乗換駅になります。再生時は、元の線の上をなぞって伸びます。
                  </p>
                </Field>
              )}

              {/* 路線タイプ(形は、保存後にイベントの編集で整える) */}
              {(!isExtend || w.lineJunctionId || isIsland) && (
                <Field label={isExtend && !isIsland ? '延伸する区間の路線タイプ' : '路線タイプ'}>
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
              {(!isExtend || isIsland) && w.lineStationIds.length >= 2 && (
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
              {stationOpsField}
            </>
          )
        })()}

        {/* ──── station_open ──── */}
        {w.type === 'station_open' && (
          <>
            <p className="text-xs text-slate-400">まず路線を選び(右の地図で路線をクリックしても選べます)、次に地図をクリックして新駅を置きます。駅は線の上に乗り、挿入位置も自動で決まります。続けて置けば、複数の駅を同時に開業できます(路線を選び直して、別の路線にも置けます)</p>
            <Field label="駅を置く路線">
              <LineSelector lines={activeLines} value={w.soLineId} onChange={v => patch({ soLineId: v })} />
            </Field>
            <Field label={`開業する駅（${soResolved.length}駅。右の地図をクリックして追加）`}>
              {soResolved.length === 0 && <p className="text-xs text-slate-500">未配置</p>}
              <ol className="space-y-1">
                {soResolved.map(it => {
                  const nm = (id: string | null) => allStations.find(s => s.id === id)?.name ?? ''
                  return (
                    <li key={it.stationId} className="flex items-center gap-2 bg-slate-700 rounded px-2 py-1">
                      <span className="flex-1 min-w-0 text-white text-sm truncate">
                        {nm(it.stationId)}
                        {w.pendingStations.some(st => st.id === it.stationId && st.linkedTo) && <span className="text-xs text-purple-300 ml-1">乗換駅</span>}
                        <span className="text-xs text-slate-400 ml-2">
                          {data.lines.find(l => l.id === it.lineId)?.name} ／ {it.afterStationId ? `${nm(it.afterStationId)} の次` : '先頭'}
                        </span>
                      </span>
                      <button
                        onClick={() => patch({ soItems: w.soItems.map(x => (x.stationId === it.stationId ? { ...x, suspended: !x.suspended || undefined } : x)) })}
                        aria-pressed={!!it.suspended} title="休止駅として開業する(灰色で表示)"
                        className={`text-xs px-1.5 py-0.5 rounded shrink-0 ${it.suspended ? 'bg-slate-400 text-slate-900 font-medium' : 'bg-slate-600 text-slate-400 hover:text-white'}`}>
                        休止
                      </button>
                      <button
                        onClick={() => patch({
                          // (この駅の乗換駅として同時に開業する駅も、一緒に外す)
                          soItems: w.soItems.filter(x => x.stationId !== it.stationId && w.pendingStations.find(st => st.id === x.stationId)?.linkedTo !== it.stationId),
                          pendingStations: w.pendingStations.filter(x => x.id !== it.stationId && x.linkedTo !== it.stationId),
                        })}
                        aria-label={`${nm(it.stationId)}を削除`} className="text-red-400 hover:text-red-300 text-xs px-1">✕</button>
                    </li>
                  )
                })}
              </ol>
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
                {clChoices.length === 2 && (
                  <div className="mt-2 space-y-1">
                    <p className="text-xs text-slate-400">環状線: どちら周りの区間を廃止するか</p>
                    {clChoices.map(c => (
                      <button key={String(c.wrap)} onClick={() => patch({ clWrap: c.wrap })} aria-pressed={w.clWrap === c.wrap}
                        className={`w-full text-left text-xs rounded px-2 py-1 ${w.clWrap === c.wrap ? 'bg-blue-600 text-white' : 'bg-slate-700 text-slate-300 hover:bg-slate-600'}`}>
                        {c.text}
                      </button>
                    ))}
                  </div>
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
            {stationOpsField}
          </>
        )}

        {/* ──── line_repaint (路線の塗り替え・一括) ──── */}
        {w.type === 'line_repaint' && (
          <>
            <p className="text-xs text-slate-400 leading-relaxed">
              路線の一部(または全部)を、まとめて別の路線に切り替えます。線をなぞるアニメーションはせず、全体表示のまま一度に切り替わります。
              複数の路線・区間を追加すると、すべて同時に切り替わります。
            </p>
            {w.rpItems.length > 0 && (
              <Field label={`同時に塗り替える区間（${w.rpItems.length}件）`}>
                <div className="space-y-1">
                  {w.rpItems.map((it, i) => (
                    <div key={i} className="flex items-center gap-2 bg-fuchsia-900/40 rounded px-2 py-1">
                      <span className="text-xs text-fuchsia-100 flex-1 min-w-0">{rpItemText(it)}</span>
                      <button onClick={() => patch({ rpItems: w.rpItems.filter((_, k) => k !== i) })}
                        title="この区間を外す" className="text-xs text-slate-300 hover:text-white shrink-0">✕</button>
                    </div>
                  ))}
                </div>
              </Field>
            )}
            <Field label="塗り替える路線（右の地図で路線をクリック）">
              <LineSelector lines={activeLines} value={w.clLineId}
                onChange={v => patch({ clLineId: v, clFromId: null, clToId: null })} />
            </Field>
            {w.clLineId && (
              <Field label="塗り替える区間（右の地図で区間か、両端の駅をクリック）">
                {clSection ? (
                  <div className="flex items-center gap-2">
                    <span className="text-sm text-white bg-fuchsia-900/70 px-2 py-0.5 rounded">
                      {allStations.find(s => s.id === clSection.fromId)?.name} 〜 {allStations.find(s => s.id === clSection.toId)?.name}
                    </span>
                    <button onClick={() => patch({ clFromId: null, clToId: null })}
                      className="text-xs text-slate-400 hover:text-white">選び直す</button>
                  </div>
                ) : (
                  <p className="text-xs text-slate-500">{w.clFromId ? 'もう一方の端の駅をクリックしてください' : '未選択'}</p>
                )}
              </Field>
            )}
            <Field label="塗り替え後の路線">
              <div className="flex gap-2 mb-2">
                {([false, true] as const).map(ue => (
                  <button key={String(ue)} onClick={() => patch({ rpUseExisting: ue })}
                    className={`flex-1 text-sm py-1.5 rounded ${w.rpUseExisting === ue ? 'bg-blue-600' : 'bg-slate-700'}`}>
                    {ue ? '既存の路線' : '新しい路線'}
                  </button>
                ))}
              </div>
              {w.rpUseExisting ? (
                <>
                  <LineSelector
                    lines={data.lines.filter(l => !l.parentLineId && l.id !== (data.lines.find(x => x.id === w.clLineId)?.parentLineId ?? w.clLineId))}
                    value={w.rpExistingId} onChange={v => patch({ rpExistingId: v })} />
                  <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                    選んだ路線の端が、区間の端と同じ駅(乗換駅)なら、その路線を区間のぶん延ばします。つながっていなければ、同じ名前・色の離れた区間になります。
                  </p>
                </>
              ) : (
                <div className="flex gap-2">
                  <div className="flex-1">
                    <Inp value={w.rpNewName} onChange={v => patch({ rpNewName: v })} placeholder="路線名" />
                  </div>
                  <input type="color" value={w.rpNewColor} onChange={e => patch({ rpNewColor: e.target.value })}
                    className="w-10 h-9 rounded cursor-pointer bg-transparent border border-slate-600" />
                </div>
              )}
            </Field>
            <div>
              <button
                disabled={!rpCurrent || rpOverlaps}
                onClick={() => { if (rpCurrent) patch({ rpItems: [...w.rpItems, rpCurrent], clLineId: '', clFromId: null, clToId: null }) }}
                className="w-full text-sm py-1.5 rounded bg-slate-700 enabled:hover:bg-slate-600 disabled:opacity-40">
                + この区間を追加して、別の区間も選ぶ
              </button>
              <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                {rpOverlaps ? '選んだ区間が、追加済みの区間と重なっています。'
                  : '同時に塗り替える区間を増やせます。塗り替え後の路線は区間ごとに選べ、新しい路線は同じ名前・色なら同じ路線になります。'}
              </p>
            </div>
          </>
        )}

        {/* ──── line_rename (路線名変更) ──── */}
        {w.type === 'line_rename' && (
          <>
            <p className="text-xs text-slate-400 leading-relaxed">
              路線名・路線記号・路線色を、この時点から変えます。再生時は全体表示で、路線全体を縁取って見せます(色が変わる場合は、縁取っている間に変わります)。
            </p>
            <Field label="路線名を変更する路線（右の地図で路線をクリック）">
              <LineSelector lines={rnLines} value={w.rnLineId} onChange={rnSelect} />
            </Field>
            {rnLine && (
              <>
                <Field label="変更後の路線名 + 色">
                  <div className="flex gap-2">
                    <div className="flex-1">
                      <Inp value={w.rnName} onChange={v => patch({ rnName: v })} placeholder="路線名" />
                    </div>
                    <input type="color" value={w.rnColor} onChange={e => patch({ rnColor: e.target.value })}
                      className="w-10 h-9 rounded cursor-pointer bg-transparent border border-slate-600" />
                  </div>
                </Field>
                <Field label="変更後の路線記号（空欄なら路線名の先頭1文字）">
                  <Inp value={w.rnBadge} onChange={v => patch({ rnBadge: v })} placeholder="例: 1, S1, JY" />
                </Field>
                <p className="text-xs text-slate-500">変更しない項目は、そのままにしてください。</p>
              </>
            )}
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
                onChange={v => patch({ lsLineId: v, lsEnds: [], lsWrap: null })} />
            </Field>
            {w.lsLineId && (
              <Field label="路線タイプを変える区間（右の地図で、両端にする駅か線の途中をクリック）">
                {lsSection ? (
                  <>
                  <div className="flex items-center gap-2">
                    <span className="text-sm text-white bg-amber-800/70 px-2 py-0.5 rounded">
                      {lsFromName} 〜 {lsToName}
                    </span>
                    <button onClick={() => patch({ lsEnds: [], lsWrap: null })}
                      className="text-xs text-slate-400 hover:text-white">選び直す</button>
                  </div>
                  {lsChoices.length === 2 && (
                    <div className="mt-2 space-y-1">
                      <p className="text-xs text-slate-400">環状線: どちら周りの区間か</p>
                      {lsChoices.map(c => (
                        <button key={String(c.wrap)} onClick={() => patch({ lsWrap: c.wrap })} aria-pressed={w.lsWrap === c.wrap}
                          className={`w-full text-left text-xs rounded px-2 py-1 ${w.lsWrap === c.wrap ? 'bg-blue-600 text-white' : 'bg-slate-700 text-slate-300 hover:bg-slate-600'}`}>
                          {c.text}
                        </button>
                      ))}
                    </div>
                  )}
                  </>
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
            {lsSection && (
              <Field label="アニメーション開始端">
                <div className="flex gap-2">
                  {(['start', 'end'] as const).map(v => (
                    <button key={v} onClick={() => patch({ lsAnimFrom: v })}
                      className={`flex-1 text-sm py-1.5 rounded ${w.lsAnimFrom === v ? 'bg-blue-600' : 'bg-slate-700'}`}>
                      {v === 'start' ? lsFromName : lsToName}
                    </button>
                  ))}
                </div>
              </Field>
            )}
            {stationOpsField}
          </>
        )}

        {/* ──── station_change ──── */}
        {w.type === 'station_change' && (
          <Field label={`変更する駅（${w.rows.length}駅。右の地図で駅をクリックして追加）`}>
            <StationChangeRows rows={w.rows} onChange={rows => patch({ rows })}
              nameOf={id => nodeName(id, allStations.find(s => s.id === id)?.name ?? '')}
              emptyText="未選択。複数の駅を選ぶと、同時に変更できます" transferOf={transferOf} />
          </Field>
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

        {/* 再生時のカメラ */}
        {w.type && w.type !== 'line_repaint' && w.type !== 'section_replace' && w.type !== 'line_rename' && (
          <Field label="再生時のカメラ">
            <div className="flex gap-2">
              {(['follow', 'overview'] as const).map(v => (
                <button key={v} onClick={() => patch({ camera: v })}
                  className={`flex-1 text-sm py-1.5 rounded ${w.camera === v ? 'bg-blue-600' : 'bg-slate-700'}`}>
                  {v === 'follow' ? '追跡(拡大して追う)' : '全体表示'}
                </button>
              ))}
            </div>
          </Field>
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
