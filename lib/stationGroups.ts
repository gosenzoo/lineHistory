// 駅のまとまり(同じ駅として扱う駅どうし)と、乗換駅アイコンの形

interface StationLike { id: string; x: number; y: number; linkedTo?: string; ownName?: boolean; transferLook?: 'link' }
interface ActiveLineLike { line: { id?: string; parentLineId?: string; color: string }; stationIds: string[] }

// 駅 id → まとまりの代表 id(linkedTo をたどった先)。相手が無くなっていれば自分自身
export function makeGroupKey(stations: { id: string; linkedTo?: string }[]): (id: string) => string {
  const byId = new Map(stations.map(s => [s.id, s]))
  const cache = new Map<string, string>()
  return (id: string) => {
    const hit = cache.get(id)
    if (hit) return hit
    let cur = id
    const seen = new Set<string>()
    while (!seen.has(cur)) {
      seen.add(cur)
      const next = byId.get(cur)?.linkedTo
      if (!next || !byId.has(next)) break
      cur = next
    }
    cache.set(id, cur)
    return cur
  }
}

// 同じ駅として扱う駅の駅名を、結んだ先の大元の駅(最初にできた駅)にそろえる。独自の駅名を持つ駅(ownName)はそのまま
export function syncLinkedNames<T extends { id: string; name: string; reading?: string; linkedTo?: string; ownName?: boolean }>(stations: T[]): T[] {
  if (!stations.some(s => s.linkedTo)) return stations
  const keyOf = makeGroupKey(stations)
  const byId = new Map(stations.map(s => [s.id, s]))
  let changed = false
  const out = stations.map(s => {
    if (!s.linkedTo || s.ownName) return s
    const root = byId.get(keyOf(s.id))
    if (!root || root.id === s.id || (root.name === s.name && root.reading === s.reading)) return s
    changed = true
    return { ...s, name: root.name, reading: root.reading }
  })
  return changed ? out : stations
}

// 駅のまとまり1つ(同じ駅として扱う、今ある駅の集まり)
export interface StationUnit {
  key: string              // 代表の駅 id
  memberIds: string[]      // 今、路線が通っている駅(代表が先頭)
  colors: string[]         // 通る路線の色(駅の並び順 → 路線の並び順)
  isTransfer: boolean      // 2路線以上が通る = 乗換駅
  labelStationId: string   // 駅名を出す駅(代表。代表に路線が無ければ先頭の駅)
  memberColors: string[]   // memberIds と同じ並びの、それぞれの駅の路線の色
  look: 'merged' | 'link'  // 乗換駅の見た目(1つにまとめた印 / 駅ごとの黒縁の丸を黒線で結ぶ)
  links: [string, string][] // 黒線で結ぶ駅の組(乗換駅の設定で結んだ駅どうし)
}

