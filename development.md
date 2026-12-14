# MuxMultiTool development

How to build, run and check MuxMultiTool, and how its services work. For what MuxMultiTool is, see the [readme](readme.md).

## Development

### Backend checks

The Rust workspace lives in `crates/`. `rust-toolchain.toml` pins the Rust version, so `rustup` installs the right toolchain, components and targets on the first `cargo` call. Run these before pushing; CI runs the same commands.

| Check | Command |
|---|---|
| Format | `cargo fmt --all --check` |
| Lint | `cargo clippy --workspace --all-targets --locked -- -D warnings` (the desktop crate's `cef` feature is linted in the Linux desktop CI job, it needs GTK 4 and the CEF download) |
| Docs | `RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps --locked` |
| TOML | `taplo fmt --check` (`cargo install taplo-cli`, or `npx @taplo/cli fmt --check`) |
| Dependencies | `cargo deny check` (`cargo install cargo-deny`): RustSec advisories, licenses, bans and sources, configured in `deny.toml` |
| Unused dependencies | `cargo shear` (`cargo install cargo-shear`) |
| Feature combinations | `cargo hack check --each-feature --workspace --locked --exclude-features cef` (`cargo install cargo-hack`; the desktop `cef` feature needs GTK 4 and is checked in the Linux desktop job) |

To fix formatting instead of checking it, drop `--check`. Lints are defined once in the root `Cargo.toml` and every crate inherits them; project rules such as the disallowed `Command::new` (use `core::ffmpeg::Runner`) are in `clippy.toml`. Indentation is tabs everywhere the format allows it (see `.editorconfig`, `rustfmt.toml` and `taplo.toml`).

### Dependency rules

`deny.toml` holds the policy for every crate in the tree:

- **Licenses** must be compatible with GPL-3.0-or-later. The allow-list is the permissive licenses, MPL-2.0 and the GPL/LGPL family; anything else fails the check and needs a per-crate exception with a reason.
- **Bans:** crates that link a C library (`openssl-sys`, `native-tls`, `libz-sys`, `libsqlite3-sys`, ...) are banned because they break the static musl container build. Use rustls and pure-Rust codecs instead. Duplicate versions of a crate and wildcard version requirements are errors; a temporary duplicate after an update goes in `skip` with a reason.
- **Sources:** crates.io only; git dependencies must be listed in `allow-git`.

Release binaries are built with cargo-auditable (`cargo install cargo-auditable`), which embeds the dependency list in the binary so image scanners can see the Rust crates:

```sh
cargo auditable build --release -p muxmultitool-server
```

### RPC contract and generated code

All frontend-backend calls are ConnectRPC. The contract lives in `crates/proto/proto/` and `buf` generates the Rust and TypeScript code from it. Generated code is not committed (`crates/proto/src/generated/` and `web/src/generated/` are git-ignored), so generate it before building, linting or testing either side, and again after every change to a `.proto` file.

One-time setup (`buf` must be on the PATH, see https://buf.build/docs/installation):

```sh
cargo install --locked protoc-gen-buffa protoc-gen-buffa-packaging connectrpc-codegen
(cd web && npm ci)   # installs protoc-gen-es
```

Regenerate:

```sh
cd crates/proto && buf generate
```

Contract checks (CI runs the same):

| Check | Command |
|---|---|
| Lint | `buf lint` in `crates/proto` |
| Format | `buf format -d --exit-code` in `crates/proto` |
| Breaking changes | `crates/proto/breaking.sh [base-branch]`, which runs `buf breaking` against `master` (skipped until `master` has the proto module) |

Methods that have no side effects must declare `option idempotency_level = NO_SIDE_EFFECTS;` so Connect may send them as `GET`. The `SystemService` in `crates/proto/proto/muxmultitool/system/v1/system.proto` is the example to copy.
### Running the server

`cargo run -p muxmultitool-server` starts the axum server on `127.0.0.1:8080`. It mounts the ConnectRPC services under `/rpc`, serves the built frontend (`web/dist`, from `npm run build`) at `/` and logs to stderr (`RUST_LOG` filters, default `info`). Every setting is a flag with an environment variable behind it, so a compose file needs no command line; `--help` lists them:

Every build ships ffmpeg 9.1: the container and the Linux desktop sidecars (mwader/static-ffmpeg 9.1, the same static musl binary), the Windows sidecars (gyan.dev's 9.1 "essentials" build) and the macOS sidecars (Martin Riedl's 9.1), pinned in the `Dockerfile` and `crates/desktop/scripts/fetch-sidecars.sh`, and the AUR package (Arch's `ffmpeg` 9). The tests and CI use the static-ffmpeg binary through `.github/actions/ffmpeg`, so they test what the container and the Linux app ship. All of these are GPL v3 builds without `--enable-nonfree`; Martin Riedl's Linux builds are nonfree (DeckLink) and cannot be redistributed. The code also works with ffmpeg 8; ffmpeg 7 does not: it differs in ways the cuts, the preview and the progress reports depend on (its progress has no frame count, remuxes shift the first video timestamp, and the keyframe lookups land elsewhere), and the tests fail on it. To move the version: Renovate updates `FFMPEG_IMAGE` in the `Dockerfile`; copy the amd64 and arm64 layer digests of that image into `fetch-sidecars.sh` (`static_amd64_layer`, `static_arm64_layer`), and take gyan.dev's versioned GitHub release (`GyanD/codexffmpeg`, its asset digest) and Martin Riedl's build of the same version with the published `.sha256` files.

| Setting | Flag | Variable | Default |
|---|---|---|---|
| Listen address | `--listen` | `MMT_LISTEN` | `127.0.0.1` (use `0.0.0.0` in a container) |
| Port | `--port` | `MMT_PORT` | `8080` |
| Media folders | `--media-root`, repeatable | `MMT_MEDIA_ROOTS`, comma-separated | none |
| ffmpeg, ffprobe | `--ffmpeg`, `--ffprobe` | `MMT_FFMPEG`, `MMT_FFPROBE` | found on `PATH` |
| Frontend folder | `--frontend-dir` | `MMT_FRONTEND_DIR` | `web/dist` |
| Parallel jobs | `--jobs` | `MMT_JOBS` | `1` |
| Data folder | `--data-dir` | `MMT_DATA_DIR` | none: settings live in memory for this run |

Ctrl-C or `SIGTERM` (what `docker stop` sends) stops it cleanly. The health method is a plain JSON call; `muxmultitool-server health` calls it on the configured port and exits 0 when the server answers OK, which is the container's `HEALTHCHECK` (see "Container"):

```sh
curl -X POST -H 'content-type: application/json' -d '{}' \
  http://127.0.0.1:8080/rpc/muxmultitool.system.v1.SystemService/GetHealth
# {"status":"HEALTH_STATUS_OK"}
```

The frontend sends JSON in development (readable in devtools) and binary protobuf in release builds; the server answers in whichever encoding a request uses.

### Media folders and file ids

The file browser (`FilesService` in `crates/proto/proto/muxmultitool/files/v1/files.proto`) only shows what is under the media folders: subfolders and files with a media extension, with hidden entries left out. `ListFolder` lists a folder (the media folders themselves when no id is given), `FindFiles` matches wildcards such as `*.mp4` against the file names in a folder, optionally in its subfolders too, and `GetEntries` looks ids up again.

Folders and files are named by opaque ids, which the client stores and passes back. The server resolves an id by canonicalizing the path (so symlinks are followed) and checking that the result is still under the media folder it belongs to; `..`, absolute paths and symlinks that lead outside are refused, and listings leave such entries out. The logic is `muxmultitool_core::files`. Ids stay valid across restarts as long as the media folders are configured in the same order.

Paths from the client are never accepted in the container. The desktop app runs the server with `Config::desktop` set, which turns on `OpenPaths`: it takes the absolute paths from native file dialogs and returns entries for them, so any file or folder the user picked can be browsed and used like one under a media folder.

### Stream report

`FilesService/GetStreamReport` is the per-stream report (the old `streaminfo.sh`): for every selected file, each stream's index, type, codec, language, title, flags and size, plus the container's format, duration and size. A call takes file ids and wildcard selections (`folder_id` + `patterns`, as `FindFiles` takes them) together and reports the files in that order, once each. A file ffprobe cannot read gets a plain-language error with ffprobe's output in its own report; the other files are unaffected. Only a bad selection (an unknown folder, an invalid pattern) fails the call. `GetStreamDetails` returns everything ffprobe reports about one stream, as flattened key/value fields in ffprobe's order (`disposition.default`, `tags.language`) and as the raw JSON object. The logic is `muxmultitool_core::report`.

ffprobe does not report stream sizes, so the server works them out and says how in each stream's `size_method`:

| Method | How | Exact? |
|---|---|---|
| `PACKETS` | The sizes of every packet of every stream, summed in one demux pass over the file (`ffprobe -show_entries packet=stream_index,size`, summed as it streams). Runs when a stream has no statistics tag, unless the request is `quick`. When it runs, every stream of the file takes its size from it. | Yes; costs one read of the file |
| `TAGS` | The Matroska statistics tag `NUMBER_OF_BYTES`, which mkvmerge writes and ffmpeg keeps on a stream copy. | As of when the tags were written; a file cut without rewriting them keeps the old numbers |
| `EXTRADATA` | Attachments (fonts, covers stored as attachments) have no packets; their size is that of the attached data. | Yes |
| `ESTIMATED` | Bit rate × duration ÷ 8 from ffprobe's per-stream values, for a `quick` report or when the packet pass failed. MP4 derives the bit rate from its sample table, so the estimate is close; Matroska and MPEG-TS often have no per-stream bit rate. | No |
| unspecified | None of the above applies; the size is 0 and means nothing. | — |

Sizes are returned in bytes and in decimal gigabytes (`size_gb`, 10^9 bytes). A `quick` report skips the packet pass, so it is as fast as reading the headers: use it to show the table at once and refine the sizes afterwards.

```sh
curl -X POST -H 'content-type: application/json' \
  -d '{"fileIds":["<id>"],"selections":[{"folderId":"<folder id>","patterns":["*.mkv"],"recursive":true}]}' \
  http://127.0.0.1:8080/rpc/muxmultitool.files.v1.FilesService/GetStreamReport
# {"files":[{"fileId":"…","entry":{…},"container":{"format":"matroska,webm",…},"streams":[{"type":"STREAM_TYPE_VIDEO","codec":"hevc","language":"und","sizeBytes":"21950000000","sizeGb":21.95,"sizeMethod":"SIZE_METHOD_PACKETS",…},…]}]}
```

### Jobs

Every operation that writes output runs as a job of the `JobsService` (`crates/proto/proto/muxmultitool/jobs/v1/jobs.proto`; the queue itself is `core::jobs`). Jobs live in the server process, so they keep running when the browser tab closes. `--jobs` sets how many run at once; the rest wait in submission order. The queue is in memory only: **queued and running jobs do not survive a server restart.** A stop (Ctrl-C, `docker stop`) cancels every job, kills its ffmpeg process and waits for it before the server exits, so no ffmpeg outlives the server. A job that fails or is cancelled removes the output files it created, so no partial file stays in the media folder; a file that existed before the job started (a batch run that overwrites) is left as ffmpeg left it.

Each job carries the exact ffmpeg command line it runs, known from submission on, and a failed job carries a plain-language message next to ffmpeg's own output. `WatchJob` follows one job and `WatchQueue` the whole queue: server streams that send a snapshot first and then every progress report, log line and state change. After a disconnect (a proxy timeout, a laptop that slept) the client calls again with the last event id it saw and gets the events it missed from a short per-job buffer, or a fresh snapshot when it fell too far behind. The frontend keeps one `WatchQueue` stream open for the whole app (`web/src/core/composables/useJobQueue.ts`, on the generic resumable runner in `web/src/core/libs/watchStream.ts`): it feeds the top-bar indicator, the Jobs screen and the job details, and reconnects with back-off, dropping any replayed event it already applied.

Jobs only read and write inside the media roots. A stream can be read with curl as well, using the Connect streaming envelope (a 5-byte header per message: flags, then the length):

```sh
printf '\0\0\0\0\2{}' | curl -sN -X POST -H 'content-type: application/connect+json' --data-binary @- \
  http://127.0.0.1:8080/rpc/muxmultitool.jobs.v1.JobsService/WatchQueue
```

### GIF

A time range of a video becomes an animated GIF, and a GIF becomes an MP4 (H.264) or WebM (VP9, or VP8 when the build has no VP9) video. Both are `JobsService` operations (`video_to_gif`, `gif_to_video`); the logic is `core::gif` and the messages are in `crates/proto/proto/muxmultitool/gif/v1/gif.proto`.

GIF output grows fast, so the user states **limits** rather than encoder settings: the longest range, the widest and tallest picture, and the largest file (10 s, 480 px, no height bound and 8 MB by default). The request's frame rate (1 to 50, 12 by default) and width (480 by default) are never more than the source's, the height follows the aspect ratio, and a quality of `SMALL`, `BALANCED` or `BEST` picks the palette (64, 128 or 256 colors) and the dither. The GIF is made in one pass with `palettegen` and `paletteuse` (`diff_mode=rectangle`, so static parts of the picture are not stored again).

`GifService/EstimateGif` runs the same plan as a submit without queueing anything: it returns the picture size, frame count, an **estimated** file size (frames × pixels × a per-quality byte factor, deliberately on the high side), the ffmpeg command, and every limit the GIF would break with what to lower, e.g. "the estimated size of 12.3 MB is over the 8 MB limit; shorten the range to 6 s or reduce the width to 360 px". A submit over a limit fails with `FAILED_PRECONDITION` and the same messages, so nothing runs. Both operations check the capability cache first and fail with `FAILED_PRECONDITION` when the build lacks the GIF encoder, the palette filters or the video encoder.

```sh
curl -X POST -H 'content-type: application/json' \
  -d '{"operation":{"input":"/media/trailer.mkv","startMs":12000,"endMs":20000,"fps":12,"width":480,"limits":{"maxBytes":"4000000"}}}' \
  http://127.0.0.1:8080/rpc/muxmultitool.gif.v1.GifService/EstimateGif
# {"estimate":{"width":480,"height":200,"fps":12,"durationMs":"8000","frames":96,"estimatedBytes":"4149728"},"violations":[{"limit":"GIF_LIMIT_SIZE","message":"the estimated size of 4.1 MB is over the 4 MB limit; shorten the range to 7 s or reduce the width to 470 px","suggestedDurationMs":"7000","suggestedWidth":470}],"command":"…"}
```

### Streams: remux and selective copy

A remux (the whole file into another container) and a selective stream copy (tick streams to keep or drop, down to a video-only file) are one `JobsService` operation, `select_streams`; the logic is `core::streams` and the messages are in `crates/proto/proto/muxmultitool/streams/v1/streams.proto`. Nothing is re-encoded: the command is the input, one `-map 0:<index>` per kept stream (`-map 0` when every stream is kept), `-c copy` and the output. The output's extension picks the container (`.mkv`/`.mka`/`.mks`, `.mp4`/`.m4v`/`.m4a`, `.mov`, `.webm`); the output is an absolute path inside a media root or a bare file name, which puts it next to the input. The input is a file id from `FilesService` or the absolute path of a file inside a media root.

A selection has a `mode`: `ALL` (a remux), `KEEP` or `DROP` with `stream_indexes`, or `VIDEO_ONLY`, which drops audio, subtitles, attachments, data and cover art. `StreamsService/PreviewStreams` resolves it without queueing anything: every stream of the input marked kept or dropped with the reason (the report's "why" column), the exact ffmpeg command, and the **issues**: kept streams the container is known to refuse on a copy (SubRip or ASS subtitles, attachments and TrueHD in MP4; Opus and FLAC in MOV; anything but VP8/VP9/AV1, Vorbis/Opus and WebVTT in WebM; `mov_text` subtitles and data streams in MKV), each with what to do, e.g. "MP4 cannot hold subrip subtitles (stream 2); drop stream 2 or choose MKV". A codec the table does not know gets a non-blocking warning instead. A submit with a blocking issue fails with `FAILED_PRECONDITION` and the same messages, so the job never starts; the table is `core::streams::containers`.

```sh
curl -X POST -H 'content-type: application/json' \
  -d '{"operation":{"input":"/media/movie.mkv","output":"movie.eng.mp4","mode":"SELECTION_MODE_KEEP","streamIndexes":[0,1]}}' \
  http://127.0.0.1:8080/rpc/muxmultitool.streams.v1.StreamsService/PreviewStreams
# {"container":"MP4","outputName":"movie.eng.mp4","streams":[{"stream":{"index":0,"type":"STREAM_TYPE_VIDEO","codec":"hevc",…},"kept":true,"why":"ticked"},…],"canRun":true,"command":"… -i /media/movie.mkv -map 0:0 -map 0:1 -c copy /media/movie.eng.mp4","argv":[…]}
```

### Cutting

Lossless cutting is `CutService` (`crates/proto/proto/muxmultitool/cut/v1/cut.proto`) plus the `cut` operation of `JobsService`; the logic is `core::cut`. The user marks segments of one file in seconds, keeps or removes them, and exports the kept ranges as one file each or joined into one, every stream copied. Segments are normalised first: clamped to the file, sorted, overlapping ones merged, empty ones dropped (touching ones stay separate, so a split into parts works). `PlanCut` shows what a `CutOperation` would do without queueing anything: the kept ranges, where each cut really starts, the output names, the exact ffmpeg command and, for a merged export, the concat list. `GetKeyframes` lists the keyframes of a time range for the timeline, and `ParseTime` turns typed times (`754.5`, `12:34`, `0:12:34,567`, `1h2m3.5s`, `0:12:34:12` frames) into seconds, checked against the file's duration.

A packet of video can only be decoded from a keyframe on, so the **cut mode** decides where a range starts; where it ends is free, within a frame or two:

| Mode | Start of the range | Output length | Use |
|---|---|---|---|
| **Keyframe cut** | The last keyframe at or before the start time, for every stream. Nothing after the start is lost; up to one GOP is added in front. | The range plus that lead-in | The default: clean playback everywhere |
| **Normal cut** | The start time itself: audio, subtitles and data begin exactly there; the video joins at the next keyframe, so players show no picture (black, or the first frame held) for up to one GOP. Nothing before the start is included. | The range | When nothing before the start may be kept |

Smart cut (re-encoding only the frames up to the next keyframe) is a later task; it builds on the same plan.

How the commands are built (measured on ffmpeg 8, see the `core::cut` docs): an input `-ss` placed a second before the cut, so the demuxer lands before it whatever the container does (MP4 and Matroska land on a keyframe, one too early when the target sits exactly on one; MPEG-TS lands wherever its binary search ends), then `-copyts` and an output `-ss`/`-t`, which ffmpeg applies by decode time: at the keyframe's decode time for a keyframe cut, so the keyframe is kept and the audio leads it by at most the reorder delay, at the start time for a normal cut. Separate files are one ffmpeg run with one input per range. A merged export feeds the ranges to the `concat` demuxer as `inpoint`/`outpoint`/`duration` entries, with the list inside the command as a `data:` URL (no scratch file); the inpoint is nudged 50 ms past the keyframe so the demuxer's seek lands on it. Junctions of a merged file may carry a few overlapping audio packets, which ffmpeg re-stamps (a short hiccup, as with any lossless join). Merged exports need a video stream and a container with a keyframe index: audio-only files, MPEG transport and program streams are refused with `FAILED_PRECONDITION` and go to separate files instead. A FLAC cut keeps the source's `STREAMINFO` header, so ffprobe reports the old length for it; the audio is cut correctly.

For separate files the `output` is a template: `{n}` is the range's number (zero-padded), `{start}` and `{end}` its times as `HH.MM.SS.mmm`; a name without a placeholder gets `-{n}` before its extension, and one without an extension takes the input's. Outputs must be new files in an existing folder inside a media root. The `input` is a file id from `FilesService` or an absolute path inside a media root.

```sh
curl -X POST -H 'content-type: application/json' \
  -d '{"operation":{"input":"/media/movie.mkv","segments":[{"startSeconds":648,"endSeconds":716.2},{"startSeconds":732.5,"endSeconds":790}],"cutMode":"CUT_MODE_KEYFRAME","export":"CUT_EXPORT_SEPARATE_FILES","output":"/media/out/movie-{n}.mkv"}}' \
  http://127.0.0.1:8080/rpc/muxmultitool.cut.v1.CutService/PlanCut
# {"segments":[{"number":1,"startSeconds":648,"endSeconds":716.2,"cutStartSeconds":646.04,"output":"/media/out/movie-1.mkv"},…],"outputs":[…],"command":"… -ss 645.04 -i /media/movie.mkv -ss 729.5 -i /media/movie.mkv -copyts -map 0 -ss 645.959 -t 70.241 -c copy -avoid_negative_ts make_zero /media/out/movie-1.mkv …","totalDurationSeconds":129.66}
```

### Merge

Two or more files with identical codec parameters are joined into one without re-encoding: a `JobsService` operation (`merge`) whose logic is `core::merge`, with the messages in `crates/proto/proto/muxmultitool/merge/v1/merge.proto`. The job runs ffmpeg's concat demuxer with `-c copy` over a list of the parts; the list and, when asked for, a chapter per part (named after the file) are written under the system temporary folder (`muxmultitool/merge/`) when the job is submitted.

The concat demuxer only works when every file has the same streams in the same order with the same parameters, and ffmpeg does not check that: a mismatch silently produces a broken output. So `MergeService/CheckMerge` runs first, without queueing anything. It compares every stream across the parts against the first file (the codec; for video the resolution, frame rate and pixel format; for audio the sample rate and channel layout; and the stream layout of each part) and returns the table of the GUI sketch (one row per stream, a cell per part such as `h264 1920×1080 23.976`), the problems that block the merge with the parameter and the file named (`channel layout differs (E03.mkv): stereo instead of 5.1`), the summed duration and the command. A stream that differs can be left out (`drop_streams`), which keeps the merge lossless; a submit with a remaining problem fails with `FAILED_PRECONDITION` and the same messages, so nothing runs.

```sh
curl -X POST -H 'content-type: application/json' \
  -d '{"operation":{"inputs":["/media/Show S01E01.mkv","/media/Show S01E02.mkv"],"chapters":true}}' \
  http://127.0.0.1:8080/rpc/muxmultitool.merge.v1.MergeService/CheckMerge
# {"parts":[{"path":"/media/Show S01E01.mkv","name":"Show S01E01.mkv","durationMs":"2892000","layout":"video, audio, subtitle"},…],"streams":[{"type":"STREAM_TYPE_VIDEO","cells":["h264 1920×1080 23.976","h264 1920×1080 23.976"],"identical":true},…],"canMerge":true,"totalDurationMs":"5992000","command":"…"}
```

### Combine

Streams from two or more files go into one output without re-encoding: a `JobsService` operation (`combine`) whose logic is `core::combine`, with the messages in `crates/proto/proto/muxmultitool/combine/v1/combine.proto`. The two MVP cases are the same operation with other sources: English subtitles from one MKV added to another, and one MKV from a BD rip's video with a Blu-ray's audio and subtitles (gui/03-combine). The operation lists the `sources` (labelled A, B, C, … in that order; file ids or paths inside a media root) and the output `tracks` in order, each a source and one of its streams. The command is one `-i` per used source (an unused source is left out), one `-map <input>:<stream>` per track and `-c copy`; the container follows the output's extension and is checked with the same table as the stream copy, so a track the container cannot hold is refused before anything runs.

Each track carries its source stream's language, title and disposition flags over, as ffmpeg copies them with the stream. A track may set `language`, `title`, `default` or `forced` instead; only those edits become `-metadata:s:<n>` and `-disposition:<n>` options (an empty language or title removes the tag). A source can be shifted in time (`offset_seconds`, applied with `-itsoffset`), which stays lossless. `CombineService/PreviewCombine` runs the same resolution without queueing anything: every source with its streams, every output track with its origin (`B:#1`) and the metadata it will carry, the issues, the command, and a warning when two sources with video or audio differ in duration by more than a second (a subtitle file's duration is only its last cue, so subtitle-only sources are not compared).

```sh
curl -X POST -H 'content-type: application/json' \
  -d '{"operation":{"sources":[{"input":"/media/Movie.BDRip.mkv"},{"input":"/media/Movie.BluRay.m2ts","offsetSeconds":0.5},{"input":"/media/Movie.eng.srt"}],"tracks":[{"source":0,"streamIndex":0},{"source":1,"streamIndex":1,"title":"Atmos","default":true},{"source":2,"streamIndex":0,"language":"eng","forced":true}],"output":"/media/out/Movie.mkv"}}' \
  http://127.0.0.1:8080/rpc/muxmultitool.combine.v1.CombineService/PreviewCombine
# {"container":"MKV","outputName":"Movie.mkv","sources":[{"label":"A","name":"Movie.BDRip.mkv","durationMs":"7293000","used":true,"streams":[…]},…],"tracks":[{"origin":"A:#0","stream":{…}},{"position":1,"source":1,"origin":"B:#1","language":"eng","title":"Atmos","default":true,"edited":true},…],"warnings":["durations differ: A (Movie.BDRip.mkv) 2:01:33.000, B (Movie.BluRay.m2ts) 2:01:35.000 (+2.0 s)"],"canRun":true,"command":"… -i /media/Movie.BDRip.mkv -itsoffset 0.5 -i /media/Movie.BluRay.m2ts -i /media/Movie.eng.srt -map 0:0 -map 1:1 -map 2:0 -c copy -metadata:s:1 title=Atmos -disposition:1 default -metadata:s:2 language=eng -disposition:2 forced /media/out/Movie.mkv"}
```

### Batch

One stream operation over every file of a folder that matches a wildcard, each file as its own job: `BatchService` (`crates/proto/proto/muxmultitool/batch/v1/batch.proto`), with the logic in `core::batch`. The motivating case is every MP4 in a folder to MKV in another one. The operation names the `folder` (a folder id from `FilesService` or an absolute path inside a media root) and the `patterns` (as `FindFiles` takes them, optionally `recursive`), the stream selection of the stream copy (`mode` `ALL` for a remux, `KEEP`/`DROP` with `stream_indexes`, `VIDEO_ONLY`, or `RULES` with `StreamRules`, which resolve against each file's own streams), the `output_folder` (a folder id or a path inside a media root; empty puts every output next to its input) and the `template` of the output name: `{name}` is the input's name without its extension, `{ext}` its extension, `{lang}` the languages of the kept audio streams (`eng-fre`, `und` when none is tagged), `{date}` the day of the batch (`YYYY-MM-DD`, UTC), `{n}` the file's number (zero-padded) and `{parent}` the input's folder name. The rendered name's extension picks the container, so `{name}.mkv` converts and `{name}.{ext}` keeps each file's own.

`PlanBatch` is the dry run: it finds and probes the files and reports, per file, the output path, the resolved streams with their "why", the container's warnings and the exact command, or why the file is skipped. A file is skipped, never the batch: when it cannot be probed, when the selection does not fit it (a ticked stream it lacks, rules that keep nothing), when the container cannot hold a kept stream, when two files render to the same name (the first keeps it), when the output would be the input itself or another input of the batch, and when the output exists. An existing output is only replaced with `overwrite` set, which runs that job with `-y`. `SubmitBatch` runs the same plan and queues one `JobsService` job per ready file, so progress and failures are per file; it returns the jobs and the skipped files with their reasons.

```sh
curl -X POST -H 'content-type: application/json' \
  -d '{"operation":{"folder":"/media/rips","patterns":["*.mp4"],"outputFolder":"/media/mkv","template":"{name}.mkv","mode":"SELECTION_MODE_ALL"}}' \
  http://127.0.0.1:8080/rpc/muxmultitool.batch.v1.BatchService/PlanBatch
# {"items":[{"input":{"id":"…","name":"Movie.mp4",…},"output":"/media/mkv/Movie.mkv","outputName":"Movie.mkv","ready":true,"container":"MKV","streams":[…],"command":"… -i /media/rips/Movie.mp4 -map 0 -c copy /media/mkv/Movie.mkv","durationMs":"5401000"},{"input":{…,"name":"Old.mp4"},"output":"/media/mkv/Old.mkv","outputName":"Old.mkv","skip":"the output exists; allow overwriting to replace it"}],"ready":1,"date":"2026-11-04"}
```

### Preview (HLS)

The player never gets a source file: `MediaService/StartPreview` starts a preview session for a file and returns the playlist path, `/media/{id}/hls/index.m3u8`, which hls.js plays. Segments (`/media/{id}/hls/{n}.ts`) are H.264 + AAC in MPEG-TS, produced on demand by ffmpeg from wherever the player seeks: copied when the source already is H.264 (8-bit 4:2:0) and AAC, transcoded with x264 otherwise (hardware encoders come after the MVP). Exports always read the original file.

- Transcoded segments are 2 s on a fixed grid; copied segments start at the source's keyframes (at least 2 s, at most 30 s apart, else the video is transcoded). The playlist is fixed when the session starts.
- Seek target: playback resumes within about 3 s after a seek on a typical machine (a 1080p source; 4K sources are scaled to 1080p). Measured here with a 720p HEVC/DTS MKV in headless Chromium: first frame after 1.0 s, a seek into unencoded video resumed after 0.55 s.
- ffmpeg stops after 30 s without segment requests and restarts where the player continues; a session and its segments are removed after 30 min without requests, on `StopPreview`, or when the server stops. Segments live under the system temporary folder (`TMPDIR`), in a `muxmultitool-preview-*` folder with a random name, made with the first session.
- `file_id` is an id from `FilesService` (see "Media folders and file ids"); it goes through the same media-roots check as every other file access, so a path is refused. The example takes the id from the listing of the first media folder (`ListFolder` without a `folderId` lists the folders themselves).

```sh
curl -X POST -H 'content-type: application/json' -d '{"folderId":"cjA6"}' \
  http://127.0.0.1:8080/rpc/muxmultitool.files.v1.FilesService/ListFolder
# {"folder":{"id":"cjA6",…},"entries":[{"id":"cjA6bW92aWUubWt2","name":"movie.mkv",…}]}
curl -X POST -H 'content-type: application/json' -d '{"fileId":"cjA6bW92aWUubWt2"}' \
  http://127.0.0.1:8080/rpc/muxmultitool.media.v1.MediaService/StartPreview
# {"mediaId":"…","playlistUrl":"/media/…/hls/index.m3u8","durationSeconds":5400.0,"mode":"PREVIEW_MODE_TRANSCODE","segmentCount":2700}
```

### Timeline: thumbnails, waveform, subtitle cues

The cut editor's timeline is fed by three background analyses in `MediaService`, each a server stream that sends what is known at once and then every addition until the analysis ends (`muxmultitool_core::timeline`). Results are cached per file and reused until the file changes (size or modification time); a changed file starts over under a new id.

- `GetThumbnails` plans a sprite sheet (160 px wide tiles, 10 × 10 per sprite, at most 1200 tiles, at least 0.5 s apart) and generates it with one ffmpeg process. The sprites are images the browser fetches by URL, `/media/{id}/thumbs/{n}.jpg`, cacheable for a day. The response's `sheet` maps a time to a tile; files with more than 36 000 frames are decoded keyframes-only (`keyframes_only`), so a tile shows the last keyframe before its time.
- `GetWaveform` returns the peaks of one audio stream for a time window at a requested resolution (at most 8192 peaks), as `mins` and `maxs` in -1..1. ffmpeg measures 50 peaks per second once per stream (`astats`, reported on stderr, nothing on disk); every window is a downsample of that.
- `GetSubtitleCues` returns the cues of a text subtitle stream as plain text (tags and positioning dropped), converted by ffmpeg to WebVTT. Image-based subtitles (PGS, VobSub, DVB) are refused with `FAILED_PRECONDITION`.
- `file_id` is an id from `FilesService`, or the absolute-path form `StartPreview` takes. Sprites live under a `muxmultitool-timeline-*` folder with a random name in the system temporary folder, made with the first file; at most 16 files are cached, the least recently used is dropped beyond that, and everything is removed when the server stops.
- All three are server streams, so `curl` needs the Connect streaming envelope described under "Jobs" above.

### Editor setup and git hooks

`.editorconfig` sets tabs as the baseline (YAML and `.proto` use two spaces). `.vscode/` makes the oxc extension the formatter for `.ts` and `.vue`, turns off Vue (Official)'s formatter and sets tab indentation; accept the recommended extensions when VS Code asks.

Pre-commit hooks run the fast format and lint checks through [lefthook](https://lefthook.dev) (`lefthook.yml`). Install them once per clone:

```sh
cd web && npm ci && npx lefthook install
```

The hooks also need `typos` (`cargo install typos-cli --locked`), `committed` (`cargo install committed --locked`) and, for Rust files, the toolchain from `rust-toolchain.toml`. Run `typos` by hand to check spelling across the repo.

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org) (`feat(core): add the job queue`), because the release version is worked out from them. The rules are in `committed.toml`; the commit-msg hook and CI check them.

### CI

GitHub Actions runs the checks above on every pull request and on `master` (`.github/workflows/ci.yml`). The `changes` job looks at the changed paths and skips what they don't touch:

| Changed | Runs |
|---|---|
| `crates/core/**`, `crates/proto/**`, `Cargo.lock`, `Cargo.toml`, `rust-toolchain.toml`, `.github/**` | Everything |
| `crates/server/**`, `crates/desktop/**`, `Dockerfile`, the root `*.toml` configs | Backend checks |
| `web/**` | Frontend checks |
| `crates/server/**`, `crates/desktop/**`, `web/**` | Desktop installers (Windows x64, macOS arm64 and x64, Linux x64) |
| `crates/proto/**` | RPC contract checks (lint, format, breaking changes) |
| anything else (readme, docs) | Nothing |

The jobs: `codegen` runs `buf generate` once and hands the result to the others; `backend-lint`, `backend-test` (nextest with coverage, needs ffmpeg) and `backend-musl` (`cargo zigbuild` of the server for `x86_64-unknown-linux-musl`, so a C dependency can't slip in); `frontend` runs the `npm run ci` steps one by one, then the unit tests; `desktop` builds the installers (see "Desktop app"; switched off for now, it runs only when the repository variable `DESKTOP_BUILDS` is `true`); `contract` runs the buf checks; `commits` runs `committed` over the new commits. `CI` is the one status check to require in branch protection: it is green when every job passed or was skipped. Cargo builds are cached with `Swatinem/rust-cache`, npm with `actions/setup-node`.

A daily workflow (`.github/workflows/security.yml`) runs `cargo deny check advisories` and `npm audit`. A finding opens an issue that lists each advisory, the versions that fix it, the dependency it comes in through, whether it reaches the server, the desktop app or only the build, and the commands to run (`.github/scripts/security-report.mjs`). While the issue is open, later runs comment only when the findings change, and the first run on `master` that passes closes it. The container image has its own workflow, see "Container" below. A `v*` tag runs every job and ends with the GitHub release, see "Releases".

Without a GitHub remote, check the workflows with [actionlint](https://github.com/rhysd/actionlint) and run the steps' commands locally.

### Releases

A release is one manual run of the `Release` workflow (`.github/workflows/release.yml`, "Run workflow" on `master`). It does, in this order:

1. `git cliff --bumped-version` works out the next version from the Conventional Commits since the last `v*` tag (`cliff.toml`: a `feat` bumps the minor version, a `fix` the patch version, a breaking change the minor version before 1.0 and the major version after; the first release is `v0.1.0`). The optional `version` input overrides it.
2. `scripts/set-version.sh` writes the version into the Cargo workspace (`cargo set-version --workspace`: `Cargo.toml`, the path dependencies between the crates and `Cargo.lock`) and into `web/package.json` and `web/package-lock.json` (`npm version`). `crates/desktop/tauri.conf.json` has no `version` of its own: Tauri reads it from the crate, which inherits it from the workspace, and the script fails if someone adds one.
3. `git cliff --tag <version> --output CHANGELOG.md` regenerates the changelog, and the result is committed as `chore(release): v1.2.3`, tagged `v1.2.3` (the tag message is the release notes) and pushed to `master`.
4. The tag triggers `ci.yml`, which builds the desktop installers for Windows, macOS and Linux and then creates the GitHub release with git-cliff's notes for that version (`git cliff --current --strip all`) as the body and the installers attached, and `image.yml`, which publishes the container image as the version and `latest`. The release is published when every check passed; when one failed (the Linux bundling, until the Tauri alpha fixes it) it is left as a draft with whatever was built. A version with a suffix (`v1.0.0-rc.1`) is marked a pre-release.

The `dry_run` input is on by default: the run shows the next version, the notes and the files that would change in its job summary and commits nothing. Run it again with `dry_run` off to release.

**Token.** A push made with the workflow's own `GITHUB_TOKEN` starts no other workflow, so without more setup the release run starts `ci.yml` and `image.yml` on the new tag itself (`gh workflow run`). Add a `RELEASE_TOKEN` repository secret (a fine-grained personal access token with contents read and write, or a GitHub App token) and the tag push triggers them like any other push. Either way the token must be allowed to push to `master` if the branch is protected.

By hand, the same pieces: `git cliff --bumped-version` for the next version, `git cliff --bump --unreleased` for the notes it would publish, `scripts/set-version.sh 1.2.3` to write a version (needs `cargo install cargo-edit --locked` for `cargo set-version`). `cargo binstall git-cliff` or `cargo install git-cliff --locked` installs git-cliff.

### Settings

`SystemService/GetSettings` and `UpdateSettings` keep the user settings (the colour theme) on the server, so every browser tab and the desktop window see the same choice. The store is `core::settings`: a `Settings` value, written as `settings.json` in `--data-dir` when one is configured (the container mounts a volume there; the desktop app passes its app-data folder), kept in memory only otherwise. The frontend also remembers the theme in the browser, so the choice survives a page reload even without a data folder.

### Software bill of materials

`GET /sbom.cdx.json` is a [CycloneDX](https://cyclonedx.org) 1.6 JSON document naming everything the running instance is made of; the Settings page shows it and links to it for a download, and a scanner can read it next to the cargo-auditable data in the binary. Its root component is `muxmultitool` with the workspace version, and its `components` are:

- **The Rust crates compiled into the server** (`type` `library`, `purl` `pkg:cargo/<name>@<version>`, the manifest's `license` as an SPDX expression, the repository as an external reference). `crates/server/build.rs` records them at build time: it runs `cargo metadata --locked --offline --filter-platform <target>` through the `CARGO` cargo is running as and walks the `resolve` graph from the server package along the normal dependencies only (no `dev`, no `build`), so the list is the closure for the build target, not the workspace (`crates/server/build/crate_graph.rs`, which the library also compiles for its unit tests). The workspace crates themselves are left out; they are the application. Procedural macros run inside the compiler and leave nothing in the binary, so a proc-macro crate, and a crate reachable only through proc-macros (`syn`, `quote`, …), gets `"scope": "excluded"`, CycloneDX's “not reachable at runtime”; every other crate, and ffmpeg, gets `"scope": "required"`. Cargo build-dependencies stay out of the document. The result, the build time (`metadata.timestamp`, or `SOURCE_DATE_EPOCH` when set) and a serial number derived from them go to `OUT_DIR` and are embedded with `include_str!`. `cargo metadata` reads every manifest in the lock file, dev-dependencies included, so when a crate is missing from the local cache (a release build never downloads dev-dependencies) the script runs it again with the network; an air-gapped build runs `cargo fetch` first.
- **The direct npm dependencies of the frontend** (`purl` `pkg:npm/<name>@<version>`, a scoped name as `pkg:npm/%40scope/name@…`). `vite build` writes them to `sbom.web.json` in `web/dist` (the `webSbom` plugin in `web/vite.config.ts`, selection in `web/src/core/libs/webSbom.ts`): the `dependencies` and `devDependencies` of `web/package.json` at the versions `package-lock.json` installs, an alias under the real package name. The packages they pull in are not listed. `dependencies` are bundled into the page and get `"scope": "required"`; `devDependencies` (marked `dev` in the file) build, check or test it and get `"scope": "excluded"`. The server reads the file from the frontend folder when it answers. A frontend folder without the file lists no npm packages; that is not an error.
- **ffmpeg**, one `application` component with the version the capability check reports (`SystemService/GetCapabilities`, answered from its cache). It carries `GPL-3.0-or-later` only when the build's `configuration` line has both `--enable-gpl` and `--enable-version3`, as the bundled builds do; any other build is listed without a license rather than guessed. ffprobe is not listed separately.

The desktop app embeds the same server, so it serves the same document; the Tauri crates around the server are not in it.

The Settings page (`SettingsSbom.vue`, logic in `core/libs/sbom.ts`) splits the components into **Runtime** and **Build time** by that scope, and each into one collapsible section per kind (programs, Rust crates, npm packages) with its count; every section starts closed. A search over name and license opens the sections with matches, hides the rest and shows “n of m” per section; clearing it reopens what was open before. A document without `scope` (an older server) reads as all runtime.

```sh
curl -s http://127.0.0.1:8080/sbom.cdx.json | jq '{serialNumber, components: (.components | length), ffmpeg: (.components[] | select(.name == "ffmpeg") | .version)}'
# {"serialNumber":"urn:uuid:…","components":261,"ffmpeg":"9.1"}
```

### Frontend

The Vue app lives in `web/`. From there: `npm ci`, `npm run dev`, and `npm run ci` for the format, lint, type-check and build steps.

The preview player is `web/src/features/player/` (`<PlayerView file-id=…>`): hls.js on MediaSource wherever MSE decodes H.264/AAC, the browser's own HLS player only where MSE is absent, and a plain message where neither works (the engine rule from the TASK-4 spike, `lib/engine.ts`). It plays the file's preview session, steps frame by frame (frame rate from the stream report) and keyframe by keyframe (keyframe times are a prop; the cut service supplies them), plays or loops a range, shows the cues of a text subtitle track over the picture, and has fixed keyboard shortcuts (`lib/shortcuts.ts`, listed in the UI under the keyboard button or `?`). The Cut screen shows it for `/cut?file=<id>` until the timeline editor lands.

The Images screen (`/images?file=<id>`, or the first file of the selection; `web/src/features/images/`) shows the same player with three tabs beside it: Snapshot (the frame at the playhead from `GET /media/{id}/frame`, saved as PNG or JPEG by a snapshot job), Cover art (a cover-art job with that frame) and GIF (a video → GIF job within the limits the user states, with `GifService.EstimateGif` live, or GIF → MP4/WebM when the file is a GIF). The Crop screen (`/crop?file=<id>`) shows the player with the crop panel beside it: `CropService.PlanCrop` and `DetectBlackBars`, the bars drawn over the picture with draggable edges that snap to the crop unit, and the reason when the codec is not H.264/H.265. Options the ffmpeg build lacks are disabled from `SystemService.GetCapabilities`. Outputs are named next to the input, so the container offers them as a download from `GET /files/{id}` (the output's id is derived from the input's, `lib/outputs.ts`) and the desktop app shows them in their folder instead.

Icons are [Phosphor](https://phosphoricons.com) (`@iconify-json/ph`) through unplugin-icons and its resolver in unplugin-vue-components: write `<i-ph-folder class="size-4" />` in a template, with no import; the build pulls in only the icons used, and `src/components.d.ts` types them. Phosphor's other weights are the same name with a suffix (`<i-ph-play-fill />`). The app's own icons are the `mmt` collection in `vite.config.ts` (`<i-mmt-combine />`: Phosphor's tree-view turned a quarter to the left and mirrored). An icon picked at runtime is a `v-if` chain of such tags (as in the nav rail), not a component map.

The Settings page (`web/src/pages/settings.vue`) has one tab per section, and the URL hash names the open tab (`/settings#sbom`; `SETTINGS_TABS` and `settingsTab` in `core/libs/navigation.ts`), so a link or a reload opens the same tab. The tabs are the appearance pickers, the Help text (one line per screen, in `web/locales/en.json` under `pages.settings.help`), the About section (version, commit and build time from vite-plugin-meta-info, the license, the ffmpeg build, "Copy version info") and the software bill of materials (`SettingsSbom.vue`, fed by `useSbom` from `GET /sbom.cdx.json`). The top bar has no menu: the jobs indicator and the theme toggle are all that is left of it.

Themes are palette files in `web/src/core/themes/families/`, one per family, registered in `web/src/core/themes/index.ts`. A palette gives each variant its official colours; the semantic `--mmt-*` tokens that every component uses through Tailwind are derived from them at runtime, nudged just far enough for WCAG AA contrast. `npx vitest run src/core/themes` checks every variant.

### Desktop app

`crates/desktop` is the Tauri app for Windows (WebView2), macOS (WKWebView) and Linux (Tauri's CEF runtime, a bundled Chromium; see "Linux" below). It runs the same server in its own process on `127.0.0.1` with a random port and opens its window on that URL, so the frontend calls its own origin exactly as in the container; there is no separate backend process, and closing the window stops the server, which kills every running ffmpeg job. The frontend's only Tauri calls are the native file dialogs behind `pickFiles()` and `pickSavePath()` (`web/src/core/libs/filePicker.ts`), opening external links in the system browser (`externalLink.ts`) and showing an output in its folder (`showInFolder.ts`); `crates/desktop/capabilities/main.json` allows exactly those plugin commands, for the server's origin only (`http://127.0.0.1:*`). The server runs with `Config::desktop` set, so the absolute paths the dialogs return are accepted and the server answers only requests whose `Host` names it (`127.0.0.1`, `localhost` or `[::1]`, with the bound port when one is given; anything else is `421 Misdirected Request`): a page on another origin whose DNS name is re-pointed at `127.0.0.1` after it loaded (DNS rebinding) would otherwise reach the server with same-origin requests. The container has no such check, because the name it is reached under is whatever it is deployed behind (a reverse proxy, a compose service name, a LAN address). The server also runs with the app-data folder as `Config::data_dir` (`%APPDATA%\io.github.jogai.muxmultitool` on Windows, `~/Library/Application Support/io.github.jogai.muxmultitool` on macOS, `~/.local/share/io.github.jogai.muxmultitool` on Linux), so the theme persists.

The Tauri crates are pinned to the 3.0.0 alpha named in the architecture doc (`tauri`, `tauri-build`, `tauri-runtime-wry`, `tauri-runtime-cef`, `tauri-plugin-dialog`, `tauri-plugin-opener`) together with `@tauri-apps/cli` in `web/package.json`; bump them together. The duplicate crate versions the alpha drags in are listed in `deny.toml` with reasons.

**Linux.** The shell is Tauri's CEF runtime (`tauri-runtime-cef`, which pins the CEF binary distribution through the `cef` crate), chosen over WebKitGTK for its video playback (architecture doc, "Desktop specifics"). It sits behind the crate's `cef` cargo feature: a plain Linux build of the workspace (the backend checks, the container) does not need the GTK 4 development libraries or the 330 MB CEF download that the feature brings in, and the binary is then a stub that says so. `crates/desktop/tauri.linux.conf.json` turns the feature on for `tauri build` and `tauri dev`, which also makes the Tauri CLI ship the CEF files in the bundles; `cargo run -p muxmultitool-desktop --features cef` does the same by hand. Prerequisites on Debian/Ubuntu: `libgtk-4-dev` (GTK 4.14 or newer) for the window, `patchelf strace xvfb dbus-x11 binutils file` for the AppImage bundler. The `cef-dll-sys` build script downloads CEF into `$CEF_PATH` (the Tauri CLI sets it to `~/.cache/tauri-cef`; set it yourself for a plain cargo build, otherwise it lands in the target folder) and copies the runtime files (`libcef.so`, resources, locales) next to the binary; the binary finds them through an `$ORIGIN` rpath. CEF starts the same executable again for its renderer, GPU and utility processes; `main.rs` hands those over to CEF (`#[cef_entry_point]`) before the app starts. The file dialogs use the XDG desktop portal (`rfd` over D-Bus) because GTK 3, the dialog plugin's default, cannot share a process with GTK 4; a desktop needs `xdg-desktop-portal` with a backend (GNOME, KDE, GTK) for them to appear. The deb installs the binary in `/usr/share/MuxMultiTool/` next to `libcef.so` with a symlink in `/usr/bin/`, and the sidecars in `/usr/bin/`; `backend::sidecar_dir` knows that layout.

Build an installer:

1. `cd web && npm ci && npm run build`: the frontend, bundled as the `web/` resource.
2. `crates/desktop/scripts/fetch-sidecars.sh <target>` downloads the pinned GPL ffmpeg and ffprobe builds for the target triple into `crates/desktop/binaries/` (git-ignored): gyan.dev's "essentials" build for Windows, the mwader/static-ffmpeg image layer for Linux x64 and arm64, Martin Riedl's static builds for macOS arm64 and x64, each checked against its SHA-256.
3. `cd web && TAURI_APP_PATH=../crates/desktop npx tauri build --target <target>` writes the NSIS installer, the `.app` and `.dmg`, or the `.deb` and `.AppImage` to `target/<target>/release/bundle/`. `tauri.conf.json` has no `version`: it inherits the workspace version from `Cargo.toml`.

For development, `cargo run -p muxmultitool-desktop` (on Linux with `--features cef`) after `npm run build` is enough: without a bundle the app serves `web/dist` (or `MMT_FRONTEND_DIR`), and `MMT_FFMPEG` and `MMT_FFPROBE` point at an installed ffmpeg when the sidecars are not fetched. Logs go to stderr, filtered by `RUST_LOG`.

CI (the `desktop` job) builds the installers for the four targets on every change to the desktop crate, the server or the frontend, prints the bundle sizes in the job summary and uploads the bundles as workflow artifacts. **Release blockers:**

- **macOS signing and notarization** run in CI when the repository secrets `APPLE_CERTIFICATE` (base64 `.p12`), `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD` (an app-specific password) and `APPLE_TEAM_ID` exist. They do not yet: the `.dmg` is unsigned and Gatekeeper refuses it until they are added.
- **Windows signing** is not set up: there is no code-signing certificate. Configure `bundle.windows.signCommand` (for example Azure Trusted Signing) or `certificateThumbprint` in `tauri.conf.json` once there is one; until then SmartScreen warns about the installer.
- **Preview playback in WebView2, WKWebView and CEF** still needs the manual test from the HLS spike on real machines (architecture doc, "HLS playback spike"). The Linux app has not been started on a desktop at all yet: the CEF alpha, the portal dialogs and the deb and AppImage layouts are built and documented, not run (architecture doc, "Linux desktop app as built").
- **Linux bundling fails with this Tauri alpha:** the deb and AppImage bundlers copy ANGLE libraries that the Linux CEF distribution does not contain, so `tauri build` stops after the compile (architecture doc, "Linux desktop app as built", issue 1). Needs a bundler fix upstream and a version bump.

### AUR package

Arch Linux gets the Linux app as [`muxmultitool-bin`](https://aur.archlinux.org/packages/muxmultitool-bin) on the AUR, published by `.github/workflows/aur.yml`. It does not use the Tauri bundler (which fails, see above): it builds the app with `cargo build --release -p muxmultitool-desktop --features cef,tauri/custom-protocol`, packs it in the layout of the Debian package and attaches that tarball (`muxmultitool-<version>-linux-x86_64.tar.zst`) to the GitHub release:

- `/usr/share/MuxMultiTool/`: the executable next to `libcef.so` and the rest of the CEF runtime, with `/usr/bin/muxmultitool` as a symlink;
- `/usr/lib/MuxMultiTool/web/`: the frontend, where Tauri looks for resources;
- the desktop entry and the icons. ffmpeg and ffprobe are not bundled: the package depends on Arch's `ffmpeg`, which `backend::sidecar_dir` finds in `/usr/bin/`.

The workflow then renders `packaging/aur/PKGBUILD.in` with the version and the tarball's SHA-256, test-builds it with makepkg in an Arch container and pushes the PKGBUILD and `.SRCINFO` to the AUR. It runs when a GitHub release is published (a draft starts nothing until it is published; pre-releases are skipped) and by hand (`gh workflow run aur.yml -f tag=v1.2.0`) for an existing release. Setup, once: an AUR account with an SSH key, the private key as the `AUR_SSH_PRIVATE_KEY` repository secret, and the `AUR_USERNAME` and `AUR_EMAIL` repository variables for the AUR commits. The first push creates the package. Like the other Linux bundles, the package is built and checked for its layout but has not been run on a desktop yet.

## Container

The container is the self-hosted way to run MuxMultiTool: the static musl `server` binary next to a static GPL ffmpeg, published for `linux/amd64` and `linux/arm64` as `ghcr.io/jogai/muxmultitool`. There is no authentication; keep the port on a trusted network.

```sh
docker run -d --name muxmultitool -p 8080:8080 \
  -v /srv/media:/media -v muxmultitool-data:/data \
  ghcr.io/jogai/muxmultitool:latest
```

`compose.yaml` is the same as a compose file, with several media folders, a tmpfs for the preview segments and the health check spelled out.

| Purpose | Mount or variable | Default in the image |
|---|---|---|
| Media folders: what the app may read and write (outputs go next to the sources) | mount under `/media`; list several in `MMT_MEDIA_ROOTS`, comma-separated | `MMT_MEDIA_ROOTS=/media` |
| Settings (`settings.json`) | a volume at `MMT_DATA_DIR` | `MMT_DATA_DIR=/data` |
| Preview segments and thumbnail sprites | `TMPDIR`; mount a tmpfs there to keep them off the disk | `TMPDIR=/tmp` |
| Port | `MMT_PORT`, and publish it with `-p` | `8080`, listening on `0.0.0.0` (`MMT_LISTEN`) |
| Parallel jobs | `MMT_JOBS` | `1` |
| Log level | `RUST_LOG` | `info` |
| ffmpeg, ffprobe | `MMT_FFMPEG`, `MMT_FFPROBE` | the bundled `/usr/local/bin/ffmpeg` and `ffprobe` |

The server runs as uid/gid `65532` (no root). Media folders must be writable by that id, or run the container with `--user` set to the folders' owner. Any other setting from "Running the server" works the same way.

**Health check.** The image's `HEALTHCHECK` runs `muxmultitool-server health`, which calls the health RPC (`SystemService/GetHealth`) on the configured port and exits 0 when it answers OK; there is no separate health endpoint. `docker inspect --format '{{.State.Health.Status}}' muxmultitool` shows the result, and `docker exec muxmultitool /usr/local/bin/muxmultitool-server health` runs it by hand.

**Stopping.** The server is PID 1 and handles `SIGTERM`, what `docker stop` sends: every running job is cancelled, its ffmpeg process killed and waited for, in-flight requests finish, preview files are removed, and the process exits 0. That takes well under a second; `stop_grace_period` in `compose.yaml` only matters for a disk that is slow to flush. Queued jobs are not kept across a restart.

**What is in the image.** Only the server binary, `ffmpeg` and `ffprobe` with their fontconfig files and CA bundle, the built frontend and empty `/media`, `/data` and `/tmp` folders on `scratch`: no shell, no package manager, no libc. `docker exec` therefore only runs the server binary itself. The ffmpeg build is [mwader/static-ffmpeg](https://github.com/wader/static-ffmpeg), a fully static musl build configured `--enable-gpl --enable-version3` with x264, published for both architectures and pinned by digest in the `Dockerfile`. (The BtbN linux builds link glibc dynamically, so they would need a glibc base image; a hardware-encoding image on Debian with jellyfin-ffmpeg and the GPU drivers is a later, separate image.) The capability check (`SystemService/GetCapabilities`) runs against the bundled build at startup and in the image's CI smoke test. `GET /sbom.cdx.json` lists what the image is made of as a CycloneDX document (see "Software bill of materials"): the Rust crates in the server binary, the npm packages in the frontend and the ffmpeg build; scanners can also read the cargo-auditable data in the binary (see "Labels").

**Labels.** Besides the OCI `title`, `description`, `source`, `licenses` and `base.name` labels, a published image carries `org.opencontainers.image.revision` (the commit), `org.opencontainers.image.version` and `org.muxmultitool.build-hash`, a hash of everything that goes into the image (the `crates/` and `web/` trees, `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, `Dockerfile`, `.dockerignore`, the image workflow). The server binary is built with cargo-auditable, so `rust-audit-info /usr/local/bin/muxmultitool-server` (or an image scanner such as Trivy) lists the Rust crates and their versions. The libraries linked into the static ffmpeg are invisible to scanners; their versions are in `/usr/local/share/muxmultitool/ffmpeg-versions.json`, copied from the ffmpeg image.

**Building the image.** The `Dockerfile` assembles, it does not compile: it takes the server binaries from `dist/amd64/` and `dist/arm64/` and the frontend from `web/dist/` (`.dockerignore` excludes everything else), so one `buildx` run produces both platforms without emulation. After the code generation setup above:

```sh
cargo install --locked cargo-zigbuild cargo-auditable   # zig must be on the PATH
cargo auditable zigbuild --release --locked -p muxmultitool-server \
  --target x86_64-unknown-linux-musl --target aarch64-unknown-linux-musl
mkdir -p dist/amd64 dist/arm64
cp target/x86_64-unknown-linux-musl/release/muxmultitool-server dist/amd64/
cp target/aarch64-unknown-linux-musl/release/muxmultitool-server dist/arm64/
(cd web && npm ci && npm run build)
docker buildx build --platform linux/amd64,linux/arm64 -t muxmultitool .
```

`.github/workflows/image.yml` runs exactly this on pull requests (build, smoke test, Trivy scan), publishes `edge` from `master`, the version and `latest` from a `v*` tag, and rebuilds weekly as a safety net. A push to `master` whose build hash matches the last published `edge` image publishes nothing. `hadolint Dockerfile` and `actionlint` check the files without Docker.

## License

MuxMultiTool is licensed under the [GNU General Public License v3.0 or later](https://www.gnu.org/licenses/gpl-3.0.html).

SPDX-License-Identifier: GPL-3.0-or-later
