// 再生時のカメラ: イベントごとに、動いている場所を拡大して追跡するか、全体表示にするかを選ぶ
import type { RailwayEvent, CameraMode } from './types'

// 追跡できるイベントか(一括で起こる変化には、追いかける先端が無い)
export function canFollow(e: RailwayEvent): boolean {
  return e.type !== 'section_replace' && e.type !== 'line_repaint' && e.type !== 'line_rename'
}

// イベントのカメラ(未指定なら、追跡できるイベントは追跡、できないイベントは全体)
export function cameraOf(e: RailwayEvent): CameraMode {
  return canFollow(e) ? e.camera ?? 'follow' : 'overview'
}
