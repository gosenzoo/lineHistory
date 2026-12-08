import paramSettings from '@/paramSettings'

// アニメーション・タイミングの各種パラメータ(画面上の「設定」で編集し、ブラウザに保存する)
export type AnimParams = typeof paramSettings

export const DEFAULT_PARAMS: AnimParams = { ...paramSettings }

const STORAGE_KEY = 'railway-params-v1'

export interface ParamField {
  key: keyof AnimParams
  label: string
  help: string
  unit: string
  min: number
  max: number
  step: number
}

// 設定画面に並べる項目
export const PARAM_FIELDS: ParamField[] = [
  { key: 'drawSpeed', label: '路線が伸びる速さ', unit: '画面幅/秒', min: 0.01, max: 1, step: 0.01,
    help: '1秒あたりに進む距離(画面の横幅に対する割合)。路線スケールにも比例します' },
  { key: 'animRampMs', label: '加速・減速の時間', unit: 'ms', min: 0, max: 3000, step: 50,
    help: '線の描き始めの加速と、描き終わりの減速にかける時間。間は等速です' },
  { key: 'stationAppearMs', label: '始点駅が出現する時間', unit: 'ms', min: 0, max: 2000, step: 50,
    help: '線を描き始める前に、始点の駅が出現するのにかける時間' },
  { key: 'lineStartDelayMs', label: '始点駅の出現から線が動き出すまでの間', unit: 'ms', min: 0, max: 3000, step: 50,
    help: '始点駅の出現が終わってから、線が伸び始めるまでの一拍' },
  { key: 'stationArriveMs', label: '途中・終点駅が出現する時間', unit: 'ms', min: 0, max: 2000, step: 50,
    help: '線の先端が駅に届いた瞬間に、ちょうど出現し終わります' },
  { key: 'cameraZoom', label: 'カメラの拡大率', unit: '倍', min: 1, max: 20, step: 0.1,
    help: '路線スケール 1 のときの再生中の拡大率(1 = キャンバス全体)。実際の拡大率は「この値 ÷ 路線スケール」になり、描画中の線の先端を追いかけます' },
  { key: 'cameraSmoothStep', label: 'カメラ追跡の滑らかさ', unit: '画面幅', min: 0, max: 2, step: 0.05,
    help: '追跡する先端の移動経路を、この間隔(画面に映る範囲の横幅に対する割合)で拾い、その点をなめらかにつないだ線に沿ってカメラを動かします。大きいほど細かい曲がりを無視して滑らかに動き、0 なら先端にぴったり合わせます' },
  { key: 'cameraTravelSpeed', label: 'イベント切り替え時のカメラ移動の速さ', unit: '画面幅/秒', min: 0.1, max: 10, step: 0.1,
    help: '次の描画開始地点へ移動する速さ(1秒あたり画面の横幅の何倍ぶんか)。路線スケールにも比例します' },
  { key: 'cameraTravelMaxMs', label: 'カメラ移動を待つ最大時間', unit: 'ms', min: 0, max: 20000, step: 500,
    help: 'これを超えたら、カメラが着く前でも描き始めます' },
  { key: 'eventStartDelayMs', label: 'カメラ到着からアニメーション開始までの間', unit: 'ms', min: 0, max: 5000, step: 50,
    help: '前のイベントからの画面移動が終わってから、アニメーションを始めるまでの一拍' },
  { key: 'moveMs', label: '線・駅の移動にかける時間', unit: 'ms', min: 0, max: 10000, step: 100,
    help: 'イベントで線や駅を動かすとき、元の位置から新しい位置へ動くのにかける時間(動き終わってから、イベント本体のアニメーションが始まります)' },
  { key: 'pauseAfterAnimMs', label: 'イベント間の待ち時間', unit: 'ms', min: 0, max: 10000, step: 100,
    help: 'アニメーションが終わってから、次のイベントに進むまでの時間' },
  { key: 'yearDurationMs', label: '路線の動きがない1年の表示時間', unit: 'ms', min: 50, max: 5000, step: 50,
    help: '開業・廃止などがない期間を進める速さ(1年あたりの時間)。再生は月単位で進み、1か月はこの 1/12 です' },
  { key: 'defaultTension', label: '曲がり点のデフォルト曲率', unit: '', min: 0, max: 3, step: 0.1,
    help: 'イベント編集で曲がり点を追加したときに入る、曲がりの丸みの初期値(0 = 角、大きいほど丸い)' },
]

// 保存されていた値を、項目ごとの範囲に収める(無い項目・数値でない項目は既定値)
export function normalizeParams(parsed: unknown): AnimParams {
  const src = (parsed && typeof parsed === 'object' ? parsed : {}) as Partial<Record<keyof AnimParams, unknown>>
  const out = { ...DEFAULT_PARAMS }
  for (const f of PARAM_FIELDS) {
    const v = src[f.key]
    if (typeof v === 'number' && Number.isFinite(v)) out[f.key] = Math.min(f.max, Math.max(f.min, v))
  }
  return out
}

export function loadParams(): AnimParams {
  if (typeof window === 'undefined') return DEFAULT_PARAMS
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULT_PARAMS
    return normalizeParams(JSON.parse(raw))
  } catch {
    return DEFAULT_PARAMS
  }
}

export function saveParams(p: AnimParams): void {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(p)) } catch { /* 保存できなくても動作は続ける */ }
}
