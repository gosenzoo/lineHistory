import { sectionOf, isLoop, rotateForWrap } from './section'
import type { Station, Line, RailwayEvent, MapState, ActiveLine, LineGeometry, LineSegmentGeometry, LineRestyle, RailwayData, Takeover } from './types'
import { makeGroupKey, syncLinkedNames } from './stationGroups'
import { segmentTangents } from './geometry'
import { splitSegment, mergeSegments, reverseChain } from './geometryEdit'
import { stationOpenItems, eventOpens, eventCloses, eventChanges, isLineEvent } from './stationOps'

function sortEvents(events: RailwayEvent[]): RailwayEvent[] {
  return [...events].sort((a, b) => {
    const d = a.date.localeCompare(b.date)
    return d !== 0 ? d : a.orderIndex - b.orderIndex
  })
}

function inRange(e: RailwayEvent, upToDate?: string, upToOrderIndex?: number): boolean {
  if (upToDate === undefined || e.date < upToDate) return true
  if (e.date === upToDate) return upToOrderIndex === undefined || e.orderIndex <= upToOrderIndex
  return false
}

// イベントが持つ駅間の形のうち、路線の指定がないものが属する路線
export function ownLineId(e: RailwayEvent): string | undefined {
  switch (e.type) {
    case 'line_open': case 'line_extend': case 'line_close': case 'station_open':
    case 'section_close': case 'line_style_change': case 'line_repaint': case 'line_rename':
      return e.lineId
    case 'section_replace': return e.oldLineId
    case 'station_close':   return e.lineIds?.[0]
    case 'station_change':  return undefined
  }
}

// イベント(同じ日付・順番のまとまり)の前後で、新しくできた駅間
export function newPairsBetween(
  before: { line: { id: string }; stationIds: string[] }[],
  after: { line: { id: string }; stationIds: string[] }[],
): { lineId: string; fromStationId: string; toStationId: string }[] {
  const pairsOf = (lines: typeof before) => new Map(lines.map(({ line, stationIds }) =>
    [line.id, stationIds.slice(0, -1).map((id, i) => [id, stationIds[i + 1]] as const)]))
  const prev = pairsOf(before)
  const out: { lineId: string; fromStationId: string; toStationId: string }[] = []
  for (const [lineId, pairs] of pairsOf(after)) {
    const had = new Set((prev.get(lineId) ?? []).map(([a, b]) => `${a}|${b}`))
    for (const [a, b] of pairs) {
      if (!had.has(`${a}|${b}`)) out.push({ lineId, fromStationId: a, toStationId: b })
    }
  }
  return out
}

// イベントが、本体のアニメーションの前に「線や駅の移動」を持つか
export function hasMoves(e: RailwayEvent): boolean {
  return (!!e.stationMoves && Object.keys(e.stationMoves).length > 0) || (!!e.moveSegments && e.moveSegments.length > 0)
}

// movesOnly: 最後のイベント(upToDate・upToOrderIndex ちょうどのもの)は、線や駅の移動だけを適用する
// (再生時の「移動してからアニメーション」の、移動が終わった時点の状態)
const isPartial = (e: RailwayEvent, upToDate: string | undefined, upToOrderIndex: number | undefined, movesOnly: boolean) =>
  movesOnly && e.date === upToDate && e.orderIndex === upToOrderIndex

