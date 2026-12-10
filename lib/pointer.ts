import type { CSSProperties, PointerEvent } from 'react'

// 地図の上では文字を選択させない。
// Safari は接頭辞つきの指定しか効かず、Apple Pencil のドラッグは文字の選択になって、ドラッグ中の操作が打ち切られる
export const NO_SELECT: CSSProperties = { userSelect: 'none', WebkitUserSelect: 'none', WebkitTouchCallout: 'none' }

// ドラッグ中のポインタを、地図(イベントを受けている要素)に結びつける。
// 押した要素の外や、地図の外に出ても、動き・離した通知が地図に届き続ける
export function capturePointer(e: PointerEvent<Element>) {
  try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* すでに離されたポインタ */ }
}

// pointerleave が、本当に地図の外へ出たものか。
// Apple Pencil は、押した要素(駅など)から外れただけで、地図の中にいても pointerleave が届くことがある
export function leftElement(e: PointerEvent<Element>): boolean {
  if (e.type !== 'pointerleave') return true
  const el = e.currentTarget
  if (el.hasPointerCapture(e.pointerId)) return false
  const r = el.getBoundingClientRect()
  return e.clientX <= r.left || e.clientX >= r.right || e.clientY <= r.top || e.clientY >= r.bottom
}
