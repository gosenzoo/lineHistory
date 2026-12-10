// 路線の駅の並びの中の「区間」(路線タイプ変更の対象など)を、どこでも同じ決まりで求める。
// 環状線(並びの最初と最後が同じ駅)では、2つの端の間に2通りの区間がある:
//   wrap が無い = 並びの継ぎ目(最初 = 最後の駅)をまたがない側 / wrap = true: 継ぎ目をまたぐ側

export const isLoop = (ids: string[]) => ids.length > 2 && ids[0] === ids[ids.length - 1]

export interface SectionSpec {
  fromStationId: string
  toStationId: string
  // 端が線の途中の点の場合(fromPoint は fromStationId とその次の駅の間、toPoint は toStationId とその手前の駅の間)
  fromPoint?: unknown
  toPoint?: unknown
  wrap?: boolean
}

export interface Section {
  lo: number            // 端の位置(駅 = 並びの番号、線の途中の点 = 駅間の途中なので .5)。lo < hi
  hi: number
  wrap: boolean         // 環状線で、継ぎ目をまたぐ側
  segs: number[]        // 区間にまるごと含まれる駅間(駅間 k = 並びの k 番目と k+1 番目の間)。区間をたどる順
  touching: number[]    // 区間に一部でも含まれる駅間(端が線の途中の点なら、その点がある駅間も含む)
  stations: string[]    // 区間の中の駅(端の駅を含む)。区間をたどる順
}

export function sectionOf(ids: string[], s: SectionSpec): Section | null {
  const a = ids.indexOf(s.fromStationId)
  // 環状線の継ぎ目の駅は並びに2回ある。終点側の端が「その駅の手前の点」なら、並びの最後のほうを指す
  const b = s.toPoint ? ids.lastIndexOf(s.toStationId) : ids.indexOf(s.toStationId)
  if (a === -1 || b === -1) return null
  // 並びが逆向きになっている(あとで線がつながって向きが変わった)場合、点は反対側の駅間にある
  const fwd = a <= b
  const pa = s.fromPoint ? a + (fwd ? 0.5 : -0.5) : a
  const pb = s.toPoint ? b + (fwd ? -0.5 : 0.5) : b
  const lo = Math.min(pa, pb), hi = Math.max(pa, pb)
  // 両端が同じ駅間の途中の点: その駅間の一部だけ(環状線でまたぐ側なら、その一部を除く全部)
  if (hi - lo < 1e-9) {
    if (!s.fromPoint || !s.toPoint) return null
    const k = Math.floor(lo), m = ids.length - 1
    const run = (x: number, y: number) => { const out: number[] = []; for (let q = x; q <= y; q++) out.push(q); return out }
    if (!s.wrap || !isLoop(ids)) return { lo, hi, wrap: false, segs: [], touching: [k], stations: [] }
    return {
      lo, hi, wrap: true,
      segs: [...run(k + 1, m - 1), ...run(0, k - 1)],
      touching: [k, ...run(k + 1, m - 1), ...run(0, k - 1), k],
      stations: [...run(k + 1, m - 1), ...run(0, k)].map(q => ids[q]),
    }
  }
  const n = ids.length - 1   // 駅間の数
  const wrap = !!s.wrap && isLoop(ids)
  const range = (x: number, y: number) => { const out: number[] = []; for (let k = x; k <= y; k++) out.push(k); return out }
  if (!wrap) {
    return {
      lo, hi, wrap,
      segs: range(Math.ceil(lo), Math.floor(hi) - 1),
      touching: range(Math.floor(lo), Math.ceil(hi) - 1),
      stations: range(Math.ceil(lo), Math.floor(hi)).map(k => ids[k]),
    }
  }
  // 継ぎ目をまたぐ側: hi から並びの終わりまで、続けて並びの始めから lo まで(継ぎ目の駅は1回だけ)
  return {
    lo, hi, wrap,
    segs: [...range(Math.ceil(hi), n - 1), ...range(0, Math.floor(lo) - 1)],
    touching: [...range(Math.floor(hi), n - 1), ...range(0, Math.ceil(lo) - 1)],
    stations: [...range(Math.ceil(hi), n - 1), ...range(0, Math.floor(lo))].map(k => ids[k]),
  }
}

// 環状線で、2つの端の間の2通りの区間(wrap なし / あり)が通る駅。選択肢の説明に使う
export function loopChoices(ids: string[], s: SectionSpec): { wrap: boolean; stations: string[] }[] {
  if (!isLoop(ids)) return []
  return [false, true].flatMap(wrap => {
    const sec = sectionOf(ids, { ...s, wrap })
    return sec ? [{ wrap, stations: sec.stations }] : []
  })
}

// 環状線の並びを、区間 a〜b の「継ぎ目をまたぐ側」がひと続きになるように回す(継ぎ目を、区間の端の駅へ移す)。
// 回した並びでは、その区間は並びの先頭から続き(a・b のどちらかが先頭)、残る側はその後ろに続く。
// 線の向きと、駅間の順番は変わらない。環状線でなければ、そのまま返す
export function rotateForWrap(ids: string[], a: string, b: string): string[] {
  if (!isLoop(ids)) return ids
  const i = ids.indexOf(a), j = ids.indexOf(b)
  if (i === -1 || j === -1 || i === j) return ids
  const hi = Math.max(i, j)
  const body = ids.slice(0, -1)
  return [...body.slice(hi), ...body.slice(0, hi), body[hi]]
}
