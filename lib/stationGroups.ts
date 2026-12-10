// 駅のまとまり(同じ駅として扱う駅どうし)と、乗換駅アイコンの形

interface StationLike { id: string; x: number; y: number; linkedTo?: string; ownName?: boolean; transferPart?: string; transferLook?: 'link' }

// 乗換駅の中のまとまり(サブグループ)の名前。同じ乗換駅の中で、同じ名前の駅どうしが1つの印にまとまる。
// '' = 既定のまとまり。古いデータの「黒縁の丸 + 黒線」(transferLook)は、駅ごとに別のまとまりとして読む
export function partOf(s: { id: string; transferPart?: string; transferLook?: 'link' }): string {
  return s.transferPart ?? (s.transferLook === 'link' ? s.id : '')
}
interface ActiveLineLike { line: { id?: string; parentLineId?: string; color: string }; stationIds: string[] }

// 別の路線の駅 target と同じ乗換駅に、新しい駅 newId を作るときの、まとまりの初期値。
// 相手が既定のまとまりなら同じ既定のまとまりに、そうでなければ、その駅だけのまとまりにする
export function inheritPart(target: { id: string; transferPart?: string; transferLook?: 'link' }, newId: string): { transferPart?: string } {
  return partOf(target) === '' ? {} : { transferPart: newId }
}

// 駅 stationId と同じ乗換駅の、今ある駅(路線ごとに別)と、それぞれのまとまり。乗換駅でなければ空。
// stations はその時点の駅(stationsAt)、activeLines はその時点の路線
export function transferMembers(
  stationId: string,
  stations: { id: string; linkedTo?: string; transferPart?: string; transferLook?: 'link' }[],
  activeLines: { line: { name: string }; stationIds: string[] }[],
): { id: string; label: string; part: string }[] {
  const keyOf = makeGroupKey(stations)
  const key = keyOf(stationId)
  const out: { id: string; label: string; part: string }[] = []
  for (const s of stations) {
    if (keyOf(s.id) !== key) continue
    const al = activeLines.find(l => l.stationIds.includes(s.id))
    if (al) out.push({ id: s.id, label: al.line.name, part: partOf(s) })
  }
  return out.length >= 2 ? out : []
}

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
  // 乗換駅の中のまとまり(サブグループ)。まとまりごとに印を1つ描き、まとまりどうしを黒線で結ぶ
  parts: TransferPart[]
  links: [string, string][] // 黒線で結ぶ駅の組(別のまとまりにある、いちばん近い駅どうし)
  sig: string              // 印の見た目を決める構成(これが変わったら、印を描き直す)
}

