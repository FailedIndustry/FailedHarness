// A harness session's screen: a private headless desktop in a sandbox with no network, with its
// stream server and its recorder. The harness's run reaches it only through two socket files.
import { HarnessError, type HarnessDoctorRow } from "@t3tools/contracts/harness";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";

const SCREEN_WIDTH = 1280;
const SCREEN_HEIGHT = 720;
const STREAM_FPS = 60;
const RECORD_FPS = 30;
const SELKIES_VERSION = "2.2.1";
const SELKIES_SHA256 = "07b1035e99c2857f4d22ebdd16d1934de43b8d2856fabd8a759e8badbacc8573";

const DESKTOP_START_TIMEOUT = "1 minute";
const RECORDER_START_TIMEOUT = "20 seconds";
// The recorder gets eight seconds to finish its file before the desktop goes.
const STOP_TIMEOUT = "15 seconds";

/**
 * Runs inside the sandbox. Says `display`, `ready`, `recording <unix seconds>`, `failed <why>`
 * on standard output; takes `record` and `stop` on standard input, whose end also stops it.
 */
const SCREEN_SCRIPT = `set -uo pipefail
umask 077
export XDG_RUNTIME_DIR=/run/screen XDG_SESSION_TYPE=wayland
export WLR_BACKENDS=headless WLR_LIBINPUT_NO_DEVICES=1 LIBSEAT_BACKEND=noop
export LD_LIBRARY_PATH=/tools/usr/lib
say() { printf '%s\\n' "$*"; }
pids=(); recorder=
finish() {
    trap - EXIT
    if [[ -n $recorder ]]; then
        kill -INT "$recorder" 2>/dev/null
        for _ in {1..80}; do kill -0 "$recorder" 2>/dev/null || break; sleep .1; done
        kill "$recorder" 2>/dev/null; wait "$recorder" 2>/dev/null
    fi
    for pid in "\${pids[@]}"; do kill "$pid" 2>/dev/null; done
}
trap finish EXIT
fail() { say "failed $1"; exit 1; }
cat >/tmp/sway.conf <<CONF
output HEADLESS-1 resolution \${SCREEN_WIDTH}x\${SCREEN_HEIGHT} position 0 0
xwayland force
default_border none
default_floating_border none
focus_follows_mouse no
for_window [class=".*"] fullscreen enable
CONF
shopt -s nullglob
nodes=(/dev/dri/renderD*)
dri=\${nodes[0]:-}
if [[ -n $dri ]]; then export WLR_RENDER_DRM_DEVICE=$dri; else export WLR_RENDERER=pixman; fi
/tools/usr/bin/sway -c /tmp/sway.conf >/out/sway.log 2>&1 &
sway=$!; pids+=("$sway")
for _ in {1..400}; do
    wayland=("$XDG_RUNTIME_DIR"/wayland-[0-9]); x11=(/tmp/.X11-unix/X[0-9]*)
    [[ -S \${wayland[0]:-} && -S \${x11[0]:-} ]] && break
    kill -0 "$sway" 2>/dev/null || fail "the desktop exited as it started; see sway.log"
    sleep .05
done
[[ -S \${wayland[0]:-} && -S \${x11[0]:-} ]] || fail "the desktop did not come up; see sway.log"
export WAYLAND_DISPLAY=\${wayland[0]##*/} DISPLAY=:\${x11[0]##*/X}
unset WLR_RENDER_DRM_DEVICE
say "display \${wayland[0]##*/} \${x11[0]##*/}"
if [[ -n \${SCREEN_STREAM_PATH:-} ]]; then
    dri_args=(); [[ -n $dri ]] && dri_args=(--render-dri="$dri" --encode-dri="$dri")
    # The DPI is pinned: a high-density viewer would otherwise rescale the desktop as it
    # connects, which ends the recorder and resizes the game under the player.
    /tools/selkies/${SELKIES_VERSION}/bin/python3 -I -m selkies --mode=websockets --wayland=true \\
        --wayland-host-display="$WAYLAND_DISPLAY" --unix-socket="$XDG_RUNTIME_DIR/stream.sock" \\
        --subfolder="$SCREEN_STREAM_PATH" --frame-ancestors=self,t3code://app \\
        --enable-basic-auth=false --enable-dual-mode=false --enable-resize=false \\
        --manual-width="$SCREEN_WIDTH" --manual-height="$SCREEN_HEIGHT" --scaling-dpi=96 \\
        --framerate=${STREAM_FPS} \\
        "\${dri_args[@]}" --audio-enabled=false --gamepad-enabled=false --file-transfers= \\
        --command-enabled=false --printing-enabled=false --enable-sharing=false >/out/stream.log 2>&1 &
    stream=$!; pids+=("$stream")
    code=
    for _ in {1..300}; do
        code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 1 --unix-socket "$XDG_RUNTIME_DIR/stream.sock" "http://localhost$SCREEN_STREAM_PATH" || :)
        [[ $code == 200 ]] && break
        kill -0 "$stream" 2>/dev/null || fail "the stream server exited as it started; see stream.log"
        sleep .1
    done
    [[ $code == 200 ]] || fail "the stream server did not answer; see stream.log"
fi
say ready
record() {
    date +%s.%N >/out/recording.started
    /tools/usr/bin/wf-recorder -y -o HEADLESS-1 -f /out/recording.mkv -r ${RECORD_FPS} "$@" >>/out/recorder.log 2>&1 &
    recorder=$!
}
while :; do
    if read -r -t 0.2 verb; then
        case $verb in
            record)
                if [[ -z $recorder ]]; then
                    # The GPU encoder first: software x264 costs a third of a core for the whole session.
                    if [[ -n $dri ]]; then
                        record -c h264_vaapi -d "$dri" -p rc_mode=CQP -p qp=24
                        sleep 1; kill -0 "$recorder" 2>/dev/null || recorder=
                    fi
                    [[ -n $recorder ]] || record -c libx264 -x yuv420p -p preset=veryfast -p crf=24
                    say "recording $(cat /out/recording.started)"
                fi ;;
            stop) break ;;
        esac
    elif (( $? <= 128 )); then break
    fi
    for pid in "\${pids[@]}"; do kill -0 "$pid" 2>/dev/null || fail "the desktop or its stream server exited; see sway.log and stream.log"; done
    if [[ -n $recorder ]]; then kill -0 "$recorder" 2>/dev/null || fail "the recorder exited; see recorder.log"; fi
done
finish
`;

