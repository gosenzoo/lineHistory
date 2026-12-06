'use client'

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

export interface ViewBox { x: number; y: number; w: number; h: number }

interface Options {
  // 'always': ホイール/2本指スクロールで常に移動
  // 'zoomed': 表示を動かしているときだけ移動(それ以外はページのスクロールに任せる)
  wheelPan?: 'always' | 'zoomed'
  // タッチの2本指操作が始まったとき(ドラッグ中の操作を取り消す用)
  onGestureStart?: () => void
  // 同じキーを指定した地図どうしで、表示位置・拡大率を引き継ぐ
  storeKey?: string
}

const viewStore = new Map<string, ViewBox>()

const MIN_ZOOM = 0.25
const MAX_ZOOM = 20

// SVG の viewBox を 2本指操作で移動・拡大縮小するフック。
// - タッチ画面: 2本指ドラッグで移動、ピンチで拡大縮小
// - タッチパッド: 2本指スクロールで移動、ピンチ(= Ctrl+ホイール)で拡大縮小
export function usePanZoom(svgRef: RefObject<SVGSVGElement | null>, base: ViewBox, opts: Options = {}) {
  const [view, setView] = useState<ViewBox | null>(   // null = 初期表示(base)
    () => (opts.storeKey ? viewStore.get(opts.storeKey) ?? null : null))
  const [size, setSize] = useState<{ w: number; h: number } | null>(null)
  const viewRef = useRef<ViewBox | null>(null)
  const baseRef = useRef(base)
  const optsRef = useRef(opts)
  const gesturingRef = useRef(false)
  const lastGestureAtRef = useRef(0)
  useEffect(() => {
    baseRef.current = base
    optsRef.current = opts
  })

  useEffect(() => {
    const svg = svgRef.current
    if (!svg) return

    const storeKey = optsRef.current.storeKey
    viewRef.current = (storeKey ? viewStore.get(storeKey) : undefined) ?? null
    const cur = () => viewRef.current ?? baseRef.current
    const apply = (v: ViewBox) => {
      viewRef.current = v
      if (storeKey) viewStore.set(storeKey, v)
      setView(v)
    }
    // 画面 px / SVG 単位 (preserveAspectRatio = xMidYMid meet 前提)
    const pxPerUnit = (v: ViewBox, rect: DOMRect) => Math.min(rect.width / v.w, rect.height / v.h)

    const pan = (dxPx: number, dyPx: number) => {
      const v = cur()
      const a = pxPerUnit(v, svg.getBoundingClientRect())
      if (!a) return
      apply({ ...v, x: v.x - dxPx / a, y: v.y - dyPx / a })
    }

    // 画面上の点 (cx, cy) の下にある位置を固定したまま k 倍に拡大
    const zoomAt = (cx: number, cy: number, k: number) => {
      const v = cur()
      const rect = svg.getBoundingClientRect()
      const a = pxPerUnit(v, rect)
      if (!a) return
      const zoom = baseRef.current.w / v.w
      const k2 = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom * k)) / zoom
      const px = v.x + v.w / 2 + (cx - rect.left - rect.width / 2) / a
      const py = v.y + v.h / 2 + (cy - rect.top - rect.height / 2) / a
      apply({ w: v.w / k2, h: v.h / k2, x: px - (px - v.x) / k2, y: py - (py - v.y) / k2 })
    }

    const onWheel = (e: WheelEvent) => {
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1
      if (e.ctrlKey) {
        // タッチパッドのピンチは Ctrl+ホイールとして届く
        e.preventDefault()
        const dy = Math.max(-30, Math.min(30, e.deltaY * unit))
        zoomAt(e.clientX, e.clientY, Math.exp(-dy * 0.01))
      } else if (optsRef.current.wheelPan !== 'zoomed' || viewRef.current) {
        e.preventDefault()
        pan(-e.deltaX * unit, -e.deltaY * unit)
      }
    }

    let prev: { cx: number; cy: number; dist: number } | null = null
    const twoFinger = (e: TouchEvent) => {
      const a = e.touches[0], b = e.touches[1]
      return {
        cx: (a.clientX + b.clientX) / 2,
        cy: (a.clientY + b.clientY) / 2,
        dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
      }
    }
    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 2) return
      e.preventDefault()
      prev = twoFinger(e)
      if (!gesturingRef.current) {
        gesturingRef.current = true
        optsRef.current.onGestureStart?.()
      }
    }
    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length !== 2 || !prev) return
      e.preventDefault()
      const now = twoFinger(e)
      if (prev.dist > 0 && now.dist > 0) zoomAt(prev.cx, prev.cy, now.dist / prev.dist)
      pan(now.cx - prev.cx, now.cy - prev.cy)
      prev = now
    }
    const onTouchEnd = (e: TouchEvent) => {
      prev = e.touches.length === 2 ? twoFinger(e) : null
      if (e.touches.length === 0 && gesturingRef.current) {
        gesturingRef.current = false
        lastGestureAtRef.current = Date.now()
      }
    }

    const ro = new ResizeObserver(() => {
      const r = svg.getBoundingClientRect()
      setSize({ w: r.width, h: r.height })
    })
    ro.observe(svg)

    svg.addEventListener('wheel', onWheel, { passive: false })
    svg.addEventListener('touchstart', onTouchStart, { passive: false })
    svg.addEventListener('touchmove', onTouchMove, { passive: false })
    svg.addEventListener('touchend', onTouchEnd)
    svg.addEventListener('touchcancel', onTouchEnd)
    return () => {
      ro.disconnect()
      svg.removeEventListener('wheel', onWheel)
      svg.removeEventListener('touchstart', onTouchStart)
      svg.removeEventListener('touchmove', onTouchMove)
      svg.removeEventListener('touchend', onTouchEnd)
      svg.removeEventListener('touchcancel', onTouchEnd)
    }
  }, [svgRef])

  const resetView = useCallback(() => {
    viewRef.current = null
    if (optsRef.current.storeKey) viewStore.delete(optsRef.current.storeKey)
    setView(null)
  }, [])

  // 2本指操作の最中、または直後か(操作の終わりに出るクリック等を無視する用)
  const wasGesturing = useCallback(
    () => gesturingRef.current || Date.now() - lastGestureAtRef.current < 400, [])

  const v = view ?? base
  return {
    viewBox: `${v.x} ${v.y} ${v.w} ${v.h}`,
    isTransformed: view !== null,
    // 画面 px / SVG 単位(サイズ未計測のあいだは 1)
    pxPerUnit: size && size.w > 0 && size.h > 0 ? Math.min(size.w / v.w, size.h / v.h) : 1,
    resetView,
    wasGesturing,
  }
}
