'use client'

interface Props {
  months: string[]        // 再生する月の一覧 (YYYY-MM)。最初のイベントの月 〜 最後のイベントの月
  monthIdx: number        // 現在の月(months の何番目か)
  isPlaying: boolean
  onMonthChange: (idx: number) => void
  onPlayPause: () => void
}

const fmt = (m: string | undefined) => (m ? m.replace('-', '/') : '')

// 再生バー(月単位)
export default function Timeline({ months, monthIdx, isPlaying, onMonthChange, onPlayPause }: Props) {
  return (
    <div className="flex items-center gap-4 portrait:gap-2 px-6 portrait:px-3 py-3 portrait:py-2 bg-slate-900 border-t border-slate-700 shrink-0">
      <button
        onClick={onPlayPause}
        className="w-10 h-10 rounded-full bg-blue-600 hover:bg-blue-500 active:bg-blue-700 flex items-center justify-center text-white text-lg transition-colors"
        aria-label={isPlaying ? '一時停止' : '再生'}
      >
        {isPlaying ? '⏸' : '▶'}
      </button>

      <span className="text-slate-400 text-sm tabular-nums">{fmt(months[0])}</span>

      <input
        type="range"
        min={0}
        max={Math.max(0, months.length - 1)}
        step={1}
        value={monthIdx}
        onChange={e => onMonthChange(parseInt(e.target.value))}
        aria-label="再生位置(月)"
        aria-valuetext={fmt(months[monthIdx])}
        className="flex-1 accent-blue-500 cursor-pointer"
      />

      <span className="text-slate-400 text-sm tabular-nums">{fmt(months[months.length - 1])}</span>
    </div>
  )
}
