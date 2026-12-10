'use client'

import { forwardRef, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import type { Line } from '@/lib/types'
import { lineBadge, MAP_FONT } from '@/lib/mapStyle'
import type { LegendEntry } from '@/lib/legend'

// ── 凡例(左下): 今ある路線の路線記号と路線名 ─────────────────────────────────
// 再生中は、路線ができる・無くなる・名前が変わるのに合わせて、項目ごとにアニメーションする。
// - できる: 路線記号がフェードインし、路線名が1文字目から順に出る(駅名の出現と同じ)
// - 無くなる: その逆(路線名が最後の文字から消える)
// - 変わる(路線名の変更・一括の塗り替え): 路線記号のフェードと同時に、路線名が最後の文字から消え、新しい路線名が1文字目から出る
// 項目の増減で並びの位置が変わるときは、項目ごとのアニメーションが終わってから、位置を動かす

// 路線記号のバッジ(角丸の四角に路線色)
export function LineBadge({ line, size = 28 }: { line: Pick<Line, 'name' | 'color' | 'badge'>; size?: number }) {
  const text = lineBadge(line as Line)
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

export type { LegendEntry } from '@/lib/legend'

// 地図の動きに合わせるための合図
export type LineCue =
  | { kind: 'appear'; lineId: string }   // その線のもの(駅や線)が地図に現れ始めた
  | { kind: 'gone'; lineId: string }     // その線が消え終わった(上塗りされ終わった)
  | { kind: 'swap' }                     // 一括の塗り替え・路線名の変更で、色の切り替えが始まった

export interface LegendHandle { cue: (c: LineCue) => void }

interface Props {
  entries: LegendEntry[]
  animated: boolean
  // 地図のアニメーションが終わった: 合図が来なかった変化も、ここで反映する
  flush: boolean
  // 一括の塗り替えで、路線 from(大元の路線)の区間が路線 to になる。from の項目が無くなり to の項目ができるなら、名前の変更として見せる
  swaps?: { from: string; to: string }[]
  onBusyChange?: (busy: boolean) => void
}

type Op =
  | { type: 'add'; entry: LegendEntry }
  | { type: 'remove'; sig: string; lineIds: string[]; gone: Set<string> }
  | { type: 'change'; fromSig: string; entry: LegendEntry }

interface Shown { key: string; entry: LegendEntry }

const EMPTY: Shown[] = []
const MOVE_MS = 350
const inMs = (name: string) => Math.max(500, 130 * [...name].length)    // 駅名の変更と同じ速さ
const outMs = (name: string) => Math.max(400, 110 * [...name].length)

const Legend = forwardRef<LegendHandle, Props>(function Legend({ entries, animated, flush, swaps, onBusyChange }, ref) {
  const [shown, setShown] = useState<Shown[]>(EMPTY)
  const shownRef = useRef<Shown[]>(EMPTY)
  const targetRef = useRef<LegendEntry[]>([])
  const pendingRef = useRef<Op[]>([])
  const els = useRef<Map<string, HTMLElement>>(new Map())
  const anims = useRef<Set<Animation>>(new Set())
  const afterCommit = useRef<(() => void)[]>([])
  const flipFrom = useRef<Map<string, DOMRect> | null>(null)
  const busyCount = useRef(0)
  const gen = useRef(0)          // 打ち切り(表示の入れ替え)のたびに進める。古いアニメーションの続きを止める
  const keySeq = useRef(0)
  const animatedRef = useRef(animated)
  const busyCb = useRef(onBusyChange)
  useLayoutEffect(() => { animatedRef.current = animated; busyCb.current = onBusyChange })

  const commit = (next: Shown[]) => { shownRef.current = next; setShown(next) }
  const notified = useRef(false)
  const notify = () => {
    const b = busyCount.current > 0
    if (b !== notified.current) { notified.current = b; busyCb.current?.(b) }
  }
  const busy = (d: 1 | -1) => {
    busyCount.current = Math.max(0, busyCount.current + d)
    // すべて終わったら、並びを本来の順番にそろえる(そろえ終わるまでは、動いている扱いのまま)
    if (busyCount.current === 0) reorder()
    notify()
  }

  // ── アニメーションの部品 ──
  const play = (el: Element, frames: Keyframe[], opts: KeyframeAnimationOptions) => {
    const a = el.animate(frames, opts)
    anims.current.add(a)
    return a
  }
  const finished = (list: Animation[]) => Promise.all(list.map(a => a.finished.catch(() => undefined)))
  const drop = (list: Animation[]) => { for (const a of list) { a.cancel(); anims.current.delete(a) } }

  // 路線記号をフェードさせ、路線名を1文字ずつ出す(dir = in)・最後の文字から消す(dir = out)
  const animateEntry = (el: HTMLElement, dir: 'in' | 'out', total: number): Animation[] => {
    const badge = el.querySelector('[data-badge]')
    const chars = [...el.querySelectorAll('[data-ch]')]
    const n = chars.length
    const frames = dir === 'in' ? [{ opacity: 0 }, { opacity: 1 }] : [{ opacity: 1 }, { opacity: 0 }]
    const list: Animation[] = []
    if (badge) list.push(play(badge, frames, { duration: total, fill: 'both' }))
    // 1文字が出きるまでに、次の2文字ぶん先まで出始める(駅名と同じ)
    chars.forEach((c, i) => {
      const k = dir === 'in' ? i : n - 1 - i
      list.push(play(c, frames, { delay: total * k / (n + 1), duration: total * 2 / (n + 1), fill: 'both' }))
    })
    return list
  }

  // 位置の移動: DOM を変える前の位置を覚えておき、変えたあとに、元の位置から今の位置へ動かす
  const captureFlip = () => {
    flipFrom.current = new Map([...els.current].map(([k, el]) => [k, el.getBoundingClientRect()]))
  }
  const playFlip = (): Promise<unknown> => {
    const from = flipFrom.current
    flipFrom.current = null
    if (!from) return Promise.resolve()
    const list: Animation[] = []
    for (const [k, el] of els.current) {
      const a = from.get(k)
      if (!a) continue
      for (const x of el.getAnimations()) if (x.id === 'flip') { x.cancel(); anims.current.delete(x) }
      const b = el.getBoundingClientRect()
      const dx = a.left - b.left, dy = a.top - b.top
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue
      const an = play(el, [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: MOVE_MS, easing: 'ease-in-out' })
      an.id = 'flip'
      list.push(an)
    }
    return finished(list).then(() => { for (const a of list) anims.current.delete(a) })
  }

  // すべて終わったら、並びを本来の順番にそろえる(名前が変わった項目の位置が変わる場合など)
  // early: 変化(項目の増減・名前の変更)がまだ残っていても並べ替える(イベントが凡例の順番を変えるとき。本体のアニメーションと同時に動かす)。
  // これから無くなる項目はその場に残し、名前が変わる項目は、変わったあとの項目の位置へ動かす
  function reorder(early = false) {
    if (!early && pendingRef.current.length > 0) return
    const order = new Map(targetRef.current.map((e, i) => [e.sig, i]))
    if (early) for (const op of pendingRef.current) if (op.type === 'change' && order.has(op.entry.sig)) order.set(op.fromSig, order.get(op.entry.sig)!)
    const cur = shownRef.current
    const ranked = cur.filter(s => order.has(s.entry.sig)).sort((a, b) => order.get(a.entry.sig)! - order.get(b.entry.sig)!)
    let n = 0
    const sorted = early ? cur.map(s => (order.has(s.entry.sig) ? ranked[n++] : s)) : ranked
    if (sorted.length === cur.length && sorted.every((s, i) => s === cur[i])) return
    const g = gen.current
    busyCount.current++
    captureFlip()
    commit(sorted)
    afterCommit.current.push(() => { void playFlip().then(() => { if (g === gen.current) busy(-1) }) })
  }

  // アニメーションなしで、表示を list にそろえる
  const snap = (list: LegendEntry[]) => {
    gen.current++
    for (const a of anims.current) a.cancel()
    anims.current = new Set()
    for (const el of els.current.values()) el.style.minWidth = ''
    afterCommit.current = []
    flipFrom.current = null
    pendingRef.current = []
    commit(list.map(e => ({ key: `${e.sig}#${keySeq.current++}`, entry: e })))
    busyCount.current = 0
    notify()
  }

  // ── 変化を1つ実行する ──
  const exec = (op: Op) => {
    const g = gen.current
    const alive = () => g === gen.current
    if (op.type === 'add') {
      const key = `${op.entry.sig}#${keySeq.current++}`
      // 本来の順番で、次に来る項目の手前に入れる
      const order = new Map(targetRef.current.map((e, i) => [e.sig, i]))
      const mine = order.get(op.entry.sig) ?? Infinity
      const cur = shownRef.current
      const at = cur.findIndex(s => (order.get(s.entry.sig) ?? -1) > mine)
      busy(1)
      captureFlip()
      commit(at === -1 ? [...cur, { key, entry: op.entry }] : [...cur.slice(0, at), { key, entry: op.entry }, ...cur.slice(at)])
      afterCommit.current.push(() => {
        void playFlip()
        const el = els.current.get(key)
        if (!el) { busy(-1); return }
        const list = animateEntry(el, 'in', inMs(op.entry.line.name))
        void finished(list).then(() => { if (alive()) { drop(list); busy(-1) } })
      })
      return
    }
    const sig = op.type === 'remove' ? op.sig : op.fromSig
    const item = shownRef.current.find(s => s.entry.sig === sig)
    const el = item && els.current.get(item.key)
    if (!item || !el) {
      // 出ていない項目: 変わったあとの項目を、新しくできたものとして出す
      if (op.type === 'change') exec({ type: 'add', entry: op.entry })
      return
    }
    busy(1)
    const out = animateEntry(el, 'out', outMs(item.entry.line.name))
    void finished(out).then(() => {
      if (!alive()) return
      if (op.type === 'remove') {
        // 消え終わってから、空いた場所を詰める
        captureFlip()
        commit(shownRef.current.filter(s => s.key !== item.key))
        afterCommit.current.push(() => { drop(out); void playFlip().then(() => { if (alive()) busy(-1) }) })
        return
      }
      // 名前の変更: 中身を入れ替えて、新しい路線記号と路線名を出す
      const w0 = el.getBoundingClientRect().width
      captureFlip()
      commit(shownRef.current.map(s => (s.key === item.key ? { key: s.key, entry: op.entry } : s)))
      afterCommit.current.push(() => {
        drop(out)
        // 短くなる場合は、出し終わるまで元の幅のままにして、あとから詰める。長くなる場合は、先に場所を空ける
        const narrower = el.getBoundingClientRect().width < w0 - 0.5
        if (narrower) { el.style.minWidth = `${w0}px`; flipFrom.current = null }
        else void playFlip()
        const list = animateEntry(el, 'in', inMs(op.entry.line.name))
        void finished(list).then(() => {
          if (!alive()) return
          drop(list)
          if (!narrower) { busy(-1); return }
          captureFlip()
          el.style.minWidth = ''
          void playFlip().then(() => { if (alive()) busy(-1) })
        })
      })
    })
  }

  const runAll = () => { for (const op of pendingRef.current.splice(0)) exec(op) }

  useImperativeHandle(ref, () => ({
    cue(c: LineCue) {
      if (!animatedRef.current || pendingRef.current.length === 0) return
      if (c.kind === 'swap') { runAll(); return }
      const run: Op[] = []
      pendingRef.current = pendingRef.current.filter(op => {
        if (c.kind === 'appear' && op.type === 'add' && op.entry.lineIds.includes(c.lineId)) { run.push(op); return false }
        if (c.kind === 'gone' && op.type === 'remove' && op.lineIds.includes(c.lineId)) {
          op.gone.add(c.lineId)
          if (op.lineIds.every(id => op.gone.has(id))) { run.push(op); return false }
        }
        return true
      })
      for (const op of run) exec(op)
    },
  }))

  // ── 路線の一覧が変わった: 再生中でなければすぐそろえ、再生中は、変化を控えておいて合図を待つ ──
  const entriesKey = entries.map(e => `${e.sig}\t${e.lineIds.join(',')}`).join('\n')
  useLayoutEffect(() => {
    const prev = targetRef.current
    targetRef.current = entries
    if (!animated) { snap(entries); return }
    // 前の変化がまだ残っていたら、先にそろえておく
    if (pendingRef.current.length > 0) snap(prev)
    const prevSigs = new Set(prev.map(e => e.sig)), nextSigs = new Set(entries.map(e => e.sig))
    // 見た目が同じ項目は、まとめている線の一覧だけを差し替える
    const bySig = new Map(entries.map(e => [e.sig, e]))
    if (shownRef.current.some(s => bySig.has(s.entry.sig) && bySig.get(s.entry.sig) !== s.entry)) {
      commit(shownRef.current.map(s => (bySig.has(s.entry.sig) ? { key: s.key, entry: bySig.get(s.entry.sig)! } : s)))
    }
    const removed = prev.filter(e => !nextSigs.has(e.sig))
    const ops: Op[] = []
    for (const e of entries) {
      if (prevSigs.has(e.sig)) continue
      // 同じ路線の見た目が変わった(路線名の変更)、または一括の塗り替えで別の路線になった → 名前の変更として見せる
      const i = removed.findIndex(r => r.rootIds.some(id => e.rootIds.includes(id))
        || (swaps ?? []).some(sw => r.rootIds.includes(sw.from) && e.rootIds.includes(sw.to)))
      if (i !== -1) ops.push({ type: 'change', fromSig: removed.splice(i, 1)[0].sig, entry: e })
      else ops.push({ type: 'add', entry: e })
    }
    for (const r of removed) ops.push({ type: 'remove', sig: r.sig, lineIds: r.lineIds, gone: new Set() })
    pendingRef.current = ops
    // 残る項目の順番が変わる(イベントが凡例の順番を決めた): すぐ動かし始める
    reorder(true)
    notify()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entriesKey, animated])

  // 地図のアニメーションが終わっても合図が来なかった変化を、ここで反映する
  useLayoutEffect(() => {
    if (flush && animated) runAll()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flush, animated, entriesKey])

  // DOM を変えたあと(画面に出る前)に、位置の移動と出現のアニメーションを始める
  // (表示の入れ替えを頼んだのと同じ描画の中では、まだ DOM が変わっていないので、次の描画まで待つ)
  useLayoutEffect(() => {
    if (shown !== shownRef.current) return
    for (const f of afterCommit.current.splice(0)) f()
  })

  if (shown.length === 0) return null
  return (
    <div className="absolute bottom-3 left-3 max-w-[80%] flex flex-wrap items-center gap-1.5 bg-white/85 backdrop-blur-sm rounded-xl shadow-md px-2.5 py-2 pointer-events-none">
      {shown.map(({ key, entry }) => (
        <span key={key} className="inline-flex items-center gap-1.5 pr-1.5"
          ref={el => { if (el) els.current.set(key, el); else els.current.delete(key) }}>
          <span data-badge className="inline-flex"><LineBadge line={entry.line} size={28} /></span>
          <span className="text-slate-800 text-sm font-bold whitespace-pre">
            {[...entry.line.name].map((ch, i) => <span key={i} data-ch>{ch}</span>)}
          </span>
        </span>
      ))}
    </div>
  )
})

export default Legend