// イベントを順に適用して、路線ごとの駅の並びと(withGeo のとき)駅間の形を求める
// lines: 同じ路線の線どうし(分かれた区間・離れた区間)を見分けるために使う。
// noMergeLast: 最後のイベントでつながった同じ路線の線を、まだ1本にまとめない(再生中、アニメーションが終わるまでの状態)
function fold(
  stations: Station[], events: RailwayEvent[],
  upToDate: string | undefined, upToOrderIndex: number | undefined, withGeo: boolean, movesOnly = false,
  lines: Line[] = [], noMergeLast = false,
) {
  const filtered = sortEvents(events.filter(e => inRange(e, upToDate, upToOrderIndex)))
  // 同じ駅として扱う駅(乗換駅は路線ごとに別の駅)
  const keyOf = makeGroupKey(stations)
  // 線 → 大元の路線(分かれた区間・離れた区間は、元の路線と同じ路線)
  const roots = new Map<string, string>(lines.flatMap(l => (l.parentLineId ? [[l.id, l.parentLineId] as [string, string]] : [])))
  const rootOf = (lineId: string) => roots.get(lineId) ?? lineId
  // 1本にまとめられて無くなった線・駅 → まとめた先(あとのイベントが古い ID を指していても追えるようにする)
  const lineAlias = new Map<string, string>()
  const stationAlias = new Map<string, string>()
  // 路線記号(「線ID|start」「線ID|end」)の表示・非表示と位置。線が分かれる・つながるときは、端に付いて移る
  const bShown = new Map<string, boolean>()
  const bOff = new Map<string, { dx: number; dy: number }>()
  const moveBadge = (from: string, to: string) => {
    for (const m of [bShown, bOff] as Map<string, unknown>[]) {
      if (m.has(from)) m.set(to, m.get(from)); else m.delete(to)
      m.delete(from)
    }
  }
  const dropBadge = (key: string) => { bShown.delete(key); bOff.delete(key) }

  const activeLinesMap = new Map<string, string[]>()
  // 路線 → 駅間の形。廃止された路線・区間の形も残しておく(消去アニメーションで使う)
  const segs = new Map<string, LineSegmentGeometry[]>()
  // 路線 → 路線タイプの上書き(線の途中の点を端にした「路線タイプ変更」)
  const restyles = new Map<string, LineRestyle[]>()
  // 駅の位置(イベントで動かした駅は、その時点の位置)
  const pos = new Map<string, { x: number; y: number }>(stations.map(s => [s.id, { x: s.x, y: s.y }]))
  const posOf = (id: string) => pos.get(id)
  const getSegs = (lineId: string) => segs.get(lineId) ?? []
  const setSeg = (lineId: string, seg: LineSegmentGeometry) => {
    segs.set(lineId, [
      ...getSegs(lineId).filter(s => !(s.fromStationId === seg.fromStationId && s.toStationId === seg.toStationId)),
      seg,
    ])
  }

  // 路線の途中に駅を開業する
  const openStation = (lineId: string, stationId: string, afterStationId: string | null) => {
    const list = activeLinesMap.get(lineId)
    if (!list || list.includes(stationId)) return
    if (afterStationId === null) {
      list.unshift(stationId)
    } else {
      const idx = list.indexOf(afterStationId)
      if (idx === -1) return
      list.splice(idx + 1, 0, stationId)
    }
    if (withGeo) {
      // 既定では、線の形はそのままで、新しい駅が元の線の上に乗る(中間点は駅の手前・先に振り分ける)
      const idx = list.indexOf(stationId)
      const prev = list[idx - 1], next = list[idx + 1]
      const p = posOf(stationId)
      if (idx > 0 && next && p) {
        segs.set(lineId, splitSegment(getSegs(lineId), prev, next, stationId, p, posOf))
      }
    }
  }

  // 駅を廃止する(lineIds を省略すると、すべての路線から外す)。
  // 乗換駅は路線ごとに別の駅なので、同じ駅として扱う駅もまとめて外す
  const closeStation = (stationId: string, lineIds?: string[]) => {
    const key = keyOf(stationId)
    for (const lineId of lineIds ?? [...activeLinesMap.keys()]) {
      const list = activeLinesMap.get(lineId)
      if (!list) continue
      for (const sid of [...new Set(list.filter(id => id === stationId || keyOf(id) === key))]) removeFrom(lineId, list, sid)
    }
  }
  const removeFrom = (lineId: string, list: string[], stationId: string) => {
    {
      const idx = list.indexOf(stationId)
      if (idx === -1) return
      // 既定では、両隣の駅間の形をつないで1つの駅間にする(駅の跡に通過点を残し、線の形は保つ)
      if (withGeo) {
        const old = getSegs(lineId)
        segs.set(lineId, [
          ...mergeSegments(old, list, stationId, posOf(stationId)),
          // 廃止された駅の前後の駅間の形も残しておく(廃止前の路線を描く画面で使う)
          ...old.filter(s =>
            (s.fromStationId === list[idx - 1] && s.toStationId === stationId)
            || (s.fromStationId === stationId && s.toStationId === list[idx + 1])),
        ])
      }
      list.splice(idx, 1)
    }
  }

  // 路線の区間 list[i]〜list[j] を外す。手前(head)と先(tail)のうち、駅が1つしか残らない側は路線として残らない
  const removeSection = (lineId: string, list: string[], i: number, j: number, tailLineId?: string) => {
    const head = list.slice(0, i + 1)
    const tail = list.slice(j)
    if (head.length >= 2) {
      activeLinesMap.set(lineId, head)
      if (tail.length >= 2 && tailLineId) {
        activeLinesMap.set(tailLineId, tail)
        if (!roots.has(tailLineId)) roots.set(tailLineId, rootOf(lineId))
        // 元の路線の終点側の端は、後ろ側の線の端になる
        moveBadge(`${lineId}|end`, `${tailLineId}|end`)
        // 後ろ側の路線は、元の路線の形を引き継ぐ
        if (withGeo) {
          segs.set(tailLineId, [...getSegs(lineId)])
          restyles.set(tailLineId, [...(restyles.get(lineId) ?? [])])
        }
      }
    } else if (tail.length >= 2) {
      activeLinesMap.set(lineId, tail)
    } else {
      activeLinesMap.delete(lineId)
    }
  }

  // 別の路線の区間を置き換える(塗り替える): 元の路線から区間を外し、その形を控えておく。
  // 戻り値は、置き換える側の路線の駅 ID に直した駅間の形(元の路線の向きの並び)
  let carried: { from: string; at: string }[] = []
  const carryBadges = (lineId: string) => {
    const list = activeLinesMap.get(lineId)
    for (const c of carried) {
      if (!bShown.has(c.from) && !bOff.has(c.from)) continue
      if (list && list[0] === c.at) moveBadge(c.from, `${lineId}|start`)
      else if (list && list[list.length - 1] === c.at) moveBadge(c.from, `${lineId}|end`)
    }
    carried = []
  }
  const takeSections = (takeovers: Takeover[] | undefined): { as: [string, string]; chain: LineSegmentGeometry[] }[] => {
    const out: { as: [string, string]; chain: LineSegmentGeometry[] }[] = []
    for (const t of takeovers ?? []) {
      let list = activeLinesMap.get(t.lineId)
      if (!list) continue
      // 環状線の、継ぎ目をまたぐ側の区間: 並びを回して、区間がひと続きになるようにしてから外す
      if (t.wrap && isLoop(list)) {
        list = rotateForWrap(list, t.fromStationId, t.toStationId)
        activeLinesMap.set(t.lineId, list)
      }
      let i = list.indexOf(t.fromStationId), j = list.indexOf(t.toStationId)
      if (i === -1 || j === -1 || i === j) continue
      let as = t.as
      if (i > j) { [i, j] = [j, i]; as = [as[1], as[0]] }
      // 区間が元の路線の端まで届いているなら、その端の路線記号は、置き換えた側の路線の端へ移す
      if (i === 0) carried.push({ from: `${t.lineId}|start`, at: as[0] })
      if (j === list.length - 1) carried.push({ from: `${t.lineId}|end`, at: as[1] })
      if (withGeo) {
        const section = list.slice(i, j + 1)
        const mapped = [as[0], ...section.slice(1, -1), as[1]]
        const old = getSegs(t.lineId)
        // 曲線の形は隣の駅間によって変わるので、区間の境目の向きを控えて、置き換えの前後で形が変わらないようにする
        const geo = { lineId: t.lineId, segments: old }
        const tan = (k: number) => segmentTangents(list, pos, geo, k)
        const chain = section.slice(0, -1).map((a, k): LineSegmentGeometry => {
          const seg = old.find(s => s.fromStationId === a && s.toStationId === section[k + 1])
          return { ...seg, waypoints: seg?.waypoints ?? [], lineId: undefined, fromStationId: mapped[k], toStationId: mapped[k + 1] }
        })
        chain[0] = { ...chain[0], fromTangent: tan(i).from }
        chain[chain.length - 1] = { ...chain[chain.length - 1], toTangent: tan(j - 1).to }
        // 元の路線に残る、区間の手前・先の駅間
        const keep = (k: number, side: 'from' | 'to') => {
          if (k < 0 || k > list.length - 2) return
          const v = tan(k)[side]
          if (!v) return
          const seg = getSegs(t.lineId).find(s => s.fromStationId === list[k] && s.toStationId === list[k + 1])
            ?? { fromStationId: list[k], toStationId: list[k + 1], waypoints: [] }
          setSeg(t.lineId, { ...seg, ...(side === 'to' ? { toTangent: v } : { fromTangent: v }) })
        }
        keep(i - 1, 'to'); keep(j, 'from')
        // 環状線: 残る2本は継ぎ目の駅でつながって1本になる。継ぎ目の向きも控える
        if (isLoop(list) && i > 0 && j < list.length - 1) { keep(list.length - 2, 'to'); keep(0, 'from') }
        out.push({ as, chain })
      }
      removeSection(t.lineId, list, i, j, t.tailLineId)
    }
    return out
  }
  // 控えておいた形を、置き換えた側の路線に写す(路線の並びが元の路線と逆向きなら、形も逆向きにする)
  const copySections = (lineId: string, taken: { as: [string, string]; chain: LineSegmentGeometry[] }[]) => {
    const list = activeLinesMap.get(lineId)
    if (!list) return
    for (const { as, chain } of taken) {
      const p = list.lastIndexOf(as[0]), q = list.lastIndexOf(as[1])
      for (const seg of p > q ? reverseChain(chain) : chain) setSeg(lineId, seg)
    }
  }

  // 同じ路線の線どうしが端でつながっていたら、1本の線にまとめる。
  // つながっている = 端の駅が同じ駅、または同じ座標にある乗換駅どうし(この場合、駅も1つにまとめる)。
  // 残す側は、このイベントの前からあった線(existed)。その中では、このイベントの線(prefer)を優先する
  const sameNode = (a: string, b: string) => {
    if (a === b) return true
    if (keyOf(a) !== keyOf(b)) return false
    const pa = pos.get(a), pb = pos.get(b)
    return !!pa && !!pb && pa.x === pb.x && pa.y === pb.y
  }
  // dry = true: 実際にはまとめず、まとめることになる線と、つながる端だけを返す
  const mergePieces = (existed: Set<string>, prefer: string | undefined, dry = false) => {
    const map = dry ? new Map([...activeLinesMap].map(([k, v]) => [k, [...v]])) : activeLinesMap
    const found: { lineIds: [string, string]; junctions: [string, string] }[] = []
    for (let guard = 0; guard < 100; guard++) {
      const all = [...map.keys()]
      const rank = (id: string) => (existed.has(id) ? (id === prefer ? 0 : 1) : 2)
      const ids = all.map((id, i) => ({ id, i })).sort((a, b) => rank(a.id) - rank(b.id) || a.i - b.i).map(x => x.id)
      let done = false
      outer: for (const pId of ids) {
        for (const qId of ids) {
          if (pId === qId || rootOf(pId) !== rootOf(qId)) continue
          const p = map.get(pId)!, q = map.get(qId)!
          if (p.length < 2 || q.length < 2) continue
          const pS = p[0], pE = p[p.length - 1], qS = q[0], qE = q[q.length - 1]
          // 両方の端でつながる(輪になる)場合は、まとめない
          let joined: string[], dropped: string, kept: string, reversed: boolean
          if (sameNode(pE, qS) && !sameNode(pS, qE)) { joined = [...p, ...q.slice(1)]; dropped = qS; kept = pE; reversed = false }
          else if (sameNode(pE, qE) && !sameNode(pS, qS)) { joined = [...p, ...[...q].reverse().slice(1)]; dropped = qE; kept = pE; reversed = true }
          else if (sameNode(pS, qE) && !sameNode(pE, qS)) { joined = [...q.slice(0, -1), ...p]; dropped = qE; kept = pS; reversed = false }
          else if (sameNode(pS, qS) && !sameNode(pE, qE)) { joined = [...[...q].reverse().slice(0, -1), ...p]; dropped = qS; kept = pS; reversed = true }
          else continue
          if (new Set(joined).size !== joined.length) continue
          // つながる端(p 側, q 側)と、q の反対側の端
          const pEnd = kept === pE ? 'end' : 'start'
          const qEnd = dropped === qS ? 'start' : 'end', qFar = qEnd === 'start' ? 'end' : 'start'
          found.push({ lineIds: [pId, qId], junctions: [`${pId}|${pEnd}`, `${qId}|${qEnd}`] })
          if (dry) { map.set(pId, joined); map.delete(qId); done = true; break outer }
          // 路線記号: q の反対側の端が、まとめた線の端になる。q の端に指定が無ければ、p の端の指定をそのまま使う
          // (延伸と同じく、記号は新しい端へ移る)
          if (bShown.has(`${qId}|${qFar}`) || bOff.has(`${qId}|${qFar}`)) moveBadge(`${qId}|${qFar}`, `${pId}|${pEnd}`)
          dropBadge(`${qId}|${qEnd}`)
          if (withGeo) {
            const m = (id: string) => (id === dropped ? kept : id)
            const old = getSegs(qId)
            const chain = q.slice(0, -1).map((a, k): LineSegmentGeometry => {
              const seg = old.find(x => x.fromStationId === a && x.toStationId === q[k + 1])
              return { ...seg, waypoints: seg?.waypoints ?? [], lineId: undefined, fromStationId: m(a), toStationId: m(q[k + 1]) }
            })
            for (const seg of reversed ? reverseChain(chain) : chain) setSeg(pId, seg)
            // (1本の線が分かれてできた2本は、同じ指定を持っている。重ねない)
            const rs = [...new Set([...(restyles.get(pId) ?? []), ...(restyles.get(qId) ?? [])])]
            if (rs.length > 0) restyles.set(pId, rs)
          }
          activeLinesMap.set(pId, joined)
          activeLinesMap.delete(qId)
          lineAlias.set(qId, pId)
          for (const [k, v] of lineAlias) if (v === qId) lineAlias.set(k, pId)
          if (dropped !== kept) {
            stationAlias.set(dropped, kept)
            for (const [k, v] of stationAlias) if (v === dropped) stationAlias.set(k, kept)
          }
          done = true
          break outer
        }
      }
      if (!done) break
    }
    return found
  }
  // イベントが決める路線記号の表示・位置(skipLines の線の記号は除く)
  const applyBadges = (e: RailwayEvent, skipLines?: Set<string>) => {
    const skip = (key: string) => !!skipLines?.has(key.split('|')[0])
    for (const [key, shown] of Object.entries(e.badgeShown ?? {})) {
      if (skip(key)) continue
      if (shown) bShown.set(key, true); else bShown.delete(key)
    }
    for (const [key, off] of Object.entries(e.badgeOffsets ?? {})) {
      if (skip(key)) continue
      if (off.dx === 0 && off.dy === 0) bOff.delete(key); else bOff.set(key, off)
    }
  }
  // 最後のイベントのまとまり(noMergeLast のとき、まとめるのを後回しにする)
  const isLast = (e: RailwayEvent) => noMergeLast && e.date === upToDate && e.orderIndex === upToOrderIndex
  const deferred: RailwayEvent[] = []
  let existedAtLast: Set<string> | null = null
  // まとめられて無くなった線・駅を指しているイベントを、まとめた先を指すように読み替える
  const SKIP_KEYS = new Set(['id', 'label', 'date', 'type', 'tailLineId', 'stationIds', 'labelOffsets', 'badgeOffsets', 'badgeShown', 'stationMoves'])
  const remap = <T,>(v: T, key?: string): T => {
    if (typeof v === 'string') {
      if (lineAlias.has(v) && !activeLinesMap.has(v)) return lineAlias.get(v) as unknown as T
      if (stationAlias.has(v)) return stationAlias.get(v) as unknown as T
      return v
    }
    if (Array.isArray(v)) return v.map(x => remap(x, key)) as unknown as T
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, x] of Object.entries(v)) out[k] = SKIP_KEYS.has(k) ? x : remap(x, k)
      return out as T
    }
    return v
  }

  for (const original of filtered) {
    const event = lineAlias.size > 0 || stationAlias.size > 0 ? remap(original) : original
    const existed = new Set(activeLinesMap.keys())
    if (isLast(original) && !existedAtLast) existedAtLast = existed
    // 線や駅の移動(イベント本体より先に起こる)
    for (const [sid, p] of Object.entries(event.stationMoves ?? {})) pos.set(sid, p)
    if (withGeo && event.moveSegments) {
      // 路線タイプ変更: 変更する区間の路線タイプは、本体(塗り替えのアニメーション)で変わる。
      // 移動では形だけを変え、路線タイプは元のままにする(移動の時点で、変更後の見た目にしない)
      const restyled = new Set<string>()
      if (event.type === 'line_style_change' && !event.fromPoint && !event.toPoint) {
        const list = activeLinesMap.get(event.lineId) ?? []
        for (const k of sectionOf(list, event)?.segs ?? []) restyled.add(`${list[k]}|${list[k + 1]}`)
      }
      for (const seg of event.moveSegments) {
        const lineId = seg.lineId ?? ownLineId(event)
        if (!lineId) continue
        if (lineId === ownLineId(event) && restyled.has(`${seg.fromStationId}|${seg.toStationId}`)) {
          const cur = getSegs(lineId).find(s => s.fromStationId === seg.fromStationId && s.toStationId === seg.toStationId)
          const ws = cur?.waypoints ?? []
          const same = ws.length === seg.waypoints.length
          setSeg(lineId, {
            ...seg, lineId: undefined, style: cur?.style,
            waypoints: seg.waypoints.map((w, k) => ({ ...w, style: same ? ws[k].style : undefined })),
          })
        } else setSeg(lineId, { ...seg, lineId: undefined })
      }
    }
    if (isPartial(event, upToDate, upToOrderIndex, movesOnly)) continue

    switch (event.type) {
      case 'line_open': {
        const taken = takeSections(event.takeovers)
        activeLinesMap.set(event.lineId, [...event.stationIds])
        if (withGeo) { segs.set(event.lineId, []); restyles.delete(event.lineId); copySections(event.lineId, taken) }
        carryBadges(event.lineId)
        break
      }

      case 'line_repaint': {
        const taken = takeSections(event.takeovers)
        const list = activeLinesMap.get(event.lineId)
        if (list && event.direction) {
          if (event.direction === 'end') list.push(...event.stationIds)
          else list.unshift(...event.stationIds)
        } else {
          activeLinesMap.set(event.lineId, [...event.stationIds])
          if (withGeo) { segs.set(event.lineId, []); restyles.delete(event.lineId) }
        }
        if (withGeo) copySections(event.lineId, taken)
        carryBadges(event.lineId)
        break
      }

      case 'station_open':
        // 同時に開業する駅を、順に入れる
        for (const it of stationOpenItems(event)) openStation(it.lineId, it.stationId, it.afterStationId)
        break

      case 'line_extend': {
        const taken = takeSections(event.takeovers)
        const list = activeLinesMap.get(event.lineId)
        if (list) {
          if (event.direction === 'end') {
            list.push(...event.stationIds)
          } else {
            list.unshift(...event.stationIds)
          }
          if (withGeo) copySections(event.lineId, taken)
        }
        carryBadges(event.lineId)
        break
      }

      case 'line_close':
        activeLinesMap.delete(event.lineId)
        break

      case 'station_close':
        closeStation(event.stationId, event.lineIds)
        break

      case 'section_close': {
        const list = activeLinesMap.get(event.lineId)
        if (!list) break
        let i = list.indexOf(event.fromStationId)
        let j = list.indexOf(event.toStationId)
        if (i === -1 || j === -1 || i === j) break
        if (i > j) [i, j] = [j, i]
        const wrapClose = !!event.wrap && isLoop(list)
        // 線の途中の点で路線タイプを分けている路線: 残る側の形が変わると点が線から外れるので、
        // 廃止区間との境目の向きを控えて、残る側の形を変えない
        if (withGeo && (restyles.get(event.lineId)?.length ?? 0) > 0) {
          const old = getSegs(event.lineId)
          const geo = { lineId: event.lineId, segments: old }
          const keep = (k: number, side: 'from' | 'to') => {
            if (k < 0 || k > list.length - 2) return
            const v = segmentTangents(list, pos, geo, k)[side]
            if (!v) return
            const seg = getSegs(event.lineId).find(x => x.fromStationId === list[k] && x.toStationId === list[k + 1])
              ?? { fromStationId: list[k], toStationId: list[k + 1], waypoints: [] }
            setSeg(event.lineId, { ...seg, ...(side === 'to' ? { toTangent: v } : { fromTangent: v }) })
          }
          if (wrapClose) { keep(i, 'from'); keep(j - 1, 'to') }
          else {
            keep(i - 1, 'to'); keep(j, 'from')
            // 環状線: 残る2本は継ぎ目の駅でつながって1本になる。継ぎ目の向きも控える
            if (isLoop(list)) { keep(list.length - 2, 'to'); keep(0, 'from') }
          }
        }
        // 環状線の、継ぎ目をまたぐ側を廃止: 2駅の間だけが、1本の線として残る
        if (wrapClose) activeLinesMap.set(event.lineId, list.slice(i, j + 1))
        else removeSection(event.lineId, list, i, j, event.tailLineId)
        break
      }

      case 'section_replace': {
        activeLinesMap.delete(event.oldLineId)
        for (const { lineId, stationIds } of event.newLines) {
          activeLinesMap.set(lineId, [...stationIds])
          // 新しい路線は、元の路線の形を引き継ぐ
          if (withGeo && lineId !== event.oldLineId) {
            for (const seg of getSegs(event.oldLineId)) setSeg(lineId, seg)
            restyles.set(lineId, [...(restyles.get(event.oldLineId) ?? [])])
          }
        }
        break
      }

      case 'line_style_change': {
        if (!withGeo) break
        const list = activeLinesMap.get(event.lineId)
        if (!list) break
        // 区間(環状線では、どちら周りかも含めて決める)
        const sec = sectionOf(list, event)
        if (!sec) break
        const prevRestyles = restyles.get(event.lineId) ?? []
        const pa = event.fromPoint ?? posOf(event.fromStationId), pb = event.toPoint ?? posOf(event.toStationId)
        if (event.fromPoint || event.toPoint || prevRestyles.length > 0) {
          // 線の途中の点が端: 線の形(駅間の設定)には触れず、2点の間の見た目だけを上書きする。
          // (すでに上書きがある路線では、駅から駅への変更も上書きとして重ねて、新しい変更が上に来るようにする)
          if (pa && pb) {
            // 継ぎ目をまたぐ側: 区間の中の駅の位置も控える(あとで線が切れて並びが変わっても、どちら側かが分かるように)
            // (端が線の途中の点なら、stations にその端は入っていない。端が駅のときだけ、その駅を除く)
            const inner = !sec.wrap ? [] : sec.stations.filter(id =>
              !(id === event.fromStationId && !event.fromPoint) && !(id === event.toStationId && !event.toPoint))
            const pv = inner.length > 0 ? posOf(inner[Math.floor(inner.length / 2)]) : undefined
            restyles.set(event.lineId, [...prevRestyles,
              { a: { x: pa.x, y: pa.y }, b: { x: pb.x, y: pb.y }, style: event.style,
                ...(sec.wrap ? { wrap: true } : {}), ...(pv ? { via: { x: pv.x, y: pv.y } } : {}) }])
          }
        }
        if (event.fromPoint || event.toPoint) break
        for (const k of sec.segs) {
          const cur = getSegs(event.lineId).find(s => s.fromStationId === list[k] && s.toStationId === list[k + 1])
          setSeg(event.lineId, {
            ...cur,
            fromStationId: list[k], toStationId: list[k + 1],
            // 区間の途中での切り替えは無くし、区間全体を新しいタイプにする
            waypoints: (cur?.waypoints ?? []).map(w => (w.style ? { ...w, style: undefined } : w)),
            style: event.style,
          })
        }
        break
      }

      case 'station_change':
        break
    }

    // 路線のイベントと同時に行う駅の開業・廃止(その路線の中だけ)
    if (isLineEvent(event) && event.stationOps) {
      for (const o of eventOpens(event)) openStation(o.lineId, o.stationId, o.afterStationId)
      for (const c of eventCloses(event)) closeStation(c.stationId, c.lineIds)
    }

    // このイベントで定義された駅間の形(既定の形より優先する)
    if (withGeo && event.segments) {
      const own = ownLineId(event)
      for (const seg of event.segments) {
        const lineId = seg.lineId ?? own
        if (lineId) setSeg(lineId, seg)
      }
    }

    // 同じ路線の線どうしがつながったら、1本にまとめる。路線記号の指定は、まとめたあとの線に対するもの
    if (isLast(original)) deferred.push(event)
    else { mergePieces(existed, ownLineId(event)); applyBadges(event) }
  }
  if (deferred.length > 0) {
    // まとめるのを後回しにした状態: このあとつながる線の路線記号は、まだ変えない。つながる端の記号は消しておく
    const pending = mergePieces(existedAtLast ?? new Set(), ownLineId(deferred[0]), true)
    const affected = new Set(pending.flatMap(m => m.lineIds))
    for (const e of deferred) applyBadges(e, affected)
    for (const m of pending) for (const key of m.junctions) dropBadge(key)
  }

  return { activeLinesMap, segs, restyles, bShown, bOff, lineAlias }
}