/**
 * Fills the tools folder given as `$1`: sway, grim and wf-recorder from Arch's signed packages,
 * unpacked privately, and the pinned Selkies release. Nothing is installed system-wide.
 */
const SETUP_SCRIPT = `set -euo pipefail
tools=$1
mkdir -p "$tools/pkg"
missing=()
for name in sway grim wf-recorder; do [[ -x $tools/usr/bin/$name ]] || missing+=("$name"); done
if (( \${#missing[@]} )); then
    if ! command -v pacman >/dev/null; then
        echo "T3 Code can fetch sway, grim and wf-recorder only on Arch Linux. Put them under $tools/usr (bin and lib), or set T3CODE_SCREEN_TOOLS to a folder that has them." >&2
        exit 1
    fi
    pacman -Sp "\${missing[@]}" | while read -r url; do
        [[ $url == *wayland-protocols* ]] && continue
        archive=$tools/pkg/\${url##*/}
        if [[ ! -e $archive ]]; then
            curl -fsSL --max-time 600 -o "$archive.part" "$url"
            curl -fsSL --max-time 60 -o "$archive.sig" "$url.sig"
            if ! pacman-key --verify "$archive.sig" "$archive.part" >/dev/null 2>&1; then
                rm -f "$archive.part" "$archive.sig"
                echo "Refused \${url##*/}: its package signature does not verify." >&2
                exit 1
            fi
            mv "$archive.part" "$archive"
        fi
        bsdtar -xf "$archive" -C "$tools" usr
    done
fi
selkies=$tools/selkies/${SELKIES_VERSION}
if [[ ! -x $selkies/bin/python3 ]]; then
    archive=$tools/pkg/selkies-${SELKIES_VERSION}-x86_64.pkg.tar.zst
    curl -fsSL --max-time 600 -o "$archive" "https://github.com/selkies-project/selkies/releases/download/${SELKIES_VERSION}/selkies-${SELKIES_VERSION}-x86_64.pkg.tar.zst"
    if ! echo "${SELKIES_SHA256}  $archive" | sha256sum -c --quiet - >/dev/null 2>&1; then
        rm -f "$archive"
        echo "Refused the Selkies ${SELKIES_VERSION} download: it is not the pinned release." >&2
        exit 1
    fi
    rm -rf "$selkies.part"; mkdir -p "$selkies.part"
    bsdtar -xf "$archive" -C "$selkies.part" --strip-components 2 opt/selkies
    mv "$selkies.part" "$selkies"
    rm -f "$archive"
fi
if ! "$selkies/bin/python3" -I -c 'import selkies' 2>/dev/null; then
    echo "Selkies ${SELKIES_VERSION} does not run with this system's Python; it is built for Python 3.14." >&2
    exit 1
fi
`;

