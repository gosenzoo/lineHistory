'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import Link from 'next/link'
import type { RailwayData, RailwayEvent, BackgroundImage } from '@/lib/types'
import { loadData, saveData, resetData } from '@/lib/store'
import { deleteEvent, eventsRemovedWith, setLatestLabelOffset } from '@/lib/cleanup'
import { computeFullMapState, computeMapState, stationsAt, geometriesAt } from '@/lib/engine'
import { downloadExport, parseExportFile } from '@/lib/exportData'
import { cameraOf, canFollow } from '@/lib/camera'
import { moveEventInDay, eventProblems, newProblems } from '@/lib/eventOrder'
import { stations as defaultStations, lines as defaultLines, events as defaultEvents } from '@/lib/data'
import EventWizard from './EventWizard'
import EventEditor from './EventEditor'
import CanvasEditor from './CanvasEditor'
import MapEditor from './MapEditor'
import StationLabelEditor from './StationLabelEditor'
import ParamsDialog, { useAnimParams } from '@/components/ParamsDialog'

const TYPE_BADGE: Record<string, { label: string; cls: string }> = {
  line_open:       { label: '路線開業',  cls: 'bg-green-800 text-green-200' },
  station_open:    { label: '駅開業',    cls: 'bg-teal-800 text-teal-200' },
  line_extend:     { label: '路線延伸',  cls: 'bg-blue-800 text-blue-200' },
  line_close:      { label: '廃線',      cls: 'bg-red-900 text-red-200' },
  station_close:   { label: '廃駅',      cls: 'bg-orange-900 text-orange-200' },
  section_close:   { label: '区間廃止',  cls: 'bg-red-900 text-red-200' },
  station_change:  { label: '駅の変更',  cls: 'bg-sky-900 text-sky-200' },
  line_style_change: { label: 'タイプ変更', cls: 'bg-amber-900 text-amber-200' },
  section_replace: { label: '区間改編',  cls: 'bg-purple-800 text-purple-200' },
  line_repaint:    { label: '塗り替え',  cls: 'bg-fuchsia-900 text-fuchsia-200' },
  line_rename:     { label: '路線名変更', cls: 'bg-indigo-900 text-indigo-200' },
}

type LeftTab    = 'events' | 'lines' | 'stations' | 'canvas'
type EventsMode = 'list' | 'wizard' | 'edit'   // イベントタブの左側: 一覧 / 追加フォーム / 編集フォーム

const HISTORY_LIMIT    = 100
const HISTORY_MERGE_MS = 500   // この間隔以内に続いた変更(ドラッグ・スライダー)は undo 1回分にまとめる