// その時点での路線名・路線記号・路線色を反映した路線の一覧を返す(「路線名の変更」を適用する)。
// 分かれた区間の路線(parentLineId を持つ路線)にも、元の路線と同じ変更がかかる
export function linesAt(
  lines: Line[],
  events: RailwayEvent[],
  upToDate?: string,
  upToOrderIndex?: number,
  movesOnly = false,
): Line[] {
  const renames = sortEvents(events.filter(e => e.type === 'line_rename' && inRange(e, upToDate, upToOrderIndex)))
  if (renames.length === 0) return lines
  const rootOf = (id: string) => lines.find(l => l.id === id)?.parentLineId ?? id
  const changed = new Map<string, Partial<Line>>()
  for (const e of renames) {
    if (e.type !== 'line_rename' || isPartial(e, upToDate, upToOrderIndex, movesOnly)) continue
    const root = rootOf(e.lineId)
    changed.set(root, {
      ...changed.get(root),
      ...(e.name !== undefined ? { name: e.name } : {}),
      ...(e.badge !== undefined ? { badge: e.badge || undefined } : {}),
      ...(e.color !== undefined ? { color: e.color } : {}),
    })
  }
  return lines.map(l => { const c = changed.get(rootOf(l.id)); return c ? { ...l, ...c } : l })
}

