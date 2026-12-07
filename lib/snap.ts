'use client'

import { useEffect, useState } from 'react'

// 駅・曲がり点をドラッグで動かすとき、近くの駅・曲がり点と x 座標・y 座標をそろえる(吸着)

interface P { x: number; y: number }

// 吸着する範囲(路線スケール 1 のときの値。SVG座標単位)。実際の範囲は路線スケールに比例する
export const SNAP_RANGE_BASE = 5

export interface SnapResult {
  x: number
  y: number
  guideX?: number   // x 座標をそろえた相手の x(縦の補助線を引く位置)
  guideY?: number   // y 座標をそろえた相手の y(横の補助線を引く位置)
}

// p の x・y をそれぞれ、範囲内でいちばん近い相手の座標にそろえる(x と y は別々の相手でよい)
export function snapPoint(p: P, candidates: P[], range: number): SnapResult {
  let bx: number | undefined, by: number | undefined
  let dx = range, dy = range
  for (const c of candidates) {
    const ex = Math.abs(c.x - p.x), ey = Math.abs(c.y - p.y)
    if (ex <= dx) { dx = ex; bx = c.x }
    if (ey <= dy) { dy = ey; by = c.y }
  }
  return { x: bx ?? p.x, y: by ?? p.y, guideX: bx, guideY: by }
}

const STORAGE_KEY = 'railway-snap-v1'

// 吸着の on/off(ブラウザに保存し、編集画面の地図どうしで共有する)
export function useSnapSetting(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(true)
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { try { setOn(localStorage.getItem(STORAGE_KEY) !== 'off') } catch { /* 既定のまま */ } }, [])
  const update = (v: boolean) => {
    setOn(v)
    try { localStorage.setItem(STORAGE_KEY, v ? 'on' : 'off') } catch { /* 保存できなくても動作は続ける */ }
  }
  return [on, update]
}
