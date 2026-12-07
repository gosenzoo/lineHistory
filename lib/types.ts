export interface Station {
  id: string
  name: string
  reading?: string   // 駅名の下に小さく出す読み(ローマ字・かな等、任意)
  // 駅名ラベルを既定の位置(駅の真上)からずらす量。路線スケール 1 のときの値。
  // 保存はせず、その時点までのイベントの labelOffsets から求める(stationsAt)
  labelOffset?: { dx: number; dy: number }
  // 別の座標にある駅と「同じ駅」として扱う場合の、相手の駅 ID。
  // 路線ごとに乗り入れる座標が違う乗換駅になり、両方の座標をつないだ大きな乗換駅アイコンで描く
  linkedTo?: string
  // 休止中か。保存はせず、その時点までの「駅の変更」イベントから求める(stationsAt)
  suspended?: boolean
  x: number
  y: number
}

export interface Line {
  id: string
  name: string
  color: string
  badge?: string     // 凡例やタイトルに出す路線記号(例: 1, S1, JY)。未指定なら路線名の先頭1文字
  // 一部区間の廃止で2つに分かれたとき、後ろ側の区間を表す路線が持つ「元の路線」のID。
  // 元の路線と同じ名前・色・パス設定で、編集画面の一覧や全路線表示には出さない
  parentLineId?: string
}

export interface ActiveLine {
  line: Line
  stationIds: string[]
}

export interface MapState {
  activeLines: ActiveLine[]
  activeStationIds: Set<string>
}

interface BaseEvent {
  id: string
  date: string       // YYYY-MM-DD
  orderIndex: number // 同日内の順番 (0始まり)
  label: string
  // このイベントで新しくできる駅間の形(中間点)と路線タイプ。
  // 未指定の駅間は、直線(駅の追加・廃止でできた駅間は、元の駅間の形を引き継ぐ)
  segments?: LineSegmentGeometry[]
  // このイベントで決める駅名ラベルの位置(駅ID → 既定の位置からのずらし量。路線スケール 1 のときの値)。
  // 駅ができるイベントで最初の位置を決め、以降は動かすイベントだけが持つ
  labelOffsets?: Record<string, { dx: number; dy: number }>
}

// 開業する駅1つ: どの路線の、どの駅の次に入れるか(afterStationId = null は先頭)
export interface StationOpenItem {
  stationId: string
  lineId: string
  afterStationId: string | null
  suspended?: boolean   // 休止駅として開業する
}

// 変更する駅1つ: 駅名と状態(どちらか一方だけでもよい)
export interface StationChangeItem {
  stationId: string
  newName?: string                 // 指定すると、この日以降は新しい駅名で表示される
  newReading?: string              // newName を指定したときの読み
  newState?: StationStateKind      // 指定すると、この日以降の駅の状態が変わる
}

// 路線のイベントと同時に行う、駅の開業・廃止・変更(その路線の、変化する区間の中の駅が対象)。
// 再生時は、線のアニメーションがその駅に届いたときに駅が変化する
export type StationOp =
  | { op: 'open'; stationId: string; afterStationId: string | null; suspended?: boolean }   // その路線に駅を開業
  | { op: 'close'; stationId: string }                                                     // その路線から駅を廃止
  | ({ op: 'change' } & StationChangeItem)                                                 // 駅名・状態の変更

// 路線のイベント(駅の操作を同時に持てる)
interface LineBaseEvent extends BaseEvent {
  lineId: string
  stationOps?: StationOp[]
}

export interface LineOpenEvent extends LineBaseEvent {
  type: 'line_open'
  stationIds: string[]
  suspendedStationIds?: string[]   // 開業する駅のうち、休止駅として開業する駅
}

// 駅開業: 1駅目はイベント本体、同時に開業する2駅目以降は more に持つ
export interface StationOpenEvent extends BaseEvent {
  type: 'station_open'
  stationId: string
  suspended?: boolean   // 休止駅として開業する
  lineId: string
  afterStationId: string | null
  more?: StationOpenItem[]
}

export interface LineExtendEvent extends LineBaseEvent {
  type: 'line_extend'
  stationIds: string[]
  suspendedStationIds?: string[]   // 延伸で開業する駅のうち、休止駅として開業する駅
  direction: 'start' | 'end'
  extAnimFrom?: 'junction' | 'tip'  // アニメーション開始端（junction=接続点, tip=新端駅）
}

export interface LineCloseEvent extends LineBaseEvent {
  type: 'line_close'
  animDirection?: 'start' | 'end'   // 消去開始端
}

export interface StationCloseEvent extends BaseEvent {
  type: 'station_close'
  stationId: string
  lineIds?: string[]
}

export interface SectionReplaceEvent extends BaseEvent {
  type: 'section_replace'
  oldLineId: string
  newLines: { lineId: string; stationIds: string[] }[]
}

export type StationStateKind = 'active' | 'suspended'   // 営業中 / 休止中

// 駅の変更: 駅名の変更と、駅の状態(営業・休止)の変更。どちらか一方だけでもよい。
// 1駅目はイベント本体、同時に変更する2駅目以降は more に持つ
export interface StationChangeEvent extends BaseEvent, StationChangeItem {
  type: 'station_change'
  more?: StationChangeItem[]
}