// その時点での路線記号の表示(「線ID|start」「線ID|end」→ true。無い端は非表示)と、位置(既定の位置からのずらし量)。
// 線が分かれる・つながるときは、記号は端に付いて移る
export function badgesAt(
  data: Pick<RailwayData, 'stations' | 'events'> & { lines?: Line[] },
  upToDate?: string,
  upToOrderIndex?: number,
  movesOnly = false,
  noMergeLast = false,
): { shown: Record<string, boolean>; offsets: Record<string, { dx: number; dy: number }> } {
  const { bShown, bOff } = fold(data.stations, data.events, upToDate, upToOrderIndex, false, movesOnly, data.lines, noMergeLast)
  return { shown: Object.fromEntries(bShown), offsets: Object.fromEntries(bOff) }
}

// upToDate: YYYY-MM-DD inclusive
// upToOrderIndex: same-date events with orderIndex > this value are excluded (undefined = include all)
// stations: 同じ駅として扱う駅(乗換駅)をまとめて廃止するために使う(位置は使わない)
export function computeMapState(
  stations: Station[],
  lines: Line[],
  events: RailwayEvent[],
  upToDate: string,
  upToOrderIndex?: number,
  movesOnly = false,
  noMergeLast = false,
): MapState {
  const lineMap = new Map(linesAt(lines, events, upToDate, upToOrderIndex, movesOnly).map(l => [l.id, l]))
  const { activeLinesMap, lineAlias } = fold(stations, events, upToDate, upToOrderIndex, false, movesOnly, lines, noMergeLast)

  const activeStationIds = new Set<string>()
  activeLinesMap.forEach(stationIds => stationIds.forEach(id => activeStationIds.add(id)))

  const activeLines: ActiveLine[] = []
  activeLinesMap.forEach((stationIds, lineId) => {
    const line = lineMap.get(lineId)
    if (line) activeLines.push({ line, stationIds })
  })

  return { activeLines, activeStationIds, ...(lineAlias.size > 0 ? { lineAlias: Object.fromEntries(lineAlias) } : {}) }
}

