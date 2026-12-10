'use client'

import { useState, useCallback, useEffect, useMemo, useRef } from 'react'
import Link from 'next/link'
import { stations as defaultStations, lines as defaultLines, events as defaultEvents } from '@/lib/data'
import { loadData } from '@/lib/store'
import { sectionOf } from '@/lib/section'
import { computeMapState, stationsAt, geometriesAt, hasMoves, linesAt, badgesAt } from '@/lib/engine'
import { cameraOf } from '@/lib/camera'
import type { RailwayData, RailwayEvent } from '@/lib/types'
import MapView, { type SectionCloseHint, type StyleChangeHint, type SectionSwapHint } from './MapView'
import Timeline from './Timeline'
import EventLog from './EventLog'
import ParamsDialog, { useAnimParams } from './ParamsDialog'
import { MAP_FONT } from '@/lib/mapStyle'
import Legend, { LineBadge, type LegendEntry, type LegendHandle, type LineCue } from './Legend'

// ── Play steps ────────────────────────────────────────────────────────────────
// 再生は月単位で進む。範囲は、最初のイベントの月 〜 最後のイベントの月。
// 「ステップ」は、イベントのまとまり(同じ日付・順番)か、月の区切り(その月の終わり)。
// 先頭には、最初の月が始まる前(まだ何もない状態)のステップを置く。

interface PlayStep {
  date: string          // この日付までのイベントを反映する(月の区切りは、その月のどの日付よりも後になる値)
  orderIndex?: number   // undefined = 月の区切り(同じ日付での絞り込みなし)
  monthIdx: number      // 何番目の月か
  hasLineAnim: boolean
  // イベントの前半: 線や駅の移動だけを反映した状態(このあと、同じイベントの本体のステップが続く)
  movesOnly?: boolean
}

// 最初のイベントの月から最後のイベントの月までの一覧 (YYYY-MM)
function buildMonths(events: RailwayEvent[]): string[] {
  if (events.length === 0) return [new Date().toISOString().slice(0, 7)]
  const keys = events.map(e => e.date.slice(0, 7)).sort()
  const [y0, m0] = keys[0].split('-').map(Number)
  const [y1, m1] = keys[keys.length - 1].split('-').map(Number)
  const out: string[] = []
  for (let y = y0, m = m0; y < y1 || (y === y1 && m <= m1); m === 12 ? (y++, m = 1) : m++) {
    out.push(`${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`)
  }
  return out
}

function buildPlaySteps(events: RailwayEvent[], months: string[]): PlayStep[] {
  // 最初の月が始まる前(どのイベントよりも前)
  const steps: PlayStep[] = [{ date: `${months[0]}-00`, orderIndex: undefined, monthIdx: 0, hasLineAnim: false }]
  const sorted = [...events].sort((a, b) => a.date.localeCompare(b.date) || a.orderIndex - b.orderIndex)

  months.forEach((month, monthIdx) => {
    const monthEvts = sorted.filter(e => e.date.slice(0, 7) === month)

    // Unique (date, orderIndex) groups in sorted order
    const seen = new Set<string>()
    for (const e of monthEvts) {
      const key = `${e.date}\t${e.orderIndex}`
      if (seen.has(key)) continue
      seen.add(key)
      const hasLineAnim = monthEvts.some(
        ev => ev.date === e.date && ev.orderIndex === e.orderIndex
          && (ev.type === 'line_open' || ev.type === 'line_extend' || ev.type === 'line_close' || ev.type === 'section_close'
            || ev.type === 'line_style_change' || ev.type === 'line_repaint' || ev.type === 'line_rename'
            || !!ev.badgeOffsets || !!ev.badgeShown               // 路線記号を出し直すアニメーションが終わるまで待つ
            || ev.type === 'station_open'      // 駅開業も、駅の出現アニメーションが終わるまで待つ
            || ev.type === 'station_close'     // 廃駅も、駅が消えるアニメーションが終わるまで待つ
            || !!ev.labelOffsets               // 駅名の位置の移動が終わるまで待つ
            || ev.type === 'station_change')   // 駅の変更も、駅名・状態のアニメーションが終わるまで待つ
      )
      // 線や駅を動かすイベント: まず移動だけを見せ、動き終わってから本体のアニメーションに進む
      if (monthEvts.some(ev => ev.date === e.date && ev.orderIndex === e.orderIndex && hasMoves(ev))) {
        steps.push({ date: e.date, orderIndex: e.orderIndex, monthIdx, hasLineAnim: true, movesOnly: true })
      }
      steps.push({ date: e.date, orderIndex: e.orderIndex, monthIdx, hasLineAnim })
    }

    // 月の区切り: バーでどの月にも移動できるようにする
    steps.push({ date: `${month}-99`, orderIndex: undefined, monthIdx, hasLineAnim: false })
  })

  return steps
}