// 路線の一部区間(fromStationId〜toStationId)の路線タイプを変更する
export interface LineStyleChangeEvent extends LineBaseEvent {
  type: 'line_style_change'
  fromStationId: string
  toStationId: string
  // 区間の端を駅ではなく線の途中の点にする場合の位置(線の上の点)。
  // fromPoint は fromStationId とその次の駅の間、toPoint は toStationId とその手前の駅の間にある
  fromPoint?: { x: number; y: number }
  toPoint?: { x: number; y: number }
  style: LineStyleKind
}

// 路線の一部区間(fromStationId〜toStationId)だけを廃止する
export interface SectionCloseEvent extends LineBaseEvent {
  type: 'section_close'
  fromStationId: string
  toStationId: string
  tailLineId?: string               // 廃止区間の両側が残る場合、後ろ側(toStationId 以降)が名乗る路線ID
  eraseFrom?: 'start' | 'end'       // 消去アニメーションの開始側(start = fromStationId 側)
}

// 路線のイベント(同時に行う駅の操作 stationOps を持てる)
export type LineEvent = LineOpenEvent | LineExtendEvent | LineCloseEvent | SectionCloseEvent | LineStyleChangeEvent

export type RailwayEvent =
  | LineOpenEvent
  | StationOpenEvent
  | LineExtendEvent
  | LineCloseEvent
  | StationCloseEvent
  | SectionCloseEvent
  | StationChangeEvent
  | LineStyleChangeEvent
  | SectionReplaceEvent

// 路線タイプ:
//   normal    = 通常の塗りつぶし線
//   cased     = 両端に枠がある線(中が白抜き)
//   thin      = 細線(通常の半分の太さ。路線の中心軸に描く)
//   suspended = 休止線(灰色)
//   partial   = 部分開業線(中心軸を境に、片側が休止線の灰色・もう片側が路線色)
export type LineStyleKind = 'normal' | 'cased' | 'thin' | 'suspended' | 'partial'

export const LINE_STYLE_LABELS: Record<LineStyleKind, string> = {
  normal:    '通常',
  cased:     '枠線(中が白)',
  thin:      '細線',
  suspended: '休止線',
  partial:   '部分開業線',
}
export const LINE_STYLE_KINDS = Object.keys(LINE_STYLE_LABELS) as LineStyleKind[]

export interface Waypoint {
  x: number
  y: number
  tension?: number
  // 通過点: 中間点のように角を作るのではなく、駅と同じように線がこの点を通る(廃止された駅の跡など)
  pass?: boolean
  style?: LineStyleKind   // 指定すると、この点から先(次の駅まで)の線種を切り替える
}

export interface LineSegmentGeometry {
  lineId?: string         // イベントに持たせるとき、どの路線の駅間か(省略時はイベントの対象路線)
  fromStationId: string
  toStationId: string
  waypoints: Waypoint[]
  style?: LineStyleKind   // この駅間の始点側の線種(未指定 = normal)
  // 終点側の駅が「線の上に置かれた駅」で、線の形が次の駅間へそのまま続く
  // (路線の途中に駅を開業したとき。駅が線から離れている場合は、線が通る通常の駅として描く)
  through?: boolean
}

// 路線ごとの描画設定。segments(駅間の形)はイベントから求めたもの(geometriesAt)が入る。
// 保存データ(RailwayData.geometries)にはアニメーションの向きだけを持ち、segments は空
// 線の上の2点の間だけ、路線タイプを上書きする(線の形は変えない)。順に適用する
export interface LineRestyle {
  a: { x: number; y: number }
  b: { x: number; y: number }
  style: LineStyleKind
}

export interface LineGeometry {
  lineId: string
  segments: LineSegmentGeometry[]
  // 路線タイプの上書き。保存はせず、「路線タイプ変更」イベントから求める(geometriesAt)
  restyles?: LineRestyle[]
  animDirection?: 'start' | 'end'        // 開業アニメーション開始端
  extAnimFrom?: 'junction' | 'tip'       // 延伸アニメーション開始端（junction=接続点, tip=新端駅）
  closeAnimDirection?: 'start' | 'end'   // 廃線アニメーション消去開始端
}

export interface CanvasExpansion {
  top: number
  bottom: number
  left: number
  right: number
}

export interface BackgroundImage {
  id: string
  dataUrl: string
  naturalWidth: number
  naturalHeight: number
  scale: number    // natural 寸法に掛けるスケール倍率
  offsetX: number  // SVG 座標系での左上 X
  offsetY: number  // SVG 座標系での左上 Y
  opacity: number  // 0–1
}

export interface RailwayData {
  stations: Station[]
  lines: Line[]
  events: RailwayEvent[]
  geometries: LineGeometry[]
  backgrounds?: BackgroundImage[]   // キャンバスに置いた背景画像(後ろほど手前)
  canvas?: CanvasExpansion
  styleScale?: number   // 路線全体のスケール(線の太さ・駅・文字の大きさ)。未指定 = 1
}
