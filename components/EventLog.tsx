'use client'

import { useEffect, useRef, useState } from 'react'
import type { RailwayEvent } from '@/lib/types'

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

const TYPE_COLORS: Record<RailwayEvent['type'], string> = {
  line_open:       'bg-green-700 text-green-100',
  station_open:    'bg-teal-700 text-teal-100',
  line_extend:     'bg-blue-700 text-blue-100',
  line_close:      'bg-red-800 text-red-100',
  station_close:   'bg-orange-800 text-orange-100',
  section_close:   'bg-red-800 text-red-100',
  station_change:  'bg-sky-800 text-sky-100',
  line_style_change: 'bg-amber-800 text-amber-100',
  section_replace: 'bg-purple-700 text-purple-100',
  line_repaint:    'bg-fuchsia-800 text-fuchsia-100',
  line_rename:     'bg-indigo-700 text-indigo-100',
}

interface Props {
  events: RailwayEvent[]
  // 今再生している(または最後に再生した)イベントのまとまり。ハイライトする
  current?: { date: string; orderIndex: number }
  // イベントを選んだとき(そのイベントから再生する)
  onSelect: (event: RailwayEvent) => void
}

// イベントの一覧(時系列順)。クリックすると、そのイベントから再生する
export default function EventLog({ events, current, onSelect }: Props) {
  const sorted = [...events].sort((a, b) => a.date.localeCompare(b.date) || a.orderIndex - b.orderIndex)
  const isCurrent = (e: RailwayEvent) => !!current && e.date === current.date && e.orderIndex === current.orderIndex
  const currentId = sorted.find(isCurrent)?.id

  // 再生中のイベントが見える位置まで、一覧を自動でスクロールする
  const listRef = useRef<HTMLDivElement>(null)
  // 一覧を右へ閉じて、地図を広く使える
  const [open, setOpen] = useState(true)
  useEffect(() => {
    if (!currentId || !open) return
    listRef.current?.querySelector('[data-current="true"]')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [currentId, open])

  if (!open) {
    return (
      <aside className="w-9 portrait:w-full portrait:h-9 shrink-0 bg-slate-900 border-l portrait:border-l-0 portrait:border-t border-slate-700 flex flex-col items-center">
        <button
          onClick={() => setOpen(true)}
          title="イベントの一覧を開く" aria-label="イベントの一覧を開く"
          className="w-full flex-1 flex flex-col portrait:flex-row portrait:justify-center items-center gap-2 pt-3 portrait:pt-0 text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
        >
          <span className="text-lg leading-none portrait:rotate-90">‹</span>
          <span className="text-xs font-bold [writing-mode:vertical-rl] portrait:[writing-mode:horizontal-tb]">イベント</span>
        </button>
      </aside>
    )
  }

  return (
    <aside className="w-64 portrait:w-full portrait:h-[30%] shrink-0 bg-slate-900 border-l portrait:border-l-0 portrait:border-t border-slate-700 flex flex-col">
      <div className="px-4 py-3 portrait:py-1.5 border-b border-slate-700 relative">
        <button
          onClick={() => setOpen(false)}
          title="イベントの一覧を右へ閉じる" aria-label="イベントの一覧を閉じる"
          className="absolute top-2 right-2 w-7 h-7 rounded text-lg leading-none text-slate-400 hover:text-white hover:bg-slate-700 transition-colors"
        >
          ›
        </button>
        <h2 className="text-slate-100 font-bold">イベント</h2>
        <p className="text-slate-400 text-xs mt-0.5">
          {sorted.length === 0 ? 'イベントなし' : `${sorted.length}件 ／ クリックでそのイベントから再生`}
        </p>
      </div>

      <div ref={listRef} className="flex-1 overflow-y-auto p-3 space-y-2">
        {sorted.map((event, i) => {
          const active = isCurrent(event)
          const year = event.date.slice(0, 4)
          return (
            <div key={event.id}>
              {/* 年が変わるところに見出しを入れる */}
              {(i === 0 || sorted[i - 1].date.slice(0, 4) !== year) && (
                <p className="text-slate-400 text-xs font-bold pt-1 pb-1.5">{year}年</p>
              )}
              <button
                type="button"
                onClick={() => onSelect(event)}
                data-current={active}
                aria-current={active ? 'true' : undefined}
                title="このイベントから再生"
                className={`block w-full text-left rounded-lg p-3 space-y-1.5 transition-colors
                  ${active ? 'bg-blue-900/70 ring-2 ring-blue-400' : 'bg-slate-800 hover:bg-slate-700'}`}
              >
                <div className="flex items-center gap-2">
                  <span className={`inline-block text-xs px-2 py-0.5 rounded font-medium ${TYPE_COLORS[event.type]}`}>
                    {TYPE_LABELS[event.type]}
                  </span>
                  <span className={`text-xs font-mono ${active ? 'text-blue-200' : 'text-slate-500'}`}>{event.date.slice(5)}</span>
                </div>
                <p className={`text-sm leading-snug ${active ? 'text-white font-medium' : 'text-slate-200'}`}>{event.label}</p>
              </button>
            </div>
          )
        })}
      </div>
    </aside>
  )
}
