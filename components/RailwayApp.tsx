'use client'

import { useState, useCallback, useEffect, useMemo } from 'react'
import Link from 'next/link'
import { stations as defaultStations, lines as defaultLines, events as defaultEvents } from '@/lib/data'
import { loadData } from '@/lib/store'
import { computeMapState, stationsAt, geometriesAt } from '@/lib/engine'
import type { RailwayData, RailwayEvent, Line } from '@/lib/types'
import MapView, { type SectionCloseHint, type StyleChangeHint } from './MapView'
import Timeline from './Timeline'
import EventLog from './EventLog'
import ParamsDialog, { useAnimParams } from './ParamsDialog'
import { lineBadge, MAP_FONT } from '@/lib/mapStyle'

// ── Play steps ────────────────────────────────────────────────────────────────
// A "step" is one event group (same date + orderIndex) or a year-end marker.
// The play loop advances through steps in order.

interface PlayStep {
  date: string
  orderIndex?: number   // undefined = year-end step (no same-date filter)
  hasLineAnim: boolean
}

function buildPlaySteps(events: RailwayEvent[], minYear: number, maxYear: number): PlayStep[] {
  const steps: PlayStep[] = []

  for (let y = minYear; y <= maxYear; y++) {
    const yearStr = String(y)
    const yearEvts = events
      .filter(e => e.date.slice(0, 4) === yearStr)
      .sort((a, b) => {
        const d = a.date.localeCompare(b.date)
        return d !== 0 ? d : a.orderIndex - b.orderIndex
      })

    // Unique (date, orderIndex) groups in sorted order
    const seen = new Set<string>()
    for (const e of yearEvts) {
      const key = `${e.date}\t${e.orderIndex}`
      if (seen.has(key)) continue
      seen.add(key)
      const hasLineAnim = yearEvts.some(
        ev => ev.date === e.date && ev.orderIndex === e.orderIndex
          && (ev.type === 'line_open' || ev.type === 'line_extend' || ev.type === 'line_close' || ev.type === 'section_close'
            || ev.type === 'line_style_change'
            || ev.type === 'station_change')   // 駅の変更も、駅名・状態のアニメーションが終わるまで待つ
      )
      steps.push({ date: e.date, orderIndex: e.orderIndex, hasLineAnim })
    }

    // Year-end step: ensures every year is reachable via the slider
    steps.push({ date: `${y}-12-31`, orderIndex: undefined, hasLineAnim: false })
  }

  return steps
}

// ── 画面に重ねる表示部品 ─────────────────────────────────────────────────────

// 路線記号のバッジ(角丸の四角に路線色)
function LineBadge({ line, size = 28 }: { line: Line; size?: number }) {
  const text = lineBadge(line)
  return (
    <span
      className="inline-flex items-center justify-center rounded-md text-white font-bold leading-none shrink-0 shadow-sm"
      style={{
        background: line.color, minWidth: size, height: size, padding: `0 ${size * 0.18}px`,
        fontSize: size * (text.length >= 3 ? 0.46 : 0.62), fontFamily: MAP_FONT,
      }}
    >
      {text}
    </span>
  )
}

