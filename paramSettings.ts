// アニメーション・タイミング設定

const paramSettings = {
  // (a) アニメーション開始駅が出現するまでの時間 (ms)
  stationAppearMs: 300,

  // 路線が伸びる速さ ── 1秒あたりに進む距離を、画面に映っている範囲の横幅に対する割合で指定
  drawSpeed: 0.14,

  // 路線描画アニメーションの開始時の加速・終了時の減速にかける時間 (ms) ── 間は等速
  animRampMs: 1000,

  // (b) 途中・終了駅が出現する(丸が出て駅名がフェードインする)時間 (ms)
  stationArriveMs: 350,

  // 再生中のカメラの拡大率(1 = キャンバス全体)。描画中の線の先端を追いかける
  cameraZoom: 2.5,

  // 次の路線の描画開始地点までカメラが移動するのを待つ最大時間 (ms)
  cameraTravelMaxMs: 1800,

  // アニメーション完了後、次の年に進むまでの待機時間 (ms)
  pauseAfterAnimMs: 600,

  // 路線開業がない年の表示時間 (ms)
  yearDurationMs: 300,
} as const

export default paramSettings
