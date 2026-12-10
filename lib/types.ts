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
  // 同じ駅として扱う駅(linkedTo で結んだ駅)は、ふつう結んだ先の大元の駅の駅名を引き継ぎ、自分の駅名は出さない。
  // true なら、この駅だけの駅名を持ち、路線図にも出す
  ownName?: boolean
  // 乗換駅の中のまとまり(サブグループ)の名前。同じ乗換駅の中で、同じ名前の駅どうしが1つの印にまとまり、
  // まとまりどうしは黒い線でつながる。まとまりに2路線以上あれば角丸の四角形、1路線だけなら黒縁の丸になる。
  // 未指定 = 既定のまとまり。ここに持つのは駅ができたときの値で、以降は「駅の変更」(newParts)で変えられる(stationsAt)
  transferPart?: string
  // 古い形式の、乗換駅の見た目('link' = 駅ごとの黒縁の丸を黒い線でつなぐ)。
  // transferPart が無い駅では、その駅だけのまとまりとして読む(lib/stationGroups.ts の partOf)
  transferLook?: 'link'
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
  // 同じ路線の別の線とつながって1本にまとめられ、無くなった線 → まとめた先の線
  lineAlias?: Record<string, string>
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
  // このイベントで決める路線記号の位置(「路線ID|start」「路線ID|end」→ 既定の位置からのずらし量。路線スケール 1 のときの値)。
  // start = 路線の始点側の端、end = 終点側の端。以降のイベントで動かすまで、この位置になる
  badgeOffsets?: Record<string, { dx: number; dy: number }>
  // このイベントで決める路線記号の表示・非表示(「路線ID|start」「路線ID|end」→ 表示するか)。
  // 路線記号は、表示にするまで出ない。以降のイベントで変えるまで、その状態になる
  badgeShown?: Record<string, boolean>
  // このイベントが終わった時点の、凡例の並び順(大元の路線の ID)。以降のイベントで決め直すまで、この順番になる。
  // ここに無い路線(あとからできた路線)は、最初に登場した順で後ろに続く。未指定 = 前のイベントの順番のまま
  legendOrder?: string[]
  // このイベントで動かす駅の移動先(駅ID → 新しい座標)。前からある駅が対象で、以降はこの座標になる。
  // 再生時は、イベント本体のアニメーションの前に、元の位置から新しい位置へ動く
  stationMoves?: Record<string, { x: number; y: number }>
  // このイベントで形を変える、前からある駅間(全路線が対象。lineId は必須)。
  // 曲がり点の位置・丸み・路線タイプを差し替える。再生時は、駅の移動と同時に形が変わる
  moveSegments?: LineSegmentGeometry[]
  // 再生時のカメラ。follow = 動いている場所を拡大して追跡 / overview = 全体表示。
  // 未指定 = 追跡できるイベントは追跡、できないイベントは全体(lib/camera.ts)
  camera?: CameraMode
}

export type CameraMode = 'follow' | 'overview'

// 別の路線の区間を、このイベントの路線に置き換える(塗り替える)。
// 元の路線 lineId は、区間 fromStationId〜toStationId を失う(区間廃止と同じ扱い)。
// 区間の途中の駅は、そのままこのイベントの路線の駅になる。
// 区間の端は、元の路線がその先に残るなら乗換駅(元の路線の駅と、このイベントの路線の駅が別々にある)、
// 残らないなら元の路線の駅がそのままこのイベントの路線の駅になる
export interface Takeover {
  lineId: string                    // 元の路線
  fromStationId: string             // 置き換える区間の両端(元の路線の駅)
  toStationId: string
  tailLineId?: string               // 区間の両側に元の路線が残る場合、後ろ側が名乗る路線ID
  // 元の路線が環状線で、並びの継ぎ目(最初 = 最後の駅)をまたぐ側の区間を置き換える(元の路線には、2駅の間が1本の線として残る)
  wrap?: boolean
  as: [string, string]              // 区間の両端にあたる、このイベントの路線の駅(from 側, to 側)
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
  // 指定すると、この日以降の乗換駅の見た目が変わる: 同じ乗換駅の駅(路線ごとに別) → 乗換駅の中のまとまり(サブグループ)の名前。
  // 同じ名前の駅どうしが1つの印にまとまる('' = 既定のまとまり。Station.transferPart と同じ意味)
  newParts?: Record<string, string>
}

