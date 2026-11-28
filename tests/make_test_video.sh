#!/usr/bin/env bash
# 검증용 짧은 테스트 영상을 만든다 (ffmpeg 필요).
#   bash tests/make_test_video.sh [출력디렉터리]
# 결과: <dir>/clip_landscape.mp4 (1280x720, 6초, 30fps, 스테레오 오디오)
set -euo pipefail

OUT_DIR="${1:-tests/media}"
mkdir -p "$OUT_DIR"
FF="${FFMPEG_BIN:-}"
if [ -z "$FF" ]; then
  if command -v ffmpeg >/dev/null 2>&1; then FF="$(command -v ffmpeg)";
  else FF="$(python3 -c 'import imageio_ffmpeg;print(imageio_ffmpeg.get_ffmpeg_exe())')"; fi
fi

"$FF" -hide_banner -y \
  -f lavfi -i "testsrc2=size=1280x720:rate=30:duration=6" \
  -f lavfi -i "sine=frequency=440:sample_rate=48000:duration=6" \
  -c:v libx264 -preset veryfast -pix_fmt yuv420p -c:a aac -b:a 128k -shortest \
  "$OUT_DIR/clip_landscape.mp4"

echo "생성 완료: $OUT_DIR/clip_landscape.mp4"
