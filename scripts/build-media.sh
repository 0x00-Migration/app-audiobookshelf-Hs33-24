#!/usr/bin/env bash
# Build offline using the verified archives described in vendor/ffmpeg/manifest.json.
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo 'Usage: scripts/build-media.sh INPUT_DIRECTORY NEW_OUTPUT_DIRECTORY' >&2
  exit 2
fi

input_dir=$(cd -- "$1" && pwd -P)
output_leaf=$(basename -- "$2")
output_dir="$(cd -- "$(dirname -- "$2")" && pwd -P)/$output_leaf"
if [[ -e "$output_dir" || -L "$output_dir" ]]; then
  echo 'Media build requires a new output directory.' >&2
  exit 2
fi

case "$(uname -s)/$(uname -m)" in
  Darwin/arm64)
    zig_host=aarch64-macos
    zig_hash=3cc2bab367e185cdfb27501c4b30b1b0653c28d9f73df8dc91488e66ece5fa6b
    ;;
  Linux/x86_64)
    zig_host=x86_64-linux
    zig_hash=02aa270f183da276e5b5920b1dac44a63f1a49e55050ebde3aecc9eb82f93239
    ;;
  *)
    echo 'Media build supports macOS arm64 and Linux x86_64 hosts.' >&2
    exit 2
    ;;
esac

ffmpeg_version=5.1.10
zlib_version=1.4
zig_version=0.15.2
zig_name="zig-$zig_host-$zig_version"

verify() {
  local file="$1" hash="$2"
  if [[ ! -f "$input_dir/$file" || -L "$input_dir/$file" ]]; then
    echo "Missing regular source or toolchain archive: $file" >&2
    exit 1
  fi
  (cd -- "$input_dir" && printf '%s  %s\n' "$hash" "$file" | shasum -a 256 -c)
}

verify "ffmpeg-$ffmpeg_version.tar.xz" 392306d6fc45dab0e9e0ea55381e071842e83a2fb31d320aeda40477a7766293
verify "zlib-$zlib_version.tar.gz" 02dd159783677a749c04adbdd02b55b8a2bcc7e054f51b76b549199a916ad584
verify "$zig_name.tar.xz" "$zig_hash"
verify CVE-2026-38350.patch 65d7a83b623064ef6a978ee59f37c4240d02d3c4f9496d2c079fc8820f9b15b5

work_dir=$(mktemp -d "$(dirname -- "$output_dir")/.abs-media-build.XXXXXXXX")
trap 'rm -rf -- "$work_dir"' EXIT
for archive in "ffmpeg-$ffmpeg_version.tar.xz" "zlib-$zlib_version.tar.gz" "$zig_name.tar.xz"; do
  tar -xf "$input_dir/$archive" -C "$work_dir"
done

mkdir -- "$work_dir/toolchain-bin" "$work_dir/tmp"
cat > "$work_dir/toolchain-bin/media-cc" <<'CC'
#!/bin/sh
# FFmpeg probes -v without input. Zig's --version reports the same Clang identity.
if [ "$#" -eq 1 ] && [ "$1" = '-v' ]; then
  set -- --version
fi
exec zig cc -target x86_64-linux-musl -mcpu=baseline "$@"
CC
chmod 0755 "$work_dir/toolchain-bin/media-cc"
# Upstream configure records its environment in private diagnostic files.
build_env() {
  env -i "PATH=$work_dir/toolchain-bin:$work_dir/$zig_name:/usr/bin:/bin" \
    "ZIG_GLOBAL_CACHE_DIR=$work_dir/zig-cache" "TMPDIR=$work_dir/tmp" \
    LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=1782061680 ZERO_AR_DATE=1 "$@"
}

umask 022
if [[ $(build_env zig version) != "$zig_version" ]]; then
  echo 'Unexpected Zig compiler version.' >&2
  exit 1
fi

compiler=media-cc
jobs="${ABS_MEDIA_JOBS:-4}"

cd -- "$work_dir/zlib-$zlib_version"
# Build the archive only. The example tools and minizip are never linked.
build_env CC="$compiler" AR='zig ar' RANLIB='zig ranlib' CFLAGS='-O2 -g0' CHOST=x86_64-linux-musl ./configure --static
build_env make -j "$jobs" libz.a

cd -- "$work_dir/ffmpeg-$ffmpeg_version"
# Keep git from discovering a parent repository and silently skipping the patch.
build_env GIT_DIR="$work_dir/.git" git apply --whitespace=error "$input_dir/CVE-2026-38350.patch"
build_env ./configure \
  --target-os=linux --arch=x86_64 --enable-cross-compile \
  --cc="$compiler" --ar='zig ar' --ranlib='zig ranlib' \
  --disable-shared --enable-static --disable-stripping \
  --disable-autodetect --disable-debug --disable-doc --disable-asm --disable-x86asm \
  --disable-network --disable-iconv --disable-avdevice --disable-postproc --disable-ffplay \
  --disable-gpl --disable-nonfree --disable-version3 \
  --disable-everything --enable-ffmpeg --enable-ffprobe --enable-zlib \
  --extra-cflags="-I../zlib-$zlib_version" \
  --extra-ldflags="-L../zlib-$zlib_version -static -Wl,-s,-z,noexecstack" \
  --enable-protocol=file,pipe --enable-demuxer=mp3,image_jpeg_pipe,image_png_pipe \
  --enable-parser=mpegaudio,mjpeg,png \
  --enable-decoder=mp3,mp3float,mjpeg,png \
  --enable-encoder=mjpeg,png,pcm_s16le \
  --enable-muxer=image2,image2pipe,null \
  --enable-filter=scale,format,aresample,aformat,anull,null,trim,atrim
build_env make -j "$jobs" ffmpeg ffprobe

mkdir -- "$output_dir"
install -m 0755 ffmpeg ffprobe "$output_dir"
for name in ffmpeg ffprobe; do
  gzip -n -9 -c "$name" > "$output_dir/$name.gz"
done
cp -- config.h config_components.h ffbuild/config.mak "$output_dir"
(cd -- "$output_dir" && shasum -a 256 ffmpeg ffprobe ffmpeg.gz ffprobe.gz)