// イベントが対象とする路線
function eventLineId(e: RailwayEvent): string | undefined {
  switch (e.type) {
    case 'line_open': case 'line_extend': case 'line_close': case 'station_open': case 'section_close':
    case 'line_style_change': return e.lineId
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

  useEffect(() => {
    const stored = loadData()
    setData(stored)
  }, [])

  const minYear = data.events.length > 0
    ? Math.min(...data.events.map(e => parseInt(e.date.slice(0, 4)))) - 5
    : 1895
  const maxYear = data.events.length > 0
    ? Math.max(...data.events.map(e => parseInt(e.date.slice(0, 4)))) + 5
    : 1965

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const playSteps = useMemo(
    () => buildPlaySteps(data.events, minYear, maxYear),
    [data.events, minYear, maxYear]
  )

  // Initialize to step 0 (minYear-end) once playSteps is ready
  useEffect(() => {
    if (stepIdx < 0 && playSteps.length > 0) setStepIdx(0)
  }, [playSteps, stepIdx])

  const currentStep = stepIdx >= 0 && stepIdx < playSteps.length ? playSteps[stepIdx] : null
  const year = currentStep ? parseInt(currentStep.date.slice(0, 4)) : 0

  // ── Play loop ─────────────────────────────────────────────────────────────
  // - 路線アニメーションのあるステップ: 描画の完了(MapView からの通知)を待ち、少し間を置いて次へ
  // - 年末ステップ・路線の動きがないイベント: 短い時間で次へ
  useEffect(() => {
    if (!isPlaying || stepIdx < 0) return
    if (stepIdx >= playSteps.length - 1) {
      setIsPlaying(false)
      return
    }

    const step = playSteps[stepIdx]
    if (step.hasLineAnim && animDoneStep !== stepIdx) return   // 描画完了待ち
    const delay = step.hasLineAnim ? params.pauseAfterAnimMs : params.yearDurationMs

    const timer = setTimeout(() => setStepIdx(i => i + 1), delay)
    return () => clearTimeout(timer)
  }, [isPlaying, stepIdx, playSteps, animDoneStep, params.pauseAfterAnimMs, params.yearDurationMs])

  const handleAnimationsDone = useCallback(() => setAnimDoneStep(stepIdx), [stepIdx])

  // ── Derived state ─────────────────────────────────────────────────────────

  const mapState = currentStep
    ? computeMapState(data.stations, data.lines, data.events, currentStep.date, currentStep.orderIndex)
    : { activeLines: [], activeStationIds: new Set<string>() }

  const handleYearChange = useCallback((y: number) => {
    // Jump to the year-end step for year y (full year state, no anim)
    const idx = playSteps.findIndex(
      s => parseInt(s.date.slice(0, 4)) === y && s.orderIndex === undefined
    )
    if (idx >= 0) setStepIdx(idx)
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

  // 今のステップで起きる「一部区間の廃止」(消去アニメーションの向きを地図に伝える)
  const sectionCloses: SectionCloseHint[] = currentStep && currentStep.orderIndex !== undefined
    ? data.events.flatMap(e =>
        e.type === 'section_close' && e.date === currentStep.date && e.orderIndex === currentStep.orderIndex
          ? [{ lineId: e.lineId, tailLineId: e.tailLineId, eraseFrom: e.eraseFrom ?? 'end' }]
          : [])
    : []

  // 今のステップで起きる「路線タイプの変更」(塗り替えアニメーションの区間を地図に伝える)
  const styleChanges: StyleChangeHint[] = currentStep && currentStep.orderIndex !== undefined
    ? data.events.flatMap(e =>
        e.type === 'line_style_change' && e.date === currentStep.date && e.orderIndex === currentStep.orderIndex
          ? [{ lineId: e.lineId, fromStationId: e.fromStationId, toStationId: e.toStationId }]
          : [])
    : []

  // その時点の路線の形・路線タイプ(イベントから求める)
  const geometries = currentStep ? geometriesAt(data, currentStep.date, currentStep.orderIndex) : data.geometries

  // 凡例: 現在ある路線を、最初に登場した順に並べる
  const legendLines = (() => {
    const firstSeen = new Map<string, number>()
    const sorted = [...data.events].sort((a, b) => a.date.localeCompare(b.date) || a.orderIndex - b.orderIndex)
    sorted.forEach((e, i) => {
      const ids = e.type === 'section_replace' ? e.newLines.map(n => n.lineId)
        : e.type === 'section_close' ? [e.lineId, e.tailLineId]
        : [eventLineId(e)]
      for (const id of ids) if (id && !firstSeen.has(id)) firstSeen.set(id, i)
    })
    // 一部廃止で2つに分かれた路線は同じ名前・色・記号なので、凡例では1つにまとめる
    const seen = new Set<string>()
    return mapState.activeLines
      .map(al => al.line)
      .sort((a, b) => (firstSeen.get(a.id) ?? 0) - (firstSeen.get(b.id) ?? 0))
      .filter(l => {
        const key = `${l.name}|${l.color}|${l.badge ?? ''}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
  })()

  if (year === 0) return null

  return (
    <div className="flex flex-col h-screen bg-slate-950">
      <header className="flex items-center justify-between px-6 py-3 bg-slate-900 border-b border-slate-700 shrink-0">
        <h1 className="text-slate-100 font-bold text-lg tracking-wide">路線歴史アニメーション</h1>
        <div className="flex items-center gap-4">
          <span className="text-blue-400 font-mono text-2xl font-bold tabular-nums">{year}年</span>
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

      <div className="flex flex-1 overflow-hidden">
        <main className="flex-1 overflow-hidden relative" style={{ fontFamily: MAP_FONT }}>
          <MapView
            stations={currentStep ? stationsAt(data.stations, data.events, currentStep.date, currentStep.orderIndex) : data.stations}
            mapState={mapState}
            geometries={geometries}
            backgrounds={data.backgrounds}
            canvas={data.canvas}
            styleScale={data.styleScale}
            animated={isPlaying}
            onAnimationsDone={handleAnimationsDone}
            showMinimap
            sectionCloses={sectionCloses}
            styleChanges={styleChanges}
            animParams={params}
          />

          {/* タイトルバー(左上): 直近のイベント */}
          {titleEvents.length > 0 && (
            <div className="absolute top-3 left-3 max-w-[60%] bg-white/85 backdrop-blur-sm rounded-xl shadow-md px-3 py-2 pointer-events-none">
              {titleEvents.map(e => {
                const line = data.lines.find(l => l.id === eventLineId(e))
                return (
                  <div key={e.id} className="flex items-center gap-2 py-0.5">
                    {line && <LineBadge line={line} size={30} />}
                    <div className="min-w-0">
                      <p className="text-slate-900 font-bold text-lg leading-tight truncate">{e.label}</p>
                      <p className="text-xs font-medium leading-tight" style={{ color: line?.color ?? '#475569' }}>
                        {formatDate(e.date)}
                      </p>
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {/* 凡例(左下): 路線記号のバッジ */}
          {legendLines.length > 0 && (
            <div className="absolute bottom-3 left-3 max-w-[80%] flex flex-wrap items-center gap-1.5 bg-white/85 backdrop-blur-sm rounded-xl shadow-md px-2.5 py-2 pointer-events-none">
              {legendLines.map(line => (
                <span key={line.id} className="inline-flex items-center gap-1.5 pr-1.5">
                  <LineBadge line={line} size={28} />
                  <span className="text-slate-800 text-sm font-bold whitespace-nowrap">{line.name}</span>
                </span>
              ))}
            </div>
          )}
        </main>
        <EventLog events={data.events} currentYear={year} />
      </div>

      <Timeline
        year={year}
        minYear={minYear}
        maxYear={maxYear}
        isPlaying={isPlaying}
        onYearChange={handleYearChange}
        onPlayPause={handlePlayPause}
      />

      {showParams && <ParamsDialog params={params} onChange={setParams} onClose={() => setShowParams(false)} />}
    </div>
  )
}
