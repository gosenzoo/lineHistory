import type { BackgroundImage } from '@/lib/types'

// キャンバスに置いた背景画像(描画画面・各編集画面で共通の表示)。配列の後ろほど手前に描く
export default function BackgroundImages({ images }: { images?: BackgroundImage[] }) {
  if (!images || images.length === 0) return null
  return (
    <g style={{ pointerEvents: 'none' }}>
      {images.map(bg => (
        <image key={bg.id} href={bg.dataUrl}
          x={bg.offsetX} y={bg.offsetY}
          width={bg.naturalWidth * bg.scale}
          height={bg.naturalHeight * bg.scale}
          opacity={bg.opacity} preserveAspectRatio="none" />
      ))}
    </g>
  )
}