// その時点での路線の形(駅間ごとの中間点・路線タイプ)を、イベントから求める。
// 形と路線タイプは、その駅間ができたイベント(と、路線タイプ変更イベント)が決める。
// 廃止済みの路線・区間の形も残る。upToDate を省略すると、すべてのイベントを適用した形になる。
// アニメーションの向きなど路線ごとの設定は data.geometries のものをそのまま載せる
export function geometriesAt(
  data: Pick<RailwayData, 'stations' | 'events' | 'geometries'> & { lines?: Line[] },
  upToDate?: string,
  upToOrderIndex?: number,
  movesOnly = false,
  noMergeLast = false,
): LineGeometry[] {
  const { segs, restyles } = fold(data.stations, data.events, upToDate, upToOrderIndex, true, movesOnly, data.lines, noMergeLast)
  const rs = (lineId: string) => { const r = restyles.get(lineId); return r && r.length > 0 ? { restyles: r } : {} }
  const out: LineGeometry[] = []
  const seen = new Set<string>()
  for (const g of data.geometries) {
    seen.add(g.lineId)
    out.push({ ...g, segments: segs.get(g.lineId) ?? [], ...rs(g.lineId) })
  }
  for (const [lineId, segments] of segs) {
    if (!seen.has(lineId)) out.push({ lineId, segments, ...rs(lineId) })
  }
  return out
}

