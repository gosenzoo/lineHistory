'use client'

import type { StationChangeItem, StationStateKind } from '@/lib/types'

// 駅の変更1件ぶんの入力内容(編集画面の中だけで使う形)
export interface ChangeRow {
  stationId: string
  newName: string                  // 空欄 = 駅名は変えない
  newReading: string
  newState: StationStateKind | ''  // '' = 状態は変えない
  close?: boolean                  // 駅を廃止する(路線のイベントに付ける場合のみ)
  newParts?: Record<string, string> // 乗換駅のまとまりの変更(駅 → まとまり)。無し = 変えない
}

export const itemToRow = (it: StationChangeItem): ChangeRow => ({
  stationId: it.stationId, newName: it.newName ?? '', newReading: it.newReading ?? '', newState: it.newState ?? '', newParts: it.newParts,
})

// 何も指定していない行か
export const rowIsEmpty = (r: ChangeRow) => !r.close && !r.newName.trim() && !r.newState && !r.newParts

// 駅名・状態の変更として保存する形(何も指定していない行と、廃止の行は含めない)
export function rowsToItems(rows: ChangeRow[]): StationChangeItem[] {
  return rows.filter(r => !r.close && !rowIsEmpty(r)).map(r => ({
    stationId: r.stationId,
    newName: r.newName.trim() || undefined,
    newReading: r.newName.trim() ? r.newReading.trim() || undefined : undefined,
    newState: r.newState || undefined,
    newParts: r.newParts,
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
  // その駅が乗換駅なら、同じ乗換駅の駅(路線ごと)と、変更前のまとまり。指定すると、まとまりを変えられる
  transferOf?: (stationId: string) => { id: string; label: string; part: string }[]
}

// まとまりの番号(1〜) ⇄ 保存する名前。1 は既定のまとまり
const partName = (n: number) => (n === 1 ? '' : `g${n}`)
// 駅ごとのまとまりの名前を、出てきた順の番号にする
function partNumbers(members: { id: string }[], partOfId: (id: string) => string): number[] {
  const keys: string[] = []
  return members.map(m => {
    const k = partOfId(m.id)
    if (!keys.includes(k)) keys.push(k)
    return keys.indexOf(k) + 1
  })
}

const inputCls = 'bg-slate-700 text-white text-sm rounded px-2 py-1 border border-slate-600 focus:border-blue-400 outline-none'

// 駅の変更(駅名・状態、路線のイベントでは廃止も)を、複数の駅についてまとめて入力する
export default function StationChangeRows({ rows, onChange, nameOf, candidates, allowClose, emptyText, transferOf }: Props) {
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
            {!r.close && (() => {
              // 乗換駅のまとまり: 路線ごとに番号を選ぶ。同じ番号の路線が1つの印にまとまる
              const members = transferOf?.(r.stationId) ?? []
              if (members.length < 2) return null
              const before = partNumbers(members, id => members.find(m => m.id === id)?.part ?? '')
              const nums = r.newParts ? partNumbers(members, id => r.newParts?.[id] ?? members.find(m => m.id === id)?.part ?? '') : before
              const pick = (i: number, n: number) => {
                const next = partNumbers(members.map((m, k) => ({ id: String(k === i ? n : nums[k]) })), id => id)
                const same = next.every((v, k) => v === before[k])
                patch(r.stationId, { newParts: same ? undefined : Object.fromEntries(members.map((m, k) => [m.id, partName(next[k])])) })
              }
              return (
                <div className="space-y-1">
                  <p className="text-xs text-slate-400">乗換駅のまとまり{r.newParts ? '(変更あり)' : '(変えない)'}</p>
                  {members.map((m, i) => (
                    <div key={m.id} className="flex items-center gap-1">
                      <span className="text-xs text-slate-300 w-24 truncate">{m.label}</span>
                      {members.map((_, k) => (
                        <button key={k} onClick={() => pick(i, k + 1)} aria-pressed={nums[i] === k + 1}
                          aria-label={`${m.label}をまとまり${k + 1}に入れる`}
                          className={`text-xs w-7 py-0.5 rounded ${nums[i] === k + 1 ? 'bg-blue-600 text-white' : 'bg-slate-700 text-slate-300 hover:bg-slate-600'}`}>
                          {k + 1}
                        </button>
                      ))}
                    </div>
                  ))}
                  <p className="text-[11px] text-slate-500 leading-relaxed">
                    同じ番号の路線が1つの印にまとまります(2路線以上 = 四角、1路線だけ = 丸)。番号の違うまとまりは黒線でつながります。
                  </p>
                </div>
              )
            })()}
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