// 路線のイベントと同時に行う、駅の開業・廃止・変更(その路線の、変化する区間の中の駅が対象)。
// 再生時は、線のアニメーションがその駅に届いたときに駅が変化する
export type StationOp =
  // その路線に駅を開業。lineId を指定すると、別の路線に開業する(この路線に開業する駅の乗換駅を、相手の路線の線の上に同時に開業する場合)
  | { op: 'open'; stationId: string; afterStationId: string | null; suspended?: boolean; lineId?: string }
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
  takeovers?: Takeover[]           // 別の路線の区間をなぞって、この路線に置き換える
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
  takeovers?: Takeover[]           // 別の路線の区間をなぞって、この路線に置き換える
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
  // 環状線(駅の並びの最初と最後が同じ駅)では、2つの端の間に2通りの区間がある。
  // true = 並びの継ぎ目(最初 = 最後の駅)をまたぐ側 / 未指定 = またがない側(lib/section.ts)
  wrap?: boolean
  style: LineStyleKind
  animFrom?: 'start' | 'end'   // 塗り替えアニメーションを始める側(start = fromStationId 側。既定)
}

// 路線の一部区間(fromStationId〜toStationId)だけを廃止する
export interface SectionCloseEvent extends LineBaseEvent {
  type: 'section_close'
  fromStationId: string
  toStationId: string
  tailLineId?: string               // 廃止区間の両側が残る場合、後ろ側(toStationId 以降)が名乗る路線ID
  // 環状線で、並びの継ぎ目(最初 = 最後の駅)をまたぐ側の区間を廃止する(残るのは fromStationId〜toStationId の間)。lib/section.ts
  wrap?: boolean
  eraseFrom?: 'start' | 'end'       // 消去アニメーションの開始側(start = fromStationId 側)
}

// 路線の塗り替え(一括): 別の路線の区間を、まとめて路線 lineId に置き換える(線をなぞるアニメーションはしない)。
// lineId がその時点に無ければ、区間の駅(stationIds)でできた路線になる(新しい路線、または既存路線の離れた区間)。
// direction があれば、すでにある路線 lineId の端(start = 始点側 / end = 終点側)に stationIds を足す
export interface LineRepaintEvent extends BaseEvent {
  type: 'line_repaint'
  lineId: string
  stationIds: string[]
  direction?: 'start' | 'end'
  takeovers: Takeover[]
}

// 路線名の変更: 路線 lineId(分かれた区間も含む)の路線名・路線記号・路線色を、この時点から変える。
// 指定した項目だけが変わる(badge は '' で「路線名の先頭1文字」に戻す)
export interface LineRenameEvent extends BaseEvent {
  type: 'line_rename'
  lineId: string
  name?: string
  badge?: string
  color?: string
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
  | LineRepaintEvent
  | LineRenameEvent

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
  // 始点の駅を出る向き・終点の駅へ入る向き(曲線の接線)。指定があれば、隣の駅間から決まる向きの代わりに使う。
  // 区間を別の路線に置き換えたとき、線の形が変わらないようにエンジンが付ける(データには保存しない)
  fromTangent?: { x: number; y: number }
  toTangent?: { x: number; y: number }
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
  wrap?: boolean   // 環状線で、2点の間ではなく、その外側(線の始点・終点をまたぐ側)を上書きする
  via?: { x: number; y: number }   // wrap のとき: 上書きする側の中にある点(線が切れて並びが変わったあとも、どちら側かを決められるように)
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

// 保存データの形式の版。これより古い(version が無い)データは、読み込み時に lib/legacy.ts で今の形式に直す
export const DATA_VERSION = 2

export interface RailwayData {
  version?: number
  stations: Station[]
  lines: Line[]
  events: RailwayEvent[]
  geometries: LineGeometry[]
  backgrounds?: BackgroundImage[]   // キャンバスに置いた背景画像(後ろほど手前)
  canvas?: CanvasExpansion
  styleScale?: number   // 路線全体のスケール(線の太さ・駅・文字の大きさ)。未指定 = 1
}