// 乗換駅の中のまとまり1つ。2路線以上が通れば角丸の四角形、1路線だけなら黒縁の丸
export interface TransferPart {
  key: string
  memberIds: string[]
  colors: string[]         // 通る路線の色(路線ごとに1つ)
  memberColors: string[]   // memberIds と同じ並びの、それぞれの駅の路線の色
  merged: boolean          // 2路線以上が通る = 角丸の四角形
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
    // まとまり(サブグループ)に分ける
    const parts: TransferPart[] = []
    const partIdx = new Map<string, number>()   // 駅 → parts の位置
    for (const sid of memberIds) {
      const st = byId.get(sid)
      const pk = st ? partOf(st) : ''
      let part = parts.find(p => p.key === pk)
      if (!part) { part = { key: pk, memberIds: [], colors: [], memberColors: [], merged: false }; parts.push(part) }
      partIdx.set(sid, parts.indexOf(part))
      part.memberIds.push(sid)
      part.memberColors.push(linesAt.get(sid)?.[0]?.color ?? '#334155')
    }
    for (const part of parts) {
      const seen = new Set<number>()
      for (const sid of part.memberIds) {
        for (const l of linesAt.get(sid) ?? []) {
          if (seen.has(l.idx)) continue
          seen.add(l.idx)
          part.colors.push(l.color)
        }
      }
      part.merged = seen.size >= 2
    }
    // まとまりどうしを結ぶ黒線: 駅を結んだ設定(linkedTo)が別のまとまりにまたがる所に、1本ずつ引く。
    // 結んだ相手が今は無い(廃止された)場合は、その先の、今ある駅と結ぶ
    const links: [string, string][] = []
    const linked = new Set<string>()
    for (const sid of memberIds) {
      let to = byId.get(sid)?.linkedTo
      const seen = new Set([sid])
      while (to && !seen.has(to) && !memberIds.includes(to)) { seen.add(to); to = byId.get(to)?.linkedTo }
      if (!to || seen.has(to)) continue
      const pa = partIdx.get(sid) ?? 0, pb = partIdx.get(to) ?? 0
      if (pa === pb) continue
      const pair = pa < pb ? `${pa}-${pb}` : `${pb}-${pa}`
      if (linked.has(pair)) continue
      linked.add(pair)
      // 2つのまとまりの、いちばん近い駅どうしを結ぶ
      let best: [string, string] = [sid, to], bd = Infinity
      for (const a of parts[pa].memberIds) {
        for (const b of parts[pb].memberIds) {
          const sa = byId.get(a), sb = byId.get(b)
          if (!sa || !sb) continue
          const d = Math.hypot(sa.x - sb.x, sa.y - sb.y)
          if (d < bd) { bd = d; best = [a, b] }
        }
      }
      links.push(best)
    }
    const unit: StationUnit = {
      key, memberIds, colors,
      isTransfer: lineIdx.size >= 2,
      labelStationId: memberIds.includes(key) ? key : memberIds[0],
      memberColors: memberIds.map(sid => linesAt.get(sid)?.[0]?.color ?? '#334155'),
      parts, links,
      sig: parts.map(p => `${p.memberIds.join('|')}#${p.colors.join('|')}`).join('/'),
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

export function transferShape(memberIds: string[], stationMap: Map<string, { x: number; y: number }>, r: number): TransferShape | null {
  const pts = memberIds.map(id => stationMap.get(id)).filter((s): s is { x: number; y: number } => !!s)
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
  // ほかの駅が線からはみ出すぶん、はみ出した側にだけ幅を広げる(線の左右それぞれのはみ出しを測り、中心をずらす)
  let lo = 0, hi = 0
  for (const p of pts) {
    const o = ((p.x - a.x) * dy - (p.y - a.y) * dx) / len
    lo = Math.min(lo, o); hi = Math.max(hi, o)
  }
  // o が正の側は、線の向き (dx, dy) に対して (dy, -dx) の側
  const mid = (lo + hi) / 2
  return {
    cx: (a.x + b.x) / 2 + (dy / len) * mid, cy: (a.y + b.y) / 2 - (dx / len) * mid,
    halfLen: len / 2 + r, halfWid: r + (hi - lo) / 2,
    angle: Math.atan2(dy, dx) * 180 / Math.PI,
  }
}

// 角丸四角形のパス。上辺の中央から始まり、時計回りに一周する
export function roundedRectPath(s: TransferShape, rad: number): string {
  const { halfLen: hl, halfWid: hw } = s
  const r = Math.min(rad, hl, hw)
  const a = s.angle * Math.PI / 180, c = Math.cos(a), sn = Math.sin(a)
  const P = (x: number, y: number) => `${(s.cx + x * c - y * sn).toFixed(3)} ${(s.cy + x * sn + y * c).toFixed(3)}`
  const arc = (x: number, y: number) => `A ${r} ${r} 0 0 1 ${P(x, y)}`
  return [
    `M ${P(0, -hw)}`,
    `L ${P(hl - r, -hw)}`, arc(hl, -hw + r),
    `L ${P(hl, hw - r)}`, arc(hl - r, hw),
    `L ${P(-hl + r, hw)}`, arc(-hl, hw - r),
    `L ${P(-hl, -hw + r)}`, arc(-hl + r, -hw),
    'Z',
  ].join(' ')
}
