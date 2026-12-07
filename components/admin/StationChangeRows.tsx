'use client'

import type { StationChangeItem, StationStateKind } from '@/lib/types'

// 駅の変更1件ぶんの入力内容(編集画面の中だけで使う形)
export interface ChangeRow {
  stationId: string
  newName: string                  // 空欄 = 駅名は変えない
  newReading: string
  newState: StationStateKind | ''  // '' = 状態は変えない
  close?: boolean                  // 駅を廃止する(路線のイベントに付ける場合のみ)
}

export const itemToRow = (it: StationChangeItem): ChangeRow => ({
  stationId: it.stationId, newName: it.newName ?? '', newReading: it.newReading ?? '', newState: it.newState ?? '',
})

// 何も指定していない行か
export const rowIsEmpty = (r: ChangeRow) => !r.close && !r.newName.trim() && !r.newState

// 駅名・状態の変更として保存する形(何も指定していない行と、廃止の行は含めない)
export function rowsToItems(rows: ChangeRow[]): StationChangeItem[] {
  return rows.filter(r => !r.close && !rowIsEmpty(r)).map(r => ({
    stationId: r.stationId,
    newName: r.newName.trim() || undefined,
    newReading: r.newName.trim() ? r.newReading.trim() || undefined : undefined,
    newState: r.newState || undefined,
  }))
}

interface Props {
  rows: ChangeRow[]
  onChange: (rows: ChangeRow[]) => void
  nameOf: (stationId: string) => string
  // 追加できる駅(ボタンで並べる)。省略時は、地図で駅をクリックして追加する
  candidates?: { id: string; name: string; reading?: string }[]
  // 「廃止」を選べる駅か(省略時は選べない)
  allowClose?: (stationId: string) => boolean
  emptyText?: string
}

const inputCls = 'bg-slate-700 text-white text-sm rounded px-2 py-1 border border-slate-600 focus:border-blue-400 outline-none'

// 駅の変更(駅名・状態、路線のイベントでは廃止も)を、複数の駅についてまとめて入力する
export default function StationChangeRows({ rows, onChange, nameOf, candidates, allowClose, emptyText }: Props) {
  const patch = (id: string, p: Partial<ChangeRow>) => onChange(rows.map(r => (r.stationId === id ? { ...r, ...p } : r)))
  const rest = candidates?.filter(c => !rows.some(r => r.stationId === c.id)) ?? []

  return (
    <div className="space-y-2">
      {rows.length === 0 && emptyText && <p className="text-xs text-slate-500">{emptyText}</p>}
      {rows.map(r => {
        const canClose = allowClose?.(r.stationId) ?? false
        const value = r.close ? 'close' : r.newState
        const options: { value: string; label: string }[] = [
          { value: '', label: '状態は変えない' },
          { value: 'active', label: '営業' },
          { value: 'suspended', label: '休止' },
          ...(canClose ? [{ value: 'close', label: '廃止' }] : []),
        ]
        return (
          <div key={r.stationId} className="bg-slate-700/50 rounded-lg p-2 space-y-1.5">
            <div className="flex items-center gap-2">
              <span className="flex-1 text-sm text-white font-medium truncate">{nameOf(r.stationId)}</span>
              <button onClick={() => onChange(rows.filter(x => x.stationId !== r.stationId))}
                aria-label={`${nameOf(r.stationId)}を対象から外す`}
                className="text-red-400 hover:text-red-300 text-xs px-1">✕</button>
            </div>
            <div className="flex gap-1">
              {options.map(o => (
                <button key={o.value}
                  onClick={() => patch(r.stationId, o.value === 'close'
                    ? { close: true, newState: '' }
                    : { close: false, newState: o.value as StationStateKind | '' })}
                  className={`flex-1 text-xs py-1 rounded ${value === o.value ? 'bg-blue-600 text-white' : 'bg-slate-700 text-slate-300 hover:bg-slate-600'}`}>
                  {o.label}
                </button>
              ))}
            </div>
            {!r.close && (
              <div className="flex gap-2">
                <input value={r.newName} onChange={e => patch(r.stationId, { newName: e.target.value })}
                  placeholder="新しい駅名(空欄 = 変えない)" aria-label={`${nameOf(r.stationId)}の新しい駅名`} className={`${inputCls} flex-1 min-w-0`} />
                <input value={r.newReading} onChange={e => patch(r.stationId, { newReading: e.target.value })}
                  placeholder="読み(任意)" aria-label={`${nameOf(r.stationId)}の新しい読み`} className={`${inputCls} w-24 shrink-0`} />
              </div>
            )}
          </div>
        )
      })}
      {rest.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {rest.map(c => (
            <button key={c.id}
              onClick={() => onChange([...rows, { stationId: c.id, newName: '', newReading: c.reading ?? '', newState: '' }])}
              className="text-xs px-2 py-0.5 rounded bg-slate-700 text-slate-300 hover:bg-slate-600 hover:text-white">
              ＋ {c.name}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