export interface Screen {
  /** What the harness's run, and an agent's own commands, need to reach the desktop. */
  readonly env: Readonly<Record<string, string>>;
  /** The stream server's Unix socket; null for a screen without a stream. */
  readonly streamSocket: string | null;
  /** Completes once the stream answers; at once for a screen without one. */
  readonly streamReady: Effect.Effect<void>;
  /** Starts the recording and answers with when it began, in Unix seconds. */
  readonly record: Effect.Effect<number, HarnessError>;
  /** Completes with the reason if the desktop, its stream or its recorder dies. */
  readonly failed: Effect.Effect<string>;
  /** When the screenshot helper was last used, in epoch milliseconds. */
  readonly lastScreenshotAt: Effect.Effect<Option.Option<number>>;
}

export class HarnessScreen extends Context.Service<
  HarnessScreen,
  {
    /** What a session's screen needs on this machine. */
    readonly doctor: Effect.Effect<ReadonlyArray<HarnessDoctorRow>>;
    /** Fetches the desktop tools and the stream server into T3 Code's own folder. */
    readonly setup: Effect.Effect<void, HarnessError>;
    /** `streamPath` is the folder the stream is served under; null starts no stream. */
    readonly open: (input: {
      readonly sessionId: string;
      readonly sessionPath: string;
      readonly streamPath: string | null;
    }) => Effect.Effect<Screen, HarnessError, Scope.Scope>;
  }
>()("t3/harness/HarnessScreen") {}