export default function AdminApp() {
  const [data, setData] = useState<RailwayData>({
    stations: defaultStations,
    lines: defaultLines,
    events: defaultEvents,
    geometries: [],
  })
  const [leftTab,       setLeftTab]       = useState<LeftTab>('events')
  const [eventsMode,    setEventsMode]    = useState<EventsMode>('list')
  // イベントの追加・編集フォームが地図を描く先(右側のキャンバス領域)
  const [mapHost,       setMapHost]       = useState<HTMLElement | null>(null)
  const [editingLineId, setEditingLineId] = useState('')
  const [editingEvent,  setEditingEvent]  = useState<RailwayEvent | null>(null)
  const [selectedBgId,  setSelectedBgId]  = useState<string | null>(null)
  const [selectedStationId, setSelectedStationId] = useState<string | null>(null)   // 駅タブで選択中の駅(駅名の移動)
  const [saveFailed,    setSaveFailed]    = useState(false)
  // イベント一覧で選択中のイベント(地図に、そのイベントが起こった直後の状態を表示する)
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null)
  // イベントを選択していないときの地図: latest = 最後のイベントが終わった時点の路線図 / all = 廃止済みも含め、存在したものすべて
  const [idleView, setIdleView] = useState<'latest' | 'all'>('latest')
  // 同じ日のイベントの並べ替え(ドラッグ中のイベントと、差し込む位置)
  const [dragEventId, setDragEventId] = useState<string | null>(null)
  const [dropAt, setDropAt] = useState<{ id: string; after: boolean } | null>(null)
  const [orderError, setOrderError] = useState<string | null>(null)
  // アニメーションの調整値(ヘッダーの「設定」で編集。再生画面と共通)
  const [animParams, setAnimParams] = useAnimParams()
  const [showParams, setShowParams] = useState(false)
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // ── undo / redo ───────────────────────────────────────────────────────────
  const dataRef         = useRef(data)            // 最新のデータ(描画を待たずに参照する用)
  const pastRef         = useRef<RailwayData[]>([])
  const futureRef       = useRef<RailwayData[]>([])
  const lastChangeAtRef = useRef(0)
  const [historySize, setHistorySize] = useState({ past: 0, future: 0 })   // ボタンの有効/無効用
  const syncHistorySize = useCallback(() => {
    setHistorySize({ past: pastRef.current.length, future: futureRef.current.length })
  }, [])

  useEffect(() => {
    const loaded = loadData()
    dataRef.current = loaded
    setData(loaded)
  }, [])

  const persist = useCallback((d: RailwayData, immediate: boolean) => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    if (immediate) { saveTimerRef.current = null; setSaveFailed(!saveData(d)) }
    else saveTimerRef.current = setTimeout(() => setSaveFailed(!saveData(d)), 400)
  }, [])

  // データの変更はすべてここを通し、変更前の状態を履歴に積む
  const commit = useCallback((newData: RailwayData, immediateSave = false) => {
    const now = Date.now()
    if (now - lastChangeAtRef.current >= HISTORY_MERGE_MS) {
      pastRef.current = [...pastRef.current, dataRef.current].slice(-HISTORY_LIMIT)
    }
    lastChangeAtRef.current = now
    futureRef.current = []
    dataRef.current = newData
    setData(newData)
    persist(newData, immediateSave)
    syncHistorySize()
  }, [persist, syncHistorySize])

  const stepHistory = useCallback((dir: 'undo' | 'redo') => {
    const from = dir === 'undo' ? pastRef : futureRef
    const to   = dir === 'undo' ? futureRef : pastRef
    const target = from.current[from.current.length - 1]
    if (!target) return
    from.current = from.current.slice(0, -1)
    to.current   = [...to.current, dataRef.current]
    lastChangeAtRef.current = 0
    dataRef.current = target
    setData(target)
    persist(target, true)
    // 編集中のイベントは内容が古くなりうるので閉じる
    setEventsMode(m => (m === 'edit' ? 'list' : m))
    setEditingEvent(null)
    syncHistorySize()
  }, [persist, syncHistorySize])

  const undo = useCallback(() => stepHistory('undo'), [stepHistory])
  const redo = useCallback(() => stepHistory('redo'), [stepHistory])

  // Ctrl+Z: 元に戻す / Ctrl+Y・Ctrl+Shift+Z: やり直す
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return
      const key = e.key.toLowerCase()
      if (key !== 'z' && key !== 'y') return
      // 文字入力欄ではブラウザ標準の undo に任せる
      const t = e.target as HTMLElement | null
      const isTextField = !!t && (t.tagName === 'TEXTAREA' || t.isContentEditable
        || (t.tagName === 'INPUT' && (t as HTMLInputElement).type !== 'range'))
      if (isTextField) return
      e.preventDefault()
      if (key === 'y' || e.shiftKey) redo()
      else undo()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [undo, redo])

  const handleDataUpdate = useCallback((newData: RailwayData) => {
    commit(newData)
  }, [commit])

  const handleWizardSave = useCallback((newData: RailwayData) => {
    commit(newData, true)
    setEventsMode('list')
  }, [commit])

  const handleEditorSave = useCallback((newData: RailwayData) => {
    commit(newData, true)
    setEventsMode('list')
    setEditingEvent(null)
  }, [commit])

  // 同じ日のイベントを並べ替える。並べ替えたあとの順番で成り立たないイベントがあれば、元に戻してエラーを出す
  function moveEvent(movedId: string, beforeId: string | null) {
    const events = moveEventInDay(data.events, movedId, beforeId)
    if (!events) return
    const problems = newProblems(eventProblems(data), eventProblems({ ...data, events }))
    if (problems.length > 0) {
      const p = problems[0]
      const label = data.events.find(e => e.id === p.eventId)?.label ?? ''
      setOrderError(`この順番にはできないため、元に戻しました。「${label}」: ${p.message}`)
      return
    }
    setOrderError(null)
    commit({ ...data, events }, true)
  }

  // イベント一覧のスクロール位置。追加・編集を開いているあいだ一覧は消えるので、閉じたときに元の位置へ戻す
  const eventListScroll = useRef(0)
  const eventListRef = useCallback((el: HTMLDivElement | null) => { if (el) el.scrollTop = eventListScroll.current }, [])

  function openEventEditor(ev: RailwayEvent) {
    setEditingEvent(ev)
    setEventsMode('edit')
  }

  // ダウンロードしたファイルを読み込み、データと設定を入れ替える(「元に戻す」で読み込む前のデータに戻せる)
  async function handleImportFile(file: File) {
    let text: string
    try { text = await file.text() } catch { alert('ファイルを読めませんでした'); return }
    const result = parseExportFile(text)
    if ('error' in result) { alert(`読み込めませんでした: ${result.error}`); return }
    const { data: d, params } = result
    const summary = `駅 ${d.stations.length}件 ／ 路線 ${d.lines.filter(l => !l.parentLineId).length}件 ／ イベント ${d.events.length}件`
    if (!confirm(`「${file.name}」を読み込みます(${summary})。\n今のデータ${params ? 'と設定' : ''}は、読み込んだ内容に置き換わります。よろしいですか？`)) return
    commit(d, true)
    if (params) setAnimParams(params)
    setEventsMode('list')
    setEditingEvent(null)
    setSelectedEventId(null)
    setOrderError(null)
  }

  function handleReset() {
    if (!confirm('サンプルデータにリセットしますか？')) return
    resetData()
    const d = { stations: defaultStations, lines: defaultLines, events: defaultEvents, geometries: [] }
    commit(d, true)
    setEventsMode('list')
    setEditingEvent(null)
  }

  // タブ切り替え(入力途中のイベント追加・編集は閉じる)
  function selectTab(tab: LeftTab) {
    setLeftTab(tab)
    setEventsMode('list')
    setEditingEvent(null)
  }

  function closeEventForm() {
    setEventsMode('list')
    setEditingEvent(null)
  }

  // 背景画像を追加(複数ファイル可)。読み込みは非同期なので、追加時点の最新データに足す
  function addBackgroundFiles(files: File[]) {
    for (const file of files) {
      const reader = new FileReader()
      reader.onload = ev => {
        const dataUrl = ev.target?.result as string
        const img = new window.Image()
        img.onload = () => {
          const scale = Math.min(800 / img.naturalWidth, 550 / img.naturalHeight)
          const bg: BackgroundImage = {
            id: `bg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            dataUrl,
            naturalWidth: img.naturalWidth,
            naturalHeight: img.naturalHeight,
            scale,
            offsetX: Math.round((800 - img.naturalWidth * scale) / 2),
            offsetY: Math.round((550 - img.naturalHeight * scale) / 2),
            opacity: 0.5,
          }
          const cur = dataRef.current
          commit({ ...cur, backgrounds: [...(cur.backgrounds ?? []), bg] })
          setSelectedBgId(bg.id)
        }
        img.src = dataUrl
      }
      reader.readAsDataURL(file)
    }
  }

  const selectedEvent = data.events.find(e => e.id === selectedEventId)
  // すべてのイベントを反映した、今の駅名
  const latestStations = stationsAt(data.stations, data.events)
  const sortedEvents = [...data.events].sort((a, b) => {
    const d = a.date.localeCompare(b.date)
    return d !== 0 ? d : a.orderIndex - b.orderIndex
  })

  return (
    <div className="flex flex-col h-dvh bg-slate-950 text-slate-200">
      <header className="flex flex-wrap items-center gap-x-4 gap-y-1 px-6 portrait:px-3 py-3 portrait:py-2 bg-slate-900 border-b border-slate-700 shrink-0">
        <Link href="/" className="text-slate-400 hover:text-white text-sm transition-colors">← 路線図</Link>
        <h1 className="font-bold text-lg flex-1">管理画面</h1>
        <div className="flex gap-1">
          <button
            onClick={undo}
            disabled={historySize.past === 0}
            title="元に戻す (Ctrl+Z)"
            className="text-xs px-2.5 py-1 rounded bg-slate-700 hover:bg-slate-600 text-slate-200 disabled:opacity-40 disabled:hover:bg-slate-700"
          >
            ↶ 元に戻す
          </button>
          <button
            onClick={redo}
            disabled={historySize.future === 0}
            title="やり直す (Ctrl+Y)"
            className="text-xs px-2.5 py-1 rounded bg-slate-700 hover:bg-slate-600 text-slate-200 disabled:opacity-40 disabled:hover:bg-slate-700"
          >
            ↷ やり直す
          </button>
        </div>
        {saveFailed && (
          <span className="text-xs text-red-300 bg-red-900/60 px-2 py-1 rounded" title="ブラウザの保存容量を超えています。画像を減らすか、小さい画像にしてください">
            ⚠ 保存できませんでした(容量超過)
          </span>
        )}
        <button
          onClick={() => setShowParams(true)}
          className="text-xs px-2.5 py-1 rounded bg-slate-700 hover:bg-slate-600 text-slate-200"
        >
          設定
        </button>
        <button
          onClick={() => downloadExport(dataRef.current, animParams)}
          title="駅・路線・イベントなどのデータと、設定(再生の調整値)を、1つの JSON ファイルとして保存します"
          className="text-xs px-2.5 py-1 rounded bg-slate-700 hover:bg-slate-600 text-slate-200"
        >
          ダウンロード
        </button>
        <label
          title="ダウンロードしたファイルを読み込んで、データと設定を復元します(今の内容は置き換わります)"
          className="text-xs px-2.5 py-1 rounded bg-slate-700 hover:bg-slate-600 text-slate-200 cursor-pointer"
        >
          読み込み
          <input
            type="file" accept=".json,application/json" className="hidden"
            onChange={e => {
              const file = e.target.files?.[0]
              e.target.value = ''   // 同じファイルをもう一度選べるようにする
              if (file) void handleImportFile(file)
            }}
          />
        </label>
        <button onClick={handleReset} className="text-xs text-slate-500 hover:text-slate-300">リセット</button>
      </header>
      {showParams && <ParamsDialog params={animParams} onChange={setAnimParams} onClose={() => setShowParams(false)} />}

      {/* 縦画面では、地図を上、操作パネルを下に置く */}
      <div className="flex portrait:flex-col-reverse flex-1 overflow-hidden">
        {/* Left panel */}
        <aside className="w-80 portrait:w-full portrait:h-[48%] bg-slate-900 border-r portrait:border-r-0 portrait:border-t border-slate-700 flex flex-col shrink-0">
          {/* Tabs */}
          <div className="flex border-b border-slate-700 shrink-0">
            {(['events', 'lines', 'stations', 'canvas'] as LeftTab[]).map(tab => (
              <button
                key={tab}
                onClick={() => selectTab(tab)}
                className={`flex-1 py-2.5 text-xs font-medium transition-colors
                  ${leftTab === tab ? 'text-white border-b-2 border-blue-500' : 'text-slate-400 hover:text-slate-200'}`}
              >
                {tab === 'events' ? `イベント` : tab === 'lines' ? `路線` : tab === 'stations' ? '駅' : 'キャンバス'}
              </button>
            ))}
          </div>

          {/* Canvas tab */}
          {leftTab === 'canvas' && (() => {
            const exp = data.canvas
            const effW = 800 + (exp?.left ?? 0) + (exp?.right ?? 0)
            const effH = 550 + (exp?.top ?? 0) + (exp?.bottom ?? 0)
            const setExp = (dir: keyof NonNullable<typeof exp>, val: number) =>
              handleDataUpdate({ ...data, canvas: { top: 0, bottom: 0, left: 0, right: 0, ...exp, [dir]: Math.max(0, val) } })
            const styleScale = data.styleScale ?? 1
            const setStyleScale = (v: number) => {
              if (!Number.isFinite(v) || v <= 0) return
              handleDataUpdate({ ...data, styleScale: Math.min(10, Math.max(0.05, v)) })
            }
            const backgrounds = data.backgrounds ?? []
            const updateBg = (id: string, patch: Partial<BackgroundImage>) =>
              handleDataUpdate({ ...data, backgrounds: backgrounds.map(b => (b.id === id ? { ...b, ...patch } : b)) })
            const dirs = [
              { key: 'top',    label: '上方向' },
              { key: 'bottom', label: '下方向' },
              { key: 'left',   label: '左方向' },
              { key: 'right',  label: '右方向' },
            ] as const
            return (
              <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-5">
                {/* 背景画像 */}
                <div>
                  <div className="flex items-center justify-between mb-3">
                    <p className="text-xs font-medium text-slate-400 uppercase tracking-wider">背景画像</p>
                    <label className="text-xs bg-blue-600 hover:bg-blue-500 text-white px-3 py-1 rounded-lg cursor-pointer">
                      + 画像を追加
                      <input
                        type="file" accept="image/*" multiple className="hidden"
                        onChange={e => {
                          const files = Array.from(e.target.files ?? [])
                          e.target.value = ''
                          addBackgroundFiles(files)
                        }}
                      />
                    </label>
                  </div>
                  {backgrounds.length === 0 ? (
                    <p className="text-xs text-slate-500">画像がありません</p>
                  ) : (
                    <div className="space-y-2">
                      {backgrounds.map((bg, i) => {
                        const isSel = bg.id === selectedBgId
                        return (
                          <div
                            key={bg.id}
                            onClick={() => setSelectedBgId(bg.id)}
                            className={`rounded-lg border p-2 cursor-pointer transition-colors
                              ${isSel ? 'border-blue-500 bg-slate-800' : 'border-slate-700 hover:border-slate-500'}`}
                          >
                            <div className="flex items-center gap-2">
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img src={bg.dataUrl} alt={`背景画像 ${i + 1}`} className="w-14 h-10 object-cover rounded border border-slate-600 shrink-0" />
                              <div className="flex-1 min-w-0">
                                <p className="text-xs text-slate-300">画像 {i + 1}</p>
                                <p className="text-xs text-slate-500 font-mono">{bg.scale.toFixed(2)}x</p>
                              </div>
                              <button
                                onClick={e => {
                                  e.stopPropagation()
                                  if (isSel) setSelectedBgId(null)
                                  handleDataUpdate({ ...data, backgrounds: backgrounds.filter(b => b.id !== bg.id) })
                                }}
                                className="text-xs px-2 py-0.5 rounded bg-red-900/60 hover:bg-red-800 text-red-300 shrink-0"
                              >
                                削除
                              </button>
                            </div>
                            <div className="flex items-center gap-2 mt-2" onClick={e => e.stopPropagation()}>
                              <span className="text-xs text-slate-500 shrink-0">不透明度</span>
                              <input
                                type="range" min="0" max="1" step="0.01"
                                value={bg.opacity}
                                onChange={e => updateBg(bg.id, { opacity: parseFloat(e.target.value) })}
                                className="flex-1 min-w-0 accent-blue-400"
                              />
                              <span className="text-xs font-mono text-slate-300 w-9 text-right">{Math.round(bg.opacity * 100)}%</span>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                  <p className="text-xs text-slate-600 leading-relaxed mt-2">
                    右の地図で画像をクリック・タップして選択すると、四隅で拡大縮小、ふちで移動できます
                  </p>
                </div>
                <div>
                  <p className="text-xs font-medium text-slate-400 uppercase tracking-wider mb-3">路線スケール</p>
                  <div className="flex justify-between text-xs text-slate-400 mb-1">
                    <span>線の太さ・駅・文字の大きさ</span>
                    <span className="font-mono text-slate-300">{styleScale.toFixed(2)}x</span>
                  </div>
                  <div className="flex gap-2">
                    <input
                      type="range" min={0.1} max={3} step={0.05}
                      value={styleScale}
                      onChange={e => setStyleScale(parseFloat(e.target.value))}
                      className="flex-1 accent-blue-400"
                    />
                    <input
                      type="number" min={0.05} max={10} step={0.05}
                      value={styleScale}
                      onChange={e => setStyleScale(parseFloat(e.target.value))}
                      className="w-20 bg-slate-700 text-white text-sm rounded px-2 py-1 border border-slate-600 focus:border-blue-400 outline-none"
                    />
                  </div>
                  <div className="flex items-center justify-between mt-2">
                    <p className="text-xs text-slate-600 leading-relaxed">背景の地図の縮尺に合わせて調整します</p>
                    {styleScale !== 1 && (
                      <button onClick={() => setStyleScale(1)} className="text-xs text-slate-400 hover:text-white shrink-0">リセット</button>
                    )}
                  </div>
                </div>
                <div>
                  <p className="text-xs font-medium text-slate-400 uppercase tracking-wider mb-3">拡張量（SVG座標単位）</p>
                  <div className="space-y-3">
                    {dirs.map(({ key, label }) => (
                      <div key={key}>
                        <div className="flex justify-between text-xs text-slate-400 mb-1">
                          <span>{label}</span>
                          <span className="font-mono text-slate-300">{exp?.[key] ?? 0} px</span>
                        </div>
                        <div className="flex gap-2">
                          <input
                            type="range" min={0} max={800} step={50}
                            value={exp?.[key] ?? 0}
                            onChange={e => setExp(key, parseInt(e.target.value))}
                            className="flex-1 accent-blue-400"
                          />
                          <input
                            type="number" min={0} max={2000} step={50}
                            value={exp?.[key] ?? 0}
                            onChange={e => setExp(key, parseInt(e.target.value) || 0)}
                            className="w-20 bg-slate-700 text-white text-sm rounded px-2 py-1 border border-slate-600 focus:border-blue-400 outline-none"
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
                <div className="bg-slate-800 rounded-lg p-3 text-xs text-slate-400 space-y-1">
                  <p>基本サイズ: 800 × 550</p>
                  <p className="text-white font-medium">実効サイズ: {effW} × {effH}</p>
                </div>
                {(exp?.top || exp?.bottom || exp?.left || exp?.right) && (
                  <button
                    onClick={() => handleDataUpdate({ ...data, canvas: { top: 0, bottom: 0, left: 0, right: 0 } })}
                    className="text-xs bg-slate-700 hover:bg-slate-600 rounded py-2 text-slate-300"
                  >
                    リセット（800 × 550）
                  </button>
                )}
              </div>
            )
          })()}

          {/* Events tab */}
          {leftTab === 'events' && eventsMode === 'wizard' && (
            <>
              <div className="flex items-center justify-between px-4 py-2 border-b border-slate-700 shrink-0">
                <span className="text-sm font-bold">イベント追加</span>
                <button onClick={closeEventForm} className="text-slate-400 hover:text-white text-sm">✕</button>
              </div>
              <div className="flex-1 overflow-y-auto p-4">
                <EventWizard data={data} onSave={handleWizardSave} onCancel={closeEventForm} mapHost={mapHost} />
              </div>
            </>
          )}

          {leftTab === 'events' && eventsMode === 'edit' && editingEvent && (
            <>
              <div className="flex items-center justify-between px-4 py-2 border-b border-slate-700 shrink-0">
                <span className="text-sm font-bold">イベント編集</span>
                <button onClick={closeEventForm} className="text-slate-400 hover:text-white text-sm">✕</button>
              </div>
              <div className="flex-1 overflow-y-auto p-4">
                <EventEditor
                  key={editingEvent.id}
                  event={editingEvent}
                  data={data}
                  onSave={handleEditorSave}
                  onCancel={closeEventForm}
                  mapHost={mapHost}
                  defaultTension={animParams.defaultTension}
                />
              </div>
            </>
          )}

          {leftTab === 'events' && eventsMode === 'list' && (
            <>
              <div className="flex items-center justify-between px-4 py-2 border-b border-slate-700 shrink-0">
                <span className="text-xs text-slate-400">時系列順 ／ クリックでその直後の路線図</span>
                <button
                  onClick={() => { setEventsMode('wizard'); setEditingEvent(null) }}
                  className="text-xs bg-blue-600 hover:bg-blue-500 px-3 py-1 rounded-lg"
                >
                  + 追加
                </button>
              </div>
              {orderError && (
                <div role="alert" className="px-4 py-2 bg-red-900/70 text-red-100 text-xs leading-relaxed flex gap-2 shrink-0">
                  <span className="flex-1">{orderError}</span>
                  <button onClick={() => setOrderError(null)} aria-label="エラーを閉じる" className="text-red-200 hover:text-white">✕</button>
                </div>
              )}
              <div ref={eventListRef} onScroll={e => { eventListScroll.current = e.currentTarget.scrollTop }}
                className="flex-1 overflow-y-auto divide-y divide-slate-700/50">
                {sortedEvents.length === 0 ? (
                  <p className="text-slate-500 text-sm p-4">イベントがありません</p>
                ) : (
                  sortedEvents.map((ev, i) => {
                    const badge      = TYPE_BADGE[ev.type]
                    const isSelected = selectedEventId === ev.id
                    // 同じ日にほかのイベントがあれば、つまみをドラッグして順番を変えられる
                    const movable  = sortedEvents[i - 1]?.date === ev.date || sortedEvents[i + 1]?.date === ev.date
                    const mark     = dropAt?.id === ev.id && dragEventId !== ev.id ? (dropAt.after ? 'after' : 'before') : null
                    return (
                      <div
                        key={ev.id}
                        onClick={() => setSelectedEventId(isSelected ? null : ev.id)}
                        data-event-id={ev.id} data-event-date={ev.date}
                        className={`relative px-4 py-3 flex gap-2 transition-colors cursor-pointer
                          ${isSelected ? 'bg-blue-900/40' : 'hover:bg-slate-800/50'}
                          ${dragEventId === ev.id ? 'opacity-40' : ''}`}
                      >
                        {mark && <div className={`absolute left-0 right-0 h-0.5 bg-blue-400 pointer-events-none ${mark === 'before' ? 'top-0' : 'bottom-0'}`} />}
                        {movable && (
                          <span
                            onClick={e => e.stopPropagation()}
                            onPointerDown={e => {
                              e.preventDefault()
                              e.currentTarget.setPointerCapture(e.pointerId)
                              setDragEventId(ev.id); setDropAt(null); setOrderError(null)
                            }}
                            onPointerMove={e => {
                              if (dragEventId !== ev.id) return
                              // ポインタの下にある、同じ日のイベントの行(上半分 = その前、下半分 = その後ろ)
                              const row = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('[data-event-id]')
                              if (!row || row.dataset.eventDate !== ev.date) { if (dropAt) setDropAt(null); return }
                              const r = row.getBoundingClientRect()
                              const after = e.clientY > r.top + r.height / 2
                              const id = row.dataset.eventId!
                              if (dropAt?.id !== id || dropAt.after !== after) setDropAt({ id, after })
                            }}
                            onPointerUp={() => {
                              if (dragEventId !== ev.id) return
                              if (dropAt && dropAt.id !== ev.id) {
                                const k = sortedEvents.findIndex(x => x.id === dropAt.id)
                                const next = sortedEvents[k + 1]
                                moveEvent(ev.id, dropAt.after ? (next?.date === ev.date ? next.id : null) : dropAt.id)
                              }
                              setDragEventId(null); setDropAt(null)
                            }}
                            onPointerCancel={() => { setDragEventId(null); setDropAt(null) }}
                            title="ドラッグして、同じ日のイベントの順番を変える"
                            aria-label="同じ日のイベントの順番を変える"
                            className="shrink-0 self-center -ml-2 px-1 text-slate-500 hover:text-slate-200 cursor-grab active:cursor-grabbing select-none touch-none"
                          >⠿</span>
                        )}
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 mb-1">
                            <span className="text-slate-400 font-mono text-xs">{ev.date}</span>
                            <span className={`text-xs px-1.5 py-0.5 rounded ${badge.cls}`}>{badge.label}</span>
                            {/* 同じ日付・順番のイベントは、再生時に同時に起こる */}
                            {sortedEvents.some(x => x.id !== ev.id && x.date === ev.date && x.orderIndex === ev.orderIndex) && (
                              <span className="text-xs px-1.5 py-0.5 rounded bg-slate-700 text-slate-300" title="同じ印のついた前後のイベントと、同時に起こります">同時</span>
                            )}
                            {/* 再生時のカメラ。追跡できるイベントは、クリックで切り替える */}
                            {canFollow(ev) ? (
                              <button
                                onClick={e => {
                                  e.stopPropagation()
                                  const camera = cameraOf(ev) === 'overview' ? undefined : 'overview' as const
                                  handleDataUpdate({ ...data, events: data.events.map(x => (x.id === ev.id ? { ...x, camera } : x)) })
                                }}
                                title="再生時のカメラ。クリックで「追跡」と「全体表示」を切り替えます"
                                className={`ml-auto text-xs px-1.5 py-0.5 rounded border ${cameraOf(ev) === 'overview'
                                  ? 'border-amber-500/60 text-amber-200 hover:bg-amber-900/40'
                                  : 'border-slate-600 text-slate-300 hover:bg-slate-700'}`}
                              >
                                {cameraOf(ev) === 'overview' ? '全体表示' : '追跡'}
                              </button>
                            ) : (
                              <span className="ml-auto text-xs px-1.5 py-0.5 rounded text-slate-500"
                                title="このイベントは一度に切り替わるため、全体表示で再生します(追跡はできません)">全体表示</span>
                            )}
                          </div>
                          <p className="text-sm text-slate-300 leading-snug">{ev.label}</p>
                        </div>
                        {/* Action buttons */}
                        <div className="flex flex-col gap-1 shrink-0 pt-0.5" onClick={e => e.stopPropagation()}>
                          <button
                            onClick={() => openEventEditor(ev)}
                            className="text-xs px-2 py-0.5 rounded bg-slate-700 hover:bg-slate-600 text-slate-300"
                          >
                            編集
                          </button>
                          <button
                            onClick={() => {
                              // 路線開業を消すと、その路線への延伸・廃止なども一緒に消える
                              const others = eventsRemovedWith(data, ev.id).length - 1
                              const note = others > 0 ? `\nこの路線に対する他のイベント ${others} 件も一緒に削除されます。` : ''
                              if (!confirm(`「${ev.label}」を削除しますか？${note}`)) return
                              // 使われなくなった駅・路線も取り除く
                              const newData = deleteEvent(data, ev.id)
                              if (editingEvent?.id === ev.id) closeEventForm()
                              handleDataUpdate(newData)
                            }}
                            className="text-xs px-2 py-0.5 rounded bg-red-900/60 hover:bg-red-800 text-red-300"
                          >
                            削除
                          </button>
                        </div>
                      </div>
                    )
                  })
                )}
              </div>
            </>
          )}

          {/* 路線タブ: 路線名・色・記号の編集(路線の形と路線タイプは、イベントの編集で決める) */}
          {leftTab === 'lines' && (
            <div className="flex-1 overflow-y-auto divide-y divide-slate-700/50">
              {data.lines.length === 0 ? (
                <p className="text-slate-500 text-sm p-4">路線がありません</p>
              ) : (
                data.lines.filter(l => !l.parentLineId).map(line => {
                  // 一部廃止で分かれた残り側の路線にも、同じ変更を写す
                  const update = (patch: { name?: string; color?: string; badge?: string }) =>
                    handleDataUpdate({
                      ...data,
                      lines: data.lines.map(l => (l.id === line.id || l.parentLineId === line.id ? { ...l, ...patch } : l)),
                    })
                  const inputCls = 'bg-slate-700 text-white text-sm rounded px-2 py-1 border border-slate-600 focus:border-blue-400 outline-none'
                  return (
                    <div
                      key={line.id}
                      onClick={() => setEditingLineId(line.id)}
                      className={`px-4 py-2 flex items-center gap-2 ${editingLineId === line.id ? 'bg-slate-700/60' : ''}`}
                    >
                      <input
                        type="color" value={line.color} aria-label="路線色"
                        onChange={e => update({ color: e.target.value })}
                        className="w-8 h-8 rounded cursor-pointer bg-transparent border border-slate-600 shrink-0"
                      />
                      <input
                        type="text" value={line.name} aria-label="路線名" placeholder="路線名"
                        onChange={e => update({ name: e.target.value })}
                        className={`${inputCls} flex-1 min-w-0`}
                      />
                      <input
                        type="text" maxLength={4} value={line.badge ?? ''} aria-label="路線記号"
                        placeholder={[...line.name][0] ?? '記号'} title="路線記号(凡例・タイトルのバッジに出る)"
                        onChange={e => update({ badge: e.target.value || undefined })}
                        className={`${inputCls} w-14 shrink-0`}
                      />
                    </div>
                  )
                })
              )}
              <p className="text-xs text-slate-500 leading-relaxed p-4">
                路線の形(曲がり点)と路線タイプは、その区間ができるイベント(開業・延伸など)の「編集」で設定します。
              </p>
            </div>
          )}

          {/* 駅タブ: 駅名と読み(駅名の下に小さく出る)の編集。駅名の位置は右の地図でドラッグして動かす */}
          {leftTab === 'stations' && (
            <div className="flex-1 overflow-y-auto divide-y divide-slate-700/50">
              {data.stations.length === 0 ? (
                <p className="text-slate-500 text-sm p-4">駅がありません。駅はイベントの追加時に地図上で配置します。</p>
              ) : (
                data.stations.map(s => {
                  // 「駅の変更」イベントで改称された駅は、今の駅名も出す(入力欄は、開業したときの駅名)
                  const latest = latestStations.find(x => x.id === s.id)
                  const renamed = !!latest && (latest.name !== s.name || (latest.reading ?? '') !== (s.reading ?? ''))
                  const update = (patch: { name?: string; reading?: string }) =>
                    handleDataUpdate({ ...data, stations: data.stations.map(x => (x.id === s.id ? { ...x, ...patch } : x)) })
                  const inputCls = 'flex-1 min-w-0 bg-slate-700 text-white text-sm rounded px-2 py-1 border border-slate-600 focus:border-blue-400 outline-none'
                  return (
                    <div
                      key={s.id}
                      onClick={() => setSelectedStationId(s.id)}
                      className={`px-4 py-2 flex flex-wrap gap-x-2 gap-y-1 ${selectedStationId === s.id ? 'bg-slate-700/60' : ''}`}
                    >
                      {renamed && (
                        <p className="w-full text-xs text-amber-300">
                          今の駅名: {latest!.name}{latest!.reading ? `(${latest!.reading})` : ''}
                          <span className="text-slate-400"> ／ 下は開業時の駅名(改称は「駅の変更」イベント)</span>
                        </p>
                      )}
                      <input
                        type="text" value={s.name} aria-label="駅名" placeholder="駅名"
                        onChange={e => update({ name: e.target.value })}
                        className={inputCls}
                      />
                      <input
                        type="text" value={s.reading ?? ''} aria-label="読み" placeholder="読み(任意)"
                        onChange={e => update({ reading: e.target.value || undefined })}
                        className={inputCls}
                      />
                    </div>
                  )
                })
              )}
            </div>
          )}

          <div className="px-4 py-3 border-t border-slate-700 text-xs text-slate-500 shrink-0">
            <p>駅: {data.stations.length}件 ／ 路線: {data.lines.filter(l => !l.parentLineId).length}件</p>
          </div>
        </aside>

        {/* 右側: 常にキャンバス。各タブの操作はこの中で行う */}
        <main className="flex-1 min-h-0 overflow-hidden relative">
          {/* イベントの追加・編集中は、フォーム側がここに地図(その日付時点の路線)を描く */}
          <div ref={setMapHost} className={leftTab === 'events' && eventsMode !== 'list' ? 'h-full' : 'hidden'} />

          {/* 駅タブ: 駅名をドラッグして位置を動かす */}
          {leftTab === 'stations' && (
            <StationLabelEditor
              // 廃止済みも含む全路線・全駅を、最新の駅名・駅名の位置で描く
              stations={stationsAt(data.stations, data.events)}
              mapState={computeFullMapState(data.lines, data.events, data.stations)}
              geometries={geometriesAt(data)}
              canvas={data.canvas} styleScale={data.styleScale} backgrounds={data.backgrounds}
              selectedId={selectedStationId}
              onSelect={setSelectedStationId}
              onMove={(id, offset) => handleDataUpdate(setLatestLabelOffset(data, id, offset))}
            />
          )}

          {/* イベントタブ(一覧): イベントを選択中は、そのイベントが起こった直後の路線図。
              選択していないときは、最後のイベントが終わった時点の路線図か、廃止済みも含む全路線(駅名は最新のもの)を選べる */}
          {leftTab === 'events' && eventsMode === 'list' && (() => {
            // 路線図を出す時点のイベント(なければ、存在したものすべて)
            const at = selectedEvent ?? (idleView === 'latest' ? sortedEvents[sortedEvents.length - 1] : undefined)
            return (
              <>
                <MapEditor
                  stations={at ? stationsAt(data.stations, data.events, at.date, at.orderIndex) : stationsAt(data.stations, data.events)}
                  pendingStations={[]}
                  mapState={at
                    ? computeMapState(data.stations, data.lines, data.events, at.date, at.orderIndex)
                    : computeFullMapState(data.lines, data.events, data.stations)}
                  geometries={at ? geometriesAt(data, at.date, at.orderIndex) : geometriesAt(data)}
                  mode="readonly" selectedIds={[]}
                  canvas={data.canvas} styleScale={data.styleScale} backgrounds={data.backgrounds}
                />
                {!selectedEvent && (
                  <div role="group" aria-label="イベントを選択していないときの表示"
                    className="absolute top-2 left-2 flex rounded overflow-hidden border border-slate-600 text-xs shadow">
                    {([['latest', '最後のイベント終了時', '最後のイベントが終わった時点の路線図を表示します'],
                       ['all', '存在したものすべて', '廃止された路線・駅も含め、存在したものをすべて表示します']] as const).map(([v, label, title]) => (
                      <button key={v} type="button" title={title} aria-pressed={idleView === v}
                        onClick={() => setIdleView(v)}
                        className={`px-2.5 py-1 ${idleView === v ? 'bg-blue-600 text-white' : 'bg-slate-800/90 text-slate-300 hover:bg-slate-700'}`}>
                        {label}
                      </button>
                    ))}
                  </div>
                )}
              </>
            )
          })()}

          {/* 路線タブ: 全路線を表示し、選択中の路線を強調する */}
          {leftTab === 'lines' && (
            <MapEditor
              stations={stationsAt(data.stations, data.events)} pendingStations={[]}
              mapState={computeFullMapState(data.lines, data.events, data.stations)}
              geometries={geometriesAt(data)}
              mode="readonly" selectedIds={[]}
              highlightLineId={data.lines.some(l => l.id === editingLineId) ? editingLineId : undefined}
              canvas={data.canvas} styleScale={data.styleScale} backgrounds={data.backgrounds}
            />
          )}

          {/* キャンバスタブ: 背景画像の配置 */}
          {leftTab === 'canvas' && (
            <CanvasEditor
              data={data}
              selectedId={selectedBgId}
              onSelect={setSelectedBgId}
              onUpdate={handleDataUpdate}
            />
          )}
        </main>
      </div>
    </div>
  )
}
