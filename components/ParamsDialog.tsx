'use client'

import { useEffect, useState } from 'react'
import { type AnimParams, DEFAULT_PARAMS, PARAM_FIELDS, loadParams, saveParams } from '@/lib/params'

// 保存済みのパラメータを読み込み、変更をブラウザに保存する
export function useAnimParams(): [AnimParams, (p: AnimParams) => void] {
  const [params, setParams] = useState<AnimParams>(DEFAULT_PARAMS)
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { setParams(loadParams()) }, [])
  const update = (p: AnimParams) => { setParams(p); saveParams(p) }
  return [params, update]
}

interface Props {
  params: AnimParams
  onChange: (p: AnimParams) => void
  onClose: () => void
}

// 各種パラメータの編集画面(ヘッダーの「設定」ボタンから開く)
export default function ParamsDialog({ params, onChange, onClose }: Props) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const isDefault = PARAM_FIELDS.every(f => params[f.key] === DEFAULT_PARAMS[f.key])

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div
        role="dialog" aria-modal="true" aria-label="アニメーション設定"
        className="w-full max-w-xl max-h-full flex flex-col bg-slate-900 text-slate-200 border border-slate-700 rounded-xl shadow-2xl"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-3 border-b border-slate-700 shrink-0">
          <h2 className="font-bold">アニメーション設定</h2>
          <button onClick={onClose} aria-label="閉じる" className="text-slate-400 hover:text-white text-sm">✕</button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {PARAM_FIELDS.map(f => {
            const value = params[f.key]
            const set = (v: number) => {
              if (!Number.isFinite(v)) return
              onChange({ ...params, [f.key]: Math.min(f.max, Math.max(f.min, v)) })
            }
            return (
              <div key={f.key}>
                <div className="flex items-baseline justify-between gap-3 mb-1">
                  <label htmlFor={`param-${f.key}`} className="text-sm text-slate-200">{f.label}</label>
                  {value !== DEFAULT_PARAMS[f.key] && (
                    <button onClick={() => set(DEFAULT_PARAMS[f.key])} className="text-xs text-slate-400 hover:text-white shrink-0">
                      既定値 ({DEFAULT_PARAMS[f.key]}) に戻す
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-3">
                  <input
                    type="range" min={f.min} max={f.max} step={f.step} value={value}
                    onChange={e => set(parseFloat(e.target.value))}
                    aria-label={f.label}
                    className="flex-1 accent-blue-400"
                  />
                  <input
                    id={`param-${f.key}`}
                    type="number" min={f.min} max={f.max} step={f.step} value={value}
                    onChange={e => set(parseFloat(e.target.value))}
                    className="w-24 bg-slate-700 text-white text-sm rounded px-2 py-1 border border-slate-600 focus:border-blue-400 outline-none"
                  />
                  <span className="text-xs text-slate-400 w-16 shrink-0">{f.unit}</span>
                </div>
                <p className="text-xs text-slate-500 mt-1">{f.help}</p>
              </div>
            )
          })}
        </div>

        <div className="flex items-center justify-between px-5 py-3 border-t border-slate-700 shrink-0">
          <button
            onClick={() => onChange({ ...DEFAULT_PARAMS })}
            disabled={isDefault}
            className="text-xs px-3 py-1.5 rounded bg-slate-700 hover:bg-slate-600 text-slate-200 disabled:opacity-40 disabled:hover:bg-slate-700"
          >
            すべて既定値に戻す
          </button>
          <p className="text-xs text-slate-500">変更はすぐ保存され、次のアニメーションから反映されます</p>
          <button onClick={onClose} className="text-sm px-4 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white">閉じる</button>
        </div>
      </div>
    </div>
  )
}