// ── 画面に重ねる表示部品 ─────────────────────────────────────────────────────

// イベントが対象とする路線
function eventLineId(e: RailwayEvent): string | undefined {
  switch (e.type) {
    case 'line_open': case 'line_extend': case 'line_close': case 'station_open': case 'section_close':
    case 'line_style_change': case 'line_repaint': case 'line_rename': return e.lineId
    case 'section_replace': return e.oldLineId
    default: return undefined
  }
}

function formatDate(date: string): string {
  const [y, m, d] = date.split('-').map(Number)
  return `${y}年${m}月${d}日`
}

// ── Component ─────────────────────────────────────────────────────────────────

export default function RailwayApp() {
  const [data, setData] = useState<RailwayData>({
    stations: defaultStations, lines: defaultLines, events: defaultEvents, geometries: [],
  })
  const [stepIdx, setStepIdx] = useState(-1)   // -1 = not yet initialized
  const [isPlaying, setIsPlaying] = useState(false)
  // 速さ・待ち時間などの調整値(ヘッダーの「設定」で編集)
  const [params, setParams] = useAnimParams()
  const [showParams, setShowParams] = useState(false)
  // 路線アニメーションが終わったステップ(-1 = まだ)。描画の長さが路線ごとに違うので、完了を待って次へ進む
  const [animDoneStep, setAnimDoneStep] = useState(-1)
  // 凡例のアニメーションが動いているか(終わるまで、次のステップへ進まない)
  const [legendBusy, setLegendBusy] = useState(false)
  const legendRef = useRef<LegendHandle>(null)
  const handleLineCue = useCallback((c: LineCue) => legendRef.current?.cue(c), [])

  useEffect(() => {
    const stored = loadData()
    setData(stored)
  }, [])

  const months = useMemo(() => buildMonths(data.events), [data.events])
  const playSteps = useMemo(() => buildPlaySteps(data.events, months), [data.events, months])

  // 最初のステップ(最初の月が始まる前)から始める。データが変わってステップが減った場合も範囲内に収める
  useEffect(() => {
    if (playSteps.length > 0 && (stepIdx < 0 || stepIdx >= playSteps.length)) setStepIdx(0)
  }, [playSteps, stepIdx])

  const currentStep = stepIdx >= 0 && stepIdx < playSteps.length ? playSteps[stepIdx] : null
  const monthIdx = currentStep?.monthIdx ?? 0
  const [curYear, curMonth] = (months[monthIdx] ?? '').split('-').map(Number)

  // ── Play loop ─────────────────────────────────────────────────────────────
  // - 路線アニメーションのあるステップ: 描画の完了(MapView からの通知)を待ち、少し間を置いて次へ
  // - 月の区切り・路線の動きがないイベント: 短い時間で次へ(動きのない1年が yearDurationMs になる速さ)
  useEffect(() => {
    if (!isPlaying || stepIdx < 0) return
    if (stepIdx >= playSteps.length - 1) {
      setIsPlaying(false)
      return
    }

    const step = playSteps[stepIdx]
    if (step.hasLineAnim && animDoneStep !== stepIdx) return   // 描画完了待ち
    if (legendBusy) return                                     // 凡例のアニメーション待ち
    const delay = step.movesOnly ? 0                                 // 移動が終わったら、すぐ本体のアニメーションへ
      : step.hasLineAnim ? params.pauseAfterAnimMs
      : step.orderIndex === undefined ? params.yearDurationMs / 12   // 月の区切り: 1か月ぶん
      : 0                                                            // 動きのないイベント: すぐ次へ

    const timer = setTimeout(() => setStepIdx(i => i + 1), delay)
    return () => clearTimeout(timer)
  }, [isPlaying, stepIdx, playSteps, animDoneStep, legendBusy, params.pauseAfterAnimMs, params.yearDurationMs])

  const handleAnimationsDone = useCallback(() => setAnimDoneStep(stepIdx), [stepIdx])

  // ── Derived state ─────────────────────────────────────────────────────────

  // 再生中、アニメーションが終わるまでは、このイベントでつながった同じ路線の線をまだ1本にまとめない
  // (つながる前の線の形のままアニメーションし、終わったら、動きなしで1本にまとめた状態へ切り替える)
  const settled = animDoneStep === stepIdx
  const noMerge = isPlaying && !settled && !!currentStep && currentStep.orderIndex !== undefined && !currentStep.movesOnly
  const mapState = currentStep
    ? computeMapState(data.stations, data.lines, data.events, currentStep.date, currentStep.orderIndex, currentStep.movesOnly, noMerge)
    : { activeLines: [], activeStationIds: new Set<string>() }

  const handleMonthChange = useCallback((idx: number) => {
    // その月の終わりの状態へ移動する(アニメーションなし)
    const i = playSteps.findIndex(st => st.monthIdx === idx && st.orderIndex === undefined && !st.date.endsWith('-00'))
    if (i >= 0) { setIsPlaying(false); setStepIdx(i) }
  }, [playSteps])

  // 一覧でイベントを選んだ: そのイベントから再生する。
  // 先に(アニメーションなしで)イベントの直前の状態を描画させ、その後に再生を始める
  const handleEventSelect = useCallback((e: RailwayEvent) => {
    const i = playSteps.findIndex(st => st.date === e.date && st.orderIndex === e.orderIndex)
    if (i < 1) return
    setIsPlaying(false)
    setStepIdx(i - 1)
    setAnimDoneStep(-1)   // 同じイベントをもう一度再生する場合も、描画の完了を待つ
    setTimeout(() => { setStepIdx(i); setIsPlaying(true) }, 0)
  }, [playSteps])

  const handlePlayPause = useCallback(() => {
    if (!isPlaying && stepIdx >= playSteps.length - 1) {
      // 右端で再生 → 最初に戻してから再生する。
      // 先に（アニメーションなしで）最初の状態を描画させ、その後に再生を始める
      // （同時に切り替えると全路線の廃止アニメーションが走ってしまうため）
      setStepIdx(0)
      setTimeout(() => setIsPlaying(true), 0)
      return
    }
    setIsPlaying(prev => !prev)
  }, [isPlaying, stepIdx, playSteps])

  // ── 画面に重ねる表示の内容 ─────────────────────────────────────────────────

  // タイトルバー: 現在のステップまでで最後に起きたイベント
  const titleEvents = (() => {
    for (let i = stepIdx; i >= 0; i--) {
      const s = playSteps[i]
      if (!s || s.orderIndex === undefined) continue
      return data.events.filter(e => e.date === s.date && e.orderIndex === s.orderIndex)
    }
    return []
  })()

  // 今のステップのイベント(月の区切りでは無し)
  const groupEvents = currentStep && currentStep.orderIndex !== undefined
    ? data.events.filter(e => e.date === currentStep.date && e.orderIndex === currentStep.orderIndex)
    : []
  // 今のステップで本体のアニメーションをするイベント(移動だけのステップでは無し)
  const stepEvents = currentStep?.movesOnly ? [] : groupEvents

  // イベントが指す線が、同じ路線の別の線とつながって1本にまとめられ、もう無い場合は、まとめた先の線に読み替える
  // (エンジンと同じ読み替え。これをしないと、地図がその線を見つけられず、アニメーションなしで切り替わる)
  const liveLine = (id: string) =>
    mapState.activeLines.some(al => al.line.id === id) ? id : mapState.lineAlias?.[id] ?? id

  // 今のステップで起きる「一部区間の廃止」(消去アニメーションの向きを地図に伝える)
  const sectionCloses: SectionCloseHint[] = stepEvents.flatMap(e =>
    e.type === 'section_close' ? [{ lineId: liveLine(e.lineId), tailLineId: e.tailLineId, eraseFrom: e.eraseFrom ?? 'end' }] : [])

  // 今のステップで起きる「路線タイプの変更」(塗り替えアニメーションの区間を地図に伝える)
  const styleChanges: StyleChangeHint[] = stepEvents.flatMap(e => {
    if (e.type !== 'line_style_change') return []
    const lineId = liveLine(e.lineId)
    const ids = mapState.activeLines.find(al => al.line.id === lineId)?.stationIds ?? []
    const sectionStationIds = sectionOf(ids, e)?.stations
    // 終点側から始める場合は、区間の端を入れ替えて伝える(線は from から to へ塗り替わる)
    return e.animFrom === 'end'
      ? [{ lineId, fromStationId: e.toStationId, toStationId: e.fromStationId, fromPoint: e.toPoint, toPoint: e.fromPoint, wrap: e.wrap, sectionStationIds }]
      : [{ lineId, fromStationId: e.fromStationId, toStationId: e.toStationId, fromPoint: e.fromPoint, toPoint: e.toPoint, wrap: e.wrap, sectionStationIds }]
  })

  // 今のステップで起きる「区間の置き換え(塗り替え)」
  const sectionSwaps: SectionSwapHint[] = stepEvents.flatMap(e =>
    e.type === 'line_open' || e.type === 'line_extend' || e.type === 'line_repaint'
      ? (e.takeovers ?? []).map(t => ({ lineId: liveLine(t.lineId), tailLineId: t.tailLineId, byLineId: liveLine(e.lineId), instant: e.type === 'line_repaint' }))
      : [])

  // 今のステップで起きる「路線名の変更」の対象(その時点にある、その路線の区間すべて)
  const renamedLineIds = stepEvents.flatMap(e => (e.type !== 'line_rename' ? []
    : mapState.activeLines.filter(al => (al.line.parentLineId ?? al.line.id) === (data.lines.find(l => l.id === e.lineId)?.parentLineId ?? e.lineId))
      .map(al => al.line.id)))
  // その時点の路線名・路線記号・路線色と、路線記号の位置
  const linesNow = currentStep ? linesAt(data.lines, data.events, currentStep.date, currentStep.orderIndex, currentStep.movesOnly) : data.lines
  const { shown: badgeShown, offsets: badgeOffsets } = currentStep
    ? badgesAt(data, currentStep.date, currentStep.orderIndex, currentStep.movesOnly, noMerge) : { shown: {}, offsets: {} }

  // カメラ: 全体表示のイベントが1つでもあれば全体表示
  const cameraMode = groupEvents.some(e => cameraOf(e) === 'overview') ? 'overview' : 'follow'

  // その時点の路線の形・路線タイプ(イベントから求める)
  const geometries = currentStep ? geometriesAt(data, currentStep.date, currentStep.orderIndex, currentStep.movesOnly, noMerge) : data.geometries

  // 凡例: 現在ある路線を、最初に登場した順に並べる
  const legendEntries: LegendEntry[] = (() => {
    const firstSeen = new Map<string, number>()
    const sorted = [...data.events].sort((a, b) => a.date.localeCompare(b.date) || a.orderIndex - b.orderIndex)
    sorted.forEach((e, i) => {
      const ids = e.type === 'section_replace' ? e.newLines.map(n => n.lineId)
        : e.type === 'section_close' ? [e.lineId, e.tailLineId]
        : e.type === 'line_open' || e.type === 'line_extend' || e.type === 'line_repaint'
          ? [e.lineId, ...(e.takeovers ?? []).map(t => t.tailLineId)]
        : [eventLineId(e)]
      for (const id of ids) if (id && !firstSeen.has(id)) firstSeen.set(id, i)
    })
    // 一部廃止で2つに分かれた路線は同じ名前・色・記号なので、凡例では1つにまとめる
    const out = new Map<string, LegendEntry>()
    for (const l of mapState.activeLines.map(al => al.line).sort((a, b) => (firstSeen.get(a.id) ?? 0) - (firstSeen.get(b.id) ?? 0))) {
      const sig = `${l.name}|${l.color}|${l.badge ?? ''}`
      const e = out.get(sig) ?? { sig, line: l, lineIds: [], rootIds: [] }
      e.lineIds.push(l.id)
      const root = l.parentLineId ?? l.id
      if (!e.rootIds.includes(root)) e.rootIds.push(root)
      out.set(sig, e)
    }
    return [...out.values()]
  })()
  // 一括の塗り替えで、どの路線の区間がどの路線になるか(凡例で、名前の変更として見せる)
  const rootOfLine = (id: string) => data.lines.find(l => l.id === id)?.parentLineId ?? id
  const legendSwaps = stepEvents.flatMap(e => (e.type === 'line_repaint'
    ? e.takeovers.map(t => ({ from: rootOfLine(t.lineId), to: rootOfLine(e.lineId) })) : []))
  // 同じイベントの「線や駅の移動」に続く、本体のステップか
  const prevStep = stepIdx > 0 ? playSteps[stepIdx - 1] : null
  const continued = isPlaying && !!currentStep && !currentStep.movesOnly && !!prevStep?.movesOnly
    && prevStep.date === currentStep.date && prevStep.orderIndex === currentStep.orderIndex

  if (!currentStep) return null

  // 一覧でハイライトするイベント: 今のステップがイベントならそれ(再生中・再生直後のイベント)
  const currentEvent = currentStep.orderIndex !== undefined
    ? { date: currentStep.date, orderIndex: currentStep.orderIndex }
    : undefined

  return (
    <div className="flex flex-col h-dvh bg-slate-950">
      <header className="flex items-center justify-between gap-2 px-6 portrait:px-3 py-3 portrait:py-2 bg-slate-900 border-b border-slate-700 shrink-0">
        <h1 className="text-slate-100 font-bold text-lg portrait:text-sm tracking-wide truncate">路線歴史アニメーション</h1>
        <div className="flex items-center gap-4 portrait:gap-2 shrink-0">
          <span className="text-blue-400 font-mono text-2xl portrait:text-lg font-bold tabular-nums">{curYear}年{curMonth}月</span>
          <button
            onClick={() => setShowParams(true)}
            className="text-xs text-slate-400 hover:text-white border border-slate-600 hover:border-slate-400 px-3 py-1 rounded transition-colors"
          >
            設定
          </button>
          <Link href="/admin" className="text-xs text-slate-400 hover:text-white border border-slate-600 hover:border-slate-400 px-3 py-1 rounded transition-colors">
            管理画面
          </Link>
        </div>
      </header>

      {/* 縦画面では、地図の下にイベントの一覧を置く */}
      <div className="flex portrait:flex-col flex-1 overflow-hidden">
        <main className="flex-1 min-h-0 overflow-hidden relative" style={{ fontFamily: MAP_FONT }}>
          <MapView
            stations={currentStep ? stationsAt(data.stations, data.events, currentStep.date, currentStep.orderIndex, currentStep.movesOnly) : data.stations}
            mapState={mapState}
            geometries={geometries}
            backgrounds={data.backgrounds}
            canvas={data.canvas}
            styleScale={data.styleScale}
            animated={isPlaying}
            settle={isPlaying && settled}
            onAnimationsDone={handleAnimationsDone}
            showMinimap
            sectionCloses={sectionCloses}
            styleChanges={styleChanges}
            sectionSwaps={sectionSwaps}
            lineRenames={renamedLineIds}
            badgeOffsets={badgeOffsets}
            badgeShown={badgeShown}
            cameraMode={cameraMode}
            animParams={params}
            continued={continued}
            onLineCue={handleLineCue}
          />

          {/* タイトルバー(左上): 直近のイベント */}
          {titleEvents.length > 0 && (
            <div className="absolute top-3 left-3 max-w-[60%] bg-white/85 backdrop-blur-sm rounded-xl shadow-md px-3 py-2 pointer-events-none">
              {titleEvents.map(e => {
                const line = linesNow.find(l => l.id === eventLineId(e))
                return (
                  <div key={e.id} className="flex items-center gap-2 py-0.5">
                    {line && <LineBadge line={line} size={30} />}
                    <div className="min-w-0">
                      <p className="text-slate-900 font-bold text-lg portrait:text-sm leading-tight truncate">{e.label}</p>
                      <p className="text-xs font-medium leading-tight" style={{ color: line?.color ?? '#475569' }}>
                        {formatDate(e.date)}
                      </p>
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {/* 凡例(左下): 路線記号と路線名。再生中は、地図の動きに合わせて項目ごとにアニメーションする */}
          <Legend ref={legendRef} entries={legendEntries} animated={isPlaying} flush={isPlaying && settled}
            swaps={legendSwaps} onBusyChange={setLegendBusy} />
        </main>
        <EventLog events={data.events} current={currentEvent} onSelect={handleEventSelect} />
      </div>

      <Timeline
        months={months}
        monthIdx={monthIdx}
        isPlaying={isPlaying}
        onMonthChange={handleMonthChange}
        onPlayPause={handlePlayPause}
      />

      {showParams && <ParamsDialog params={params} onChange={setParams} onClose={() => setShowParams(false)} />}
    </div>
  )
}