// その時点での駅名・駅の状態・駅の位置を反映した駅の一覧を返す(「駅の変更」や、駅の移動を適用する)。
// upToDate を省略すると、すべての変更を適用した最新の状態になる。
// upToOrderIndex・movesOnly の意味は computeMapState と同じ
export function stationsAt(
  stations: Station[],
  events: RailwayEvent[],
  upToDate?: string,
  upToOrderIndex?: number,
  movesOnly = false,
): Station[] {
  // 同じ駅として扱う駅は、大元の駅の駅名を引き継ぐ(独自の駅名を持つ駅を除く)
  stations = syncLinkedNames(stations)
  const changes = sortEvents(events.filter(e => inRange(e, upToDate, upToOrderIndex)))
  if (changes.length === 0) return stations
  // 同じ駅として扱う駅(座標違いの乗換駅)は、まとめて変更する
  const keyOf = makeGroupKey(stations)
  // 独自の駅名を持つ駅は、駅名とその位置を自分だけで持つ
  const own = new Set(stations.filter(s => s.ownName).map(s => s.id))
  const nameKey = (sid: string) => (own.has(sid) ? `own:${sid}` : keyOf(sid))
  const names = new Map<string, { name: string; reading?: string }>()
  const suspended = new Map<string, boolean>()
  const offsets = new Map<string, { dx: number; dy: number }>()   // 駅名ラベルの位置(駅ごと)
  // 同じ駅として扱う駅のまとまりで、最後に決めた駅名の位置(自分の位置を持たない駅が使う。
  // 駅名を出す駅が廃止されて、同じ乗換駅の別の駅が駅名を出すようになっても、位置が変わらない)
  const groupOffsets = new Map<string, { dx: number; dy: number }>()
  const moved = new Map<string, { x: number; y: number }>()       // イベントで動かした駅の位置
  const parts = new Map<string, string>()                         // 乗換駅の中のまとまり(駅ごと)
  for (const e of changes) {
    // 移動だけを適用する段階では、このイベントで駅名が変わる駅の駅名の位置は、まだ変えない
    // (古い駅名は元の位置のまま消し、新しい駅名を新しい位置に出す)
    const held = isPartial(e, upToDate, upToOrderIndex, movesOnly)
      ? new Set(eventChanges(e).filter(c => c.newName !== undefined).map(c => nameKey(c.stationId))) : null
    for (const [sid, off] of Object.entries(e.labelOffsets ?? {})) {
      if (held?.has(nameKey(sid))) continue
      offsets.set(sid, off)
      if (!own.has(sid)) groupOffsets.set(keyOf(sid), off)
    }
    for (const [sid, p] of Object.entries(e.stationMoves ?? {})) moved.set(sid, p)
    if (isPartial(e, upToDate, upToOrderIndex, movesOnly)) continue
    if (e.type === 'line_open' || e.type === 'line_extend') {
      // 休止駅として開業する駅(その路線の駅に含まれるものだけ)
      for (const sid of e.suspendedStationIds ?? []) if (e.stationIds.includes(sid)) suspended.set(keyOf(sid), true)
    }
    // 休止駅として開業する駅(駅開業イベント、路線のイベントに付けた駅の開業)
    for (const o of eventOpens(e)) if (o.suspended) suspended.set(keyOf(o.stationId), true)
    // 駅名・状態の変更(駅の変更イベント、路線のイベントに付けた駅の変更)
    for (const c of eventChanges(e)) {
      const key = keyOf(c.stationId)
      if (c.newName !== undefined) names.set(nameKey(c.stationId), { name: c.newName, reading: c.newReading })
      if (c.newState) suspended.set(key, c.newState === 'suspended')
      for (const [sid, part] of Object.entries(c.newParts ?? {})) parts.set(sid, part)
    }
  }
  return stations.map(s => {
    const key = keyOf(s.id)
    const r = names.get(nameKey(s.id))
    const sus = suspended.get(key)
    const off = offsets.get(s.id) ?? (own.has(s.id) ? undefined : groupOffsets.get(key))
    const at = moved.get(s.id)
    const part = parts.get(s.id)
    if (!r && sus === undefined && !off && !at && part === undefined) return s
    return {
      ...s,
      ...(at ? { x: at.x, y: at.y } : {}),
      ...(r ? { name: r.name, reading: r.reading } : {}),
      ...(sus === undefined ? {} : { suspended: sus || undefined }),
      ...(off ? { labelOffset: off.dx === 0 && off.dy === 0 ? undefined : off } : {}),
      ...(part === undefined ? {} : { transferPart: part }),
    }
  })
}

