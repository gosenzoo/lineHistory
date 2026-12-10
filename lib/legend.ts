import type { Line, RailwayEvent } from './types'

// 凡例の項目1つ。同じ名前・色・記号の線(分かれた区間など)は1つにまとめる
export interface LegendEntry {
  sig: string          // 見た目(名前・色・記号)を表す文字列
  line: Line
  lineIds: string[]    // この項目にまとめた、今ある線
  rootIds: string[]    // 同 大元の路線
}

// イベントで最初に登場する線
function firstLineIds(e: RailwayEvent): (string | undefined)[] {
  switch (e.type) {
    case 'section_replace': return e.newLines.map(n => n.lineId)
    case 'section_close': return [e.lineId, e.tailLineId]
    case 'line_open': case 'line_extend': case 'line_repaint':
      return [e.lineId, ...(e.takeovers ?? []).map(t => t.tailLineId)]
    case 'line_close': case 'station_open': case 'line_style_change': case 'line_rename': return [e.lineId]
    default: return []
  }
}

// その時点の凡例: 今ある路線(activeLines。その時点の路線名・色・記号)を並べる。
// 並び順は、その時点までで最後に凡例の順番(legendOrder)を決めたイベントのもの。
// そこに無い路線(あとからできた路線)は、最初に登場した順で後ろに続く。決めたイベントが無ければ、すべて最初に登場した順。
// movesOnly: その時点のイベントの本体はまだ(線や駅の移動だけ)。そのイベントが決めた順番は、まだ使わない
export function legendEntriesAt(
  events: RailwayEvent[], activeLines: Line[],
  upToDate?: string, upToOrderIndex?: number, movesOnly = false,
): LegendEntry[] {
  const sorted = [...events].sort((a, b) => a.date.localeCompare(b.date) || a.orderIndex - b.orderIndex)
  const firstSeen = new Map<string, number>()
  sorted.forEach((e, i) => {
    for (const id of firstLineIds(e)) if (id && !firstSeen.has(id)) firstSeen.set(id, i)
  })
  let order: string[] | undefined
  for (const e of sorted) {
    if (upToDate !== undefined) {
      if (e.date > upToDate) break
      if (e.date === upToDate && upToOrderIndex !== undefined
        && (e.orderIndex > upToOrderIndex || (movesOnly && e.orderIndex === upToOrderIndex))) continue
    }
    if (e.legendOrder) order = e.legendOrder
  }
  const out = new Map<string, LegendEntry>()
  for (const l of [...activeLines].sort((a, b) => (firstSeen.get(a.id) ?? 0) - (firstSeen.get(b.id) ?? 0))) {
    const sig = `${l.name}|${l.color}|${l.badge ?? ''}`
    const e = out.get(sig) ?? { sig, line: l, lineIds: [], rootIds: [] }
    e.lineIds.push(l.id)
    const root = l.parentLineId ?? l.id
    if (!e.rootIds.includes(root)) e.rootIds.push(root)
    out.set(sig, e)
  }
  const list = [...out.values()]
  if (!order) return list
  const rank = (e: LegendEntry) => Math.min(...e.rootIds.map(id => { const i = order!.indexOf(id); return i === -1 ? Infinity : i }))
  return list.map((e, i) => ({ e, i, r: rank(e) })).sort((a, b) => (a.r === b.r ? a.i - b.i : a.r < b.r ? -1 : 1)).map(x => x.e)
}