const unavailable = (detail: string) => new HarnessError({ reason: "unavailable", detail });

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** The sandbox: the system's `/usr` read-only, the GPU, and nothing of the network or home. */
const screenSandboxArgs = (input: {
  readonly runtime: string;
  readonly sessionPath: string;
  readonly tools: string;
  readonly streamPath: string | null;
}): ReadonlyArray<string> =>
  [
    ["--unshare-all", "--die-with-parent", "--new-session", "--clearenv"],
    ["--ro-bind", "/usr", "/usr"],
    ["lib", "lib64"].flatMap((name) => ["--symlink", "usr/lib", `/${name}`]),
    ["bin", "sbin"].flatMap((name) => ["--symlink", "usr/bin", `/${name}`]),
    [
      "fonts",
      "ld.so.cache",
      "alternatives",
      "vulkan",
      "localtime",
      "passwd",
      "group",
      "machine-id",
      "glvnd",
      "OpenCL",
    ].flatMap((name) => ["--ro-bind-try", `/etc/${name}`, `/etc/${name}`]),
    ["--proc", "/proc", "--dev", "/dev", "--dev-bind-try", "/dev/dri", "/dev/dri"],
    ["/sys/devices", "/sys/dev", "/sys/class/drm"].flatMap((folder) => [
      "--ro-bind-try",
      folder,
      folder,
    ]),
    ["--tmpfs", "/tmp", "--tmpfs", "/run", "--dir", "/tmp/home"],
    ["--bind", `${input.runtime}/run`, "/run/screen"],
    ["--bind", `${input.runtime}/x11`, "/tmp/.X11-unix"],
    ["--bind", input.sessionPath, "/out"],
    ["--ro-bind", input.tools, "/tools"],
    ["--setenv", "HOME", "/tmp/home"],
    ["--setenv", "PATH", "/usr/bin"],
    ["--setenv", "LANG", "C.UTF-8"],
    ["--setenv", "SCREEN_WIDTH", String(SCREEN_WIDTH)],
    ["--setenv", "SCREEN_HEIGHT", String(SCREEN_HEIGHT)],
    input.streamPath === null ? [] : ["--setenv", "SCREEN_STREAM_PATH", input.streamPath],
    ["--", "/bin/bash", "-c", SCREEN_SCRIPT],
  ].flat();

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const processes = yield* ProcessRunner.ProcessRunner;
  const hostEnvironment = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;

  // The owner can point at tools a machine already has instead of fetching them again.
  const tools =
    hostEnvironment.T3CODE_SCREEN_TOOLS || path.join(config.stateDir, "harness", "screen-tools");
  const selkiesPython = path.join(tools, "selkies", SELKIES_VERSION, "bin", "python3");
  // Unix socket paths hold 107 bytes, which the state folder's own depth can use up.
  const runtimeRoot = hostEnvironment.XDG_RUNTIME_DIR || "/tmp";

  const runs = (command: string, args: ReadonlyArray<string>) =>
    processes.run({ command, args, env: hostEnvironment, timeout: "20 seconds" }).pipe(
      Effect.map((result) => result.code === 0),
      Effect.orElseSucceed(() => false),
    );

  const row = (
    id: string,
    name: string,
    ready: boolean,
    detail: string,
    instructions: string,
  ): HarnessDoctorRow =>
    ready
      ? { id, name, state: "present", detail }
      : { id, name, state: "missing", detail, instructions };

  const doctor: HarnessScreen["Service"]["doctor"] = Effect.gen(function* () {
    if (hostPlatform !== "linux") {
      return [
        row(
          "t3-screen",
          "Session screen",
          false,
          "T3 Code runs a harness session's private desktop only on Linux.",
          "Run this project's sessions from a T3 Code server on Linux.",
        ),
      ];
    }
    const fromSetup = "Run setup: T3 Code fetches it into its own folder.";
    const present = (name: string) =>
      fileSystem
        .exists(path.join(tools, "usr", "bin", name))
        .pipe(Effect.orElseSucceed(() => false));
    const [sandbox, setpriv, xwayland, sway, grim, recorder, selkies] = yield* Effect.all(
      [
        runs("bwrap", ["--unshare-all", "--ro-bind", "/", "/", "true"]),
        runs("setpriv", ["--version"]),
        runs("Xwayland", ["-version"]),
        present("sway"),
        present("grim"),
        present("wf-recorder"),
        runs(selkiesPython, ["-I", "-c", "import selkies"]),
      ],
      { concurrency: "unbounded" },
    );
    return [
      row(
        "t3-sandbox",
        "bubblewrap",
        sandbox,
        "the sandbox a session's desktop runs in",
        "Install bubblewrap and allow unprivileged user namespaces (on Arch: pacman -S bubblewrap).",
      ),
      row(
        "t3-setpriv",
        "setpriv",
        setpriv,
        "ends a session's game if T3 Code dies",
        "Install util-linux.",
      ),
      row(
        "t3-xwayland",
        "Xwayland",
        xwayland,
        "the X11 side of a session's desktop",
        "Install Xwayland (on Arch: pacman -S xorg-xwayland).",
      ),
      row(
        "t3-desktop",
        "sway, grim, wf-recorder",
        sway && grim && recorder,
        `a session's desktop, screenshots and recording, in ${tools}`,
        fromSetup,
      ),
      row(
        "t3-stream",
        `Selkies ${SELKIES_VERSION}`,
        selkies,
        `the stream a person plays through, in ${tools}`,
        fromSetup,
      ),
    ];
  });

  const setup: HarnessScreen["Service"]["setup"] = Effect.gen(function* () {
    if (hostPlatform !== "linux") return;
    const result = yield* processes
      .run({
        command: "bash",
        args: ["-c", SETUP_SCRIPT, "screen-setup", tools],
        env: hostEnvironment,
        timeout: "30 minutes",
        maxOutputBytes: 64 * 1024,
        outputMode: "truncate",
      })
      .pipe(
        Effect.mapError((cause) =>
          unavailable(`T3 Code could not fetch the session screen's tools: ${cause.message}`),
        ),
      );
    if (result.code !== 0) {
      const reason = result.stderr.trim().split("\n").slice(-3).join("\n").slice(-600);
      return yield* unavailable(
        `T3 Code could not fetch the session screen's tools: ${reason || "the installer printed no reason."}`,
      );
    }
  }).pipe(Effect.withSpan("HarnessScreen.setup"));

  const open: HarnessScreen["Service"]["open"] = Effect.fn("HarnessScreen.open")(function* (input) {
    if (hostPlatform !== "linux") {
      return yield* unavailable("T3 Code runs a harness session's private desktop only on Linux.");
    }
    const runtime = path.join(
      runtimeRoot,
      `t3s-${input.sessionId.replaceAll(/[^A-Za-z0-9]/g, "").slice(0, 8)}`,
    );
    yield* Effect.acquireRelease(
      Effect.forEach(["run", "x11"], (name) =>
        fileSystem.makeDirectory(path.join(runtime, name), { recursive: true, mode: 0o700 }),
      ).pipe(
        Effect.mapError(() => unavailable(`Could not create the screen's folder ${runtime}.`)),
      ),
      () => fileSystem.remove(runtime, { recursive: true, force: true }).pipe(Effect.ignore),
    );

    const display = yield* Deferred.make<{ readonly wayland: string; readonly x11: string }>();
    const streamReady = yield* Deferred.make<void>();
    const recording = yield* Deferred.make<number>();
    const failed = yield* Deferred.make<string>();
    const commands = yield* Queue.unbounded<string>();

    const child = yield* spawner
      .spawn(
        ChildProcess.make("bwrap", screenSandboxArgs({ ...input, runtime, tools }), {
          env: hostEnvironment,
          extendEnv: false,
          stderr: "ignore",
          forceKillAfter: "5 seconds",
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          unavailable(`The session's desktop could not start: ${cause.message}`),
        ),
      );
    // Added after the spawn, so it runs before the spawner ends the sandbox the hard way.
    yield* Effect.addFinalizer(() =>
      Queue.offer(commands, "stop\n").pipe(
        Effect.andThen(child.exitCode),
        Effect.timeout(STOP_TIMEOUT),
        Effect.ignore,
      ),
    );
    yield* Stream.fromQueue(commands).pipe(
      Stream.encodeText,
      Stream.run(child.stdin),
      Effect.ignore,
      Effect.forkScoped,
    );
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => {
        const [word, ...words] = line.trim().split(" ");
        const rest = words.join(" ");
        if (word === "display") {
          const [wayland, x11] = rest.split(" ");
          return wayland && x11 ? Deferred.succeed(display, { wayland, x11 }) : Effect.void;
        }
        if (word === "ready") return Deferred.succeed(streamReady, undefined);
        if (word === "recording") return Deferred.succeed(recording, Number(rest));
        if (word === "failed") return Deferred.succeed(failed, rest);
        return Effect.void;
      }),
      Effect.ignore,
      // Its output ending without a reason is the sandbox itself dying.
      Effect.andThen(Deferred.succeed(failed, "the session's desktop exited")),
      Effect.forkScoped,
    );

    const failure = Deferred.await(failed).pipe(
      Effect.flatMap((reason) =>
        Effect.fail(unavailable(`The session's screen failed: ${reason}.`)),
      ),
    );
    const sockets = yield* Deferred.await(display).pipe(
      Effect.raceFirst(failure),
      Effect.timeoutOrElse({
        duration: DESKTOP_START_TIMEOUT,
        orElse: () => Effect.fail(unavailable("The session's desktop did not start in a minute.")),
      }),
    );

    const wayland = path.join(runtime, "run", sockets.wayland);
    const activity = path.join(runtime, "activity");
    const screenshot = path.join(runtime, "screenshot");
    yield* fileSystem
      .writeFileString(
        screenshot,
        [
          "#!/bin/sh",
          "# Writes a PNG of this session's desktop to the path given.",
          `: >${shellQuote(activity)}`,
          `exec env LD_LIBRARY_PATH=${shellQuote(path.join(tools, "usr", "lib"))} WAYLAND_DISPLAY=${shellQuote(wayland)} ${shellQuote(path.join(tools, "usr", "bin", "grim"))} -o HEADLESS-1 -t png "$1"`,
          "",
        ].join("\n"),
        { mode: 0o700 },
      )
      .pipe(Effect.mapError(() => unavailable("Could not write the session's screenshot helper.")));

    return {
      env: {
        DISPLAY: path.join(runtime, "x11", sockets.x11),
        WAYLAND_DISPLAY: wayland,
        T3CODE_SCREEN_SIZE: `${SCREEN_WIDTH}x${SCREEN_HEIGHT}`,
        T3CODE_SCREENSHOT: screenshot,
      },
      streamSocket: input.streamPath === null ? null : path.join(runtime, "run", "stream.sock"),
      streamReady: Deferred.await(streamReady),
      record: Queue.offer(commands, "record\n").pipe(
        Effect.andThen(Deferred.await(recording)),
        Effect.raceFirst(failure),
        Effect.timeoutOrElse({
          duration: RECORDER_START_TIMEOUT,
          orElse: () =>
            Effect.fail(unavailable("The session's recorder did not start; see recorder.log.")),
        }),
      ),
      failed: Deferred.await(failed),
      lastScreenshotAt: fileSystem.stat(activity).pipe(
        Effect.map((info) => Option.map(info.mtime, (time) => time.getTime())),
        Effect.orElseSucceed(() => Option.none<number>()),
      ),
    } satisfies Screen;
  });

  return HarnessScreen.of({ doctor, setup, open });
});

export const layer = Layer.effect(HarnessScreen, make);