export function getEventsForYear(events: RailwayEvent[], year: number): RailwayEvent[] {
  return sortEvents(events.filter(e => e.date.slice(0, 4) === String(year)))
}

// 編集画面の既定表示用: 廃止済みも含め、これまでに存在したすべての路線を、
// それぞれ駅数が最も多かった時点の形で返す(同数なら新しい方)
export function computeFullMapState(lines: Line[], events: RailwayEvent[], stations: Station[] = []): MapState {
  const longest = new Map<string, string[]>()
  const seen = new Set<string>()
  const rootOf = (lineId: string) => lines.find(l => l.id === lineId)?.parentLineId ?? lineId
  const pair = (a: string, b: string) => `${a}|${b}`
  // 別の路線に置き換えられた(塗り替えられた)駅間。元の路線(分かれた残り側も含む)ごと
  const taken = new Map<string, Set<string>>()
  for (const e of sortEvents(events)) {
    if (e.type === 'line_open' || e.type === 'line_extend' || e.type === 'line_repaint') {
      const before = e.takeovers?.length ? computeMapState(stations, lines, events, e.date, e.orderIndex - 1) : null
      for (const t of e.takeovers ?? []) {
        const ids0 = before?.activeLines.find(al => al.line.id === t.lineId)?.stationIds
        const ids = ids0 && t.wrap ? rotateForWrap(ids0, t.fromStationId, t.toStationId) : ids0
        const i = ids?.indexOf(t.fromStationId) ?? -1, j = ids?.indexOf(t.toStationId) ?? -1
        if (!ids || i === -1 || j === -1) continue
        const set = taken.get(rootOf(t.lineId)) ?? new Set<string>()
        for (let k = Math.min(i, j); k < Math.max(i, j); k++) set.add(pair(ids[k], ids[k + 1]))
        taken.set(rootOf(t.lineId), set)
      }
    }
    const key = `${e.date}\t${e.orderIndex}`
    if (seen.has(key)) continue
    seen.add(key)
    const state = computeMapState(stations, lines, events, e.date, e.orderIndex)
    for (const { line, stationIds } of state.activeLines) {
      const prev = longest.get(line.id)
      if (!prev || stationIds.length >= prev.length) longest.set(line.id, [...stationIds])
    }
  }
  // 置き換えられた駅間を除いた、最初のひと続きの区間(駅が2つ以上)
  const shown = (lineId: string): string[] | undefined => {
    const ids = longest.get(lineId)
    const cut = taken.get(rootOf(lineId))
    if (!ids || !cut) return ids
    let run = [ids[0]]
    for (let k = 1; k < ids.length; k++) {
      if (!cut.has(pair(ids[k - 1], ids[k]))) { run.push(ids[k]); continue }
      if (run.length >= 2) return run
      run = [ids[k]]
    }
    return run.length >= 2 ? run : undefined
  }
  const activeLines: ActiveLine[] = []
  const activeStationIds = new Set<string>()
  const shownPairs = new Map<string, Set<string>>()   // 元の路線ごとの、表示する駅間
  // 元の路線を先に、分かれた残り側(同じ名前・色の別路線)をあとに見る
  for (const line of [...lines.filter(l => !l.parentLineId), ...lines.filter(l => l.parentLineId)]) {
    const stationIds = shown(line.id)
    if (!stationIds) continue
    const pairs = stationIds.slice(0, -1).map((a, k) => pair(a, stationIds[k + 1]))
    const had = shownPairs.get(rootOf(line.id)) ?? new Set<string>()
    // 一部廃止で分かれた残り側は、元の路線に含まれている。
    // 元の路線と重ならないもの(間を別の路線に置き換えられた先の区間、離れた区間)だけを出す
    if (line.parentLineId && pairs.some(p => had.has(p))) continue
    for (const p of pairs) had.add(p)
    shownPairs.set(rootOf(line.id), had)
    activeLines.push({ line, stationIds })
    stationIds.forEach(id => activeStationIds.add(id))
  }
  return { activeLines, activeStationIds }
}