export function stationUnits(stations: StationLike[], activeLines: ActiveLineLike[]) {
  const keyOf = makeGroupKey(stations)
  // 駅 → 通る路線(index と色)
  // 同じ路線の線どうし(分かれた区間・離れた区間)は、1つの路線として数える(同じ駅で接していても乗換駅にしない)
  const rootIdx = new Map<string, number>()
  const linesAt = new Map<string, { idx: number; color: string }[]>()
  activeLines.forEach(({ line, stationIds }, i) => {
    const root = line.parentLineId ?? line.id
    const idx = root === undefined ? i : rootIdx.get(root) ?? i
    if (root !== undefined && !rootIdx.has(root)) rootIdx.set(root, i)
    for (const sid of new Set(stationIds)) {
      const arr = linesAt.get(sid)
      if (arr) arr.push({ idx, color: line.color }); else linesAt.set(sid, [{ idx, color: line.color }])
    }
  })

  const members = new Map<string, string[]>()
  for (const s of stations) {
    if (!linesAt.has(s.id)) continue
    const key = keyOf(s.id)
    const arr = members.get(key)
    if (arr) { if (s.id === key) arr.unshift(s.id); else arr.push(s.id) }
    else members.set(key, [s.id])
  }

  const byId = new Map(stations.map(s => [s.id, s]))
  const units: StationUnit[] = []
  const bySid = new Map<string, StationUnit>()
  for (const [key, memberIds] of members) {
    const lineIdx = new Set<number>()
    const colors: string[] = []
    for (const sid of memberIds) {
      for (const l of linesAt.get(sid) ?? []) {
        if (lineIdx.has(l.idx)) continue
        lineIdx.add(l.idx)
        colors.push(l.color)
      }
    }
    // 結んだ相手が今は無い(廃止された)場合は、その先の、今ある駅と結ぶ
    const links: [string, string][] = []
    for (const sid of memberIds) {
      let to = byId.get(sid)?.linkedTo
      const seen = new Set([sid])
      while (to && !seen.has(to) && !memberIds.includes(to)) { seen.add(to); to = byId.get(to)?.linkedTo }
      if (to && !seen.has(to)) links.push([sid, to])
    }
    const unit: StationUnit = {
      key, memberIds, colors,
      isTransfer: lineIdx.size >= 2,
      labelStationId: memberIds.includes(key) ? key : memberIds[0],
      memberColors: memberIds.map(sid => linesAt.get(sid)?.[0]?.color ?? '#334155'),
      look: memberIds.some(sid => byId.get(sid)?.transferLook === 'link') ? 'link' : 'merged',
      links,
    }
    units.push(unit)
    for (const sid of memberIds) bySid.set(sid, unit)
  }

  return {
    units,
    unitOf: (sid: string) => bySid.get(sid),
    // 乗換駅(またはその一部)か
    isTransfer: (sid: string) => bySid.get(sid)?.isTransfer ?? false,
    // この駅に駅名を出すか(まとまりの中では1駅だけ)
    // 独自の駅名を持つ駅は、それとは別に自分の駅名を出す
    showsLabel: (sid: string) => { const u = bySid.get(sid); return !u || u.labelStationId === sid || !!byId.get(sid)?.ownName },
    // この駅を通る路線の色(先頭)
    color: (sid: string): string | undefined => linesAt.get(sid)?.[0]?.color,
  }
}

// 乗換駅アイコン(角の丸い四角形)の置き方。
// 1駅ならその場所の正方形。複数の座標にまたがる場合は、それらをつないだ細長い形になる
export interface TransferShape {
  cx: number; cy: number
  halfLen: number    // 長い向きの半分の長さ
  halfWid: number    // 短い向きの半分の長さ
  angle: number      // 長い向きの角度(度)
}

export function transferShape(unit: StationUnit, stationMap: Map<string, StationLike>, r: number): TransferShape | null {
  const pts = unit.memberIds.map(id => stationMap.get(id)).filter((s): s is StationLike => !!s)
  if (pts.length === 0) return null
  if (pts.length === 1) return { cx: pts[0].x, cy: pts[0].y, halfLen: r, halfWid: r, angle: 0 }
  // いちばん離れた2駅を結ぶ向きを長い向きにする
  let a = pts[0], b = pts[1], best = -1
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      const d = Math.hypot(pts[i].x - pts[j].x, pts[i].y - pts[j].y)
      if (d > best) { best = d; a = pts[i]; b = pts[j] }
    }
  }
  const dx = b.x - a.x, dy = b.y - a.y
  const len = Math.hypot(dx, dy)
  if (len === 0) return { cx: a.x, cy: a.y, halfLen: r, halfWid: r, angle: 0 }
  // ほかの駅が線からはみ出すぶん、幅を広げる
  let off = 0
  for (const p of pts) off = Math.max(off, Math.abs((p.x - a.x) * dy - (p.y - a.y) * dx) / len)
  return {
    cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2,
    halfLen: len / 2 + r, halfWid: r + off,
    angle: Math.atan2(dy, dx) * 180 / Math.PI,
  }
}

// 原点中心の角丸四角形のパス。上辺の中央から始まり、時計回りに一周する
export function roundedRectPath(hl: number, hw: number, rad: number): string {
  const r = Math.min(rad, hl, hw)
  return [
    `M 0 ${-hw}`,
    `H ${hl - r}`, `A ${r} ${r} 0 0 1 ${hl} ${-hw + r}`,
    `V ${hw - r}`, `A ${r} ${r} 0 0 1 ${hl - r} ${hw}`,
    `H ${-hl + r}`, `A ${r} ${r} 0 0 1 ${-hl} ${hw - r}`,
    `V ${-hw + r}`, `A ${r} ${r} 0 0 1 ${-hl + r} ${-hw}`,
    'Z',
  ].join(' ')
}
