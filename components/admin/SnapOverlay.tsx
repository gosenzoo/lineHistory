import type { SnapResult } from '@/lib/snap'

// 吸着の on/off を切り替えるチェックボックス(地図の左下に重ねる)
export function SnapToggle({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  return (
    <label
      title="駅・曲がり点を動かすとき、近くの駅・曲がり点と x 座標・y 座標をそろえます"
      className="absolute bottom-2 left-2 flex items-center gap-1.5 bg-slate-800/90 text-slate-200 text-xs px-2.5 py-1 rounded border border-slate-600 cursor-pointer select-none"
    >
      <input type="checkbox" checked={on} onChange={e => onChange(e.target.checked)} className="accent-blue-400" />
      座標をそろえる(吸着)
    </label>
  )
}

const FAR = 100000

// 吸着中の補助線(そろえた x・y の位置に、地図の端から端まで引く)
export function SnapGuides({ guide, scale }: { guide: SnapResult | null; scale: number }) {
  if (!guide) return null
  const props = {
    stroke: '#F472B6', strokeWidth: 0.8 * scale, strokeDasharray: `${4 * scale} ${3 * scale}`,
    style: { pointerEvents: 'none' as const },
  }
  return (
    <>
      {guide.guideX !== undefined && <line x1={guide.guideX} y1={-FAR} x2={guide.guideX} y2={FAR} {...props} />}
      {guide.guideY !== undefined && <line x1={-FAR} y1={guide.guideY} x2={FAR} y2={guide.guideY} {...props} />}
    </>
  )
}
