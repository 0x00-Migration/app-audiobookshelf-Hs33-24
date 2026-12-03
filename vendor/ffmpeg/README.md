# FFmpeg and FFprobe for Dopame OS

These standalone Linux x86_64 executables are produced from FFmpeg 5.1.10 with the local security backport in this directory. The Audiobookshelf backend starts them as separate processes. The official FFmpeg source archive retains upstream notices. The linked zlib, Zig compiler runtime and Zig-distributed musl sources and license notices are included here.

- FFmpeg n5.1.10 resolves to commit `19feb712f5c1821d8a3fa1ad63c5bd2e3b9672eb`. The official release archive was verified using the release signing key `FCF986EA15E6E293A5644F10B4322F04D67658D8`. The local patch adapts the 16-bit bilinear interpolation fix from `aca41d3d9327be4d6ab036f494b700118fcc04e1` to the 5.1 source. [FFmpeg releases](https://ffmpeg.org/download.html) · [Upstream fix](https://github.com/FFmpeg/FFmpeg/commit/aca41d3d9327be4d6ab036f494b700118fcc04e1)
- zlib 1.4 supplies PNG compression and decompression. Its archive matches the checksum published by the maintainers. [zlib releases](https://zlib.net/) · [v1.4 release](https://github.com/madler/zlib/releases/tag/v1.4)
- Zig 0.15.2 supplies the cross-compiler, compiler runtime and musl. The host compiler archive and matching source archive are checked against the Zig release index. [Zig releases](https://ziglang.org/download/)

The build enables MP3 demuxing and decoding, JPEG and PNG cover extraction and scaling, PCM decode output and local `file` and `pipe` protocols. The configuration turns off networking, hardware acceleration, external auto-detection and optional GPL and nonfree components. The two GNU/Linux binaries carry FFmpeg's LGPL-2.1-or-later license. The attached zlib, musl and Zig notices cover their respective linked components. [FFmpeg licensing](https://ffmpeg.org/legal.html)

## Rebuilding the executables

Use macOS arm64 or Linux x86_64 with Bash, Git, Make, tar, gzip and shasum. Copy the source archives and patch into an empty working directory. Download the Zig 0.15.2 binary archive for the build host using the URL in `manifest.json`. Keep the archive beside the source and patch. It is a build input and is separate from the corresponding Zig source archive.

Run `scripts/build-media.sh INPUT_DIRECTORY NEW_OUTPUT_DIRECTORY`. The build checks every input SHA-256 before extraction. The output directory contains the raw executables, deterministic gzip archives and generated FFmpeg configuration. `manifest.json` records the archival and executable digests used by the package build. On rebuild, check the binary reports, executable permissions, generated configuration and media fixture behavior before updating the pinned archives and digests.

The Audiobookshelf package preparation command reads the two checked-in gzip files, checks their digests and the uncompressed executables, and writes the pair beside the package web assets as `media-tools/ffmpeg` and `media-tools/ffprobe`. It copies the accompanying license notices into `media-tools`.
