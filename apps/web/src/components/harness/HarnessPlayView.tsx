import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { isLiveHarnessSession } from "@t3tools/client-runtime/state/harness";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  HARNESS_MARK_NOTE_MAX_CHARS,
  type HarnessSession,
  type HarnessSessionId,
} from "@t3tools/contracts";
import {
  HARNESS_STREAM_COMMAND,
  HARNESS_STREAM_READY,
  HARNESS_STREAM_SHORTCUTS,
} from "@t3tools/shared/harnessStreamKeys";
import { msg, T, useGT } from "gt-react";
import {
  Gamepad2Icon,
  MaximizeIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
  WifiIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";

import { m } from "../../i18n/messages";
import { useStableCallback } from "../../hooks/useStableCallback";
import { shortcutLabelForCommand } from "../../keybindings";
import { cn } from "../../lib/utils";
import { harnessEnvironment, harnessSnapshotAtom } from "../../state/harness";
import { useEnvironmentQuery } from "../../state/query";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { usePreparedConnection } from "../../state/session";
import { registerCommands } from "../../shortcuts/dispatcher";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Kbd } from "../ui/kbd";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useSidebar } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import {
  harnessStreamShortcuts,
  harnessViewerUrl,
  isHarnessMarkCommand,
  MARK_CLIP_DEFAULT_SECONDS,
  MARK_LAST_SECONDS_CHOICES,
  type HarnessCheckout,
  type HarnessMarkCommand,
} from "./harnessPlay.logic";
import { closeHarnessPlay, restartHarnessPlay, useHarnessPlayStore } from "./harnessPlayStore";

/** How long a loaded stream page may take to show its first frame before the view gives up. */
const FIRST_FRAME_TIMEOUT_MS = 30_000;

/** The play view, over the main area beside the sidebar, while a checkout is played. */
export function HarnessPlayHost() {
  const checkout = useHarnessPlayStore((state) => state.checkout);
  if (checkout === null) return null;
  return (
    <HarnessPlayView
      key={`${checkout.environmentId}:${checkout.projectId}:${checkout.worktreePath}:${checkout.claim?.id ?? ""}:${checkout.claim?.head ?? ""}`}
      checkout={checkout}
    />
  );
}

function HarnessPlayView({ checkout }: { checkout: HarnessCheckout }) {
  const gt = useGT();
  const { environmentId } = checkout;
  const { isMobile, state } = useSidebar();
  const snapshot = useEnvironmentQuery(harnessSnapshotAtom(environmentId)).data;
  const { sessionId, started, error } = useHarnessPlayStore();
  const canOperate = useAtomValue(harnessEnvironment.start.permissionAtom(environmentId));
  const stageRef = useRef<HTMLDivElement>(null);
  const [attempt, setAttempt] = useState(0);
  const session =
    sessionId === null
      ? null
      : (snapshot?.sessions.find((entry) => entry.id === sessionId) ??
        (started?.id === sessionId ? started : null));
  const live = session !== null && isLiveHarnessSession(session);
  const title = checkout.claim?.title ?? gt("Play {project}", { project: checkout.projectTitle });
  const closeLabel = session?.by === "agent" ? gt("Close") : gt("Close and stop the session");

  return (
    <section
      aria-label={gt("Harness session")}
      className="fixed inset-y-0 end-0 z-50 flex min-w-0 flex-col bg-black"
      style={{ insetInlineStart: !isMobile && state === "expanded" ? "var(--sidebar-width)" : 0 }}
    >
      <header
        className="flex h-11 shrink-0 items-center gap-2 border-b bg-background px-2 text-sm"
        // Clear of the macOS window controls while the sidebar is not there to hold them.
        style={
          !isMobile && state !== "expanded"
            ? { paddingInlineStart: "max(0.5rem, var(--workspace-controls-left, 0px))" }
            : undefined
        }
      >
        <Gamepad2Icon aria-hidden className="ms-1 size-4 shrink-0 text-muted-foreground" />
        <h2 className="min-w-0 truncate font-medium">{title}</h2>
        <SessionStatus session={session} error={error} />
        {session?.outbound && live ? (
          <SharedTooltipTrigger
            render={<span className="inline-flex shrink-0 text-warning-foreground" />}
            label={gt(
              "This session can make outbound network connections: the game and its server use this machine's network.",
            )}
          >
            <WifiIcon aria-hidden className="size-3.5" />
          </SharedTooltipTrigger>
        ) : null}
        <div className="ms-auto flex min-w-0 items-center gap-1">
          {session !== null && live && session.recorded ? (
            <MarkForm
              session={session}
              canOperate={canOperate}
              checkout={checkout}
              stageRef={stageRef}
            />
          ) : null}
          {session?.streamed && live ? (
            <>
              <IconButton
                label={gt("Reconnect the stream")}
                disabled={!session.viewable}
                onClick={() => setAttempt((value) => value + 1)}
              >
                <RefreshCwIcon />
              </IconButton>
              <IconButton
                label={gt("Fullscreen")}
                onClick={() => void stageRef.current?.requestFullscreen()}
              >
                <MaximizeIcon />
              </IconButton>
            </>
          ) : null}
          <IconButton label={closeLabel} onClick={closeHarnessPlay}>
            <XIcon />
          </IconButton>
        </div>
      </header>
      <div ref={stageRef} className="relative flex min-h-0 flex-1 bg-black text-white/80">
        <Stage
          checkout={checkout}
          session={session}
          error={error}
          attempt={attempt}
          onReconnect={() => setAttempt((value) => value + 1)}
        />
      </div>
    </section>
  );
}

function SessionStatus({
  session,
  error,
}: {
  session: HarnessSession | null;
  error: string | null;
}) {
  const gt = useGT();
  if (error !== null || session?.phase === "failed") {
    return (
      <span className="shrink-0 text-xs text-destructive-foreground">
        <T context="harness session state">Failed</T>
      </span>
    );
  }
  if (session === null || session.phase === "starting") {
    return (
      <span className="shrink-0 text-xs text-muted-foreground">
        <T context="harness session state">Starting</T>
      </span>
    );
  }
  if (session.phase === "stopping") {
    return (
      <span className="shrink-0 text-xs text-muted-foreground">
        <T context="harness session state">Stopping</T>
      </span>
    );
  }
  if (session.phase === "stopped") {
    return (
      <span className="shrink-0 text-xs text-muted-foreground">
        <T context="harness session state">Ended</T>
      </span>
    );
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
      <span aria-hidden className="size-1.5 rounded-full bg-success" />
      {session.recorded ? (
        <T context="harness session state">Recording</T>
      ) : (
        <T context="harness session state">Live</T>
      )}
      {session.markCount > 0 ? (
        <span>
          ·{" "}
          {gt("{count, plural, one {{count} mark} other {{count} marks}}", {
            count: session.markCount,
          })}
        </span>
      ) : null}
    </span>
  );
}

function IconButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
        />
      }
      label={label}
    >
      {children}
    </SharedTooltipTrigger>
  );
}

/** What the stage shows: the stream once its first frame plays, and why not until then. */
function Stage({
  checkout,
  session,
  error,
  attempt,
  onReconnect,
}: {
  checkout: HarnessCheckout;
  session: HarnessSession | null;
  error: string | null;
  attempt: number;
  onReconnect: () => void;
}) {
  if (error !== null) {
    return (
      <StageMessage
        title={<T>The session could not start</T>}
        detail={error}
        action={
          <Button size="sm" variant="outline" onClick={restartHarnessPlay}>
            <T>Try again</T>
          </Button>
        }
      />
    );
  }
  if (session === null || session.phase === "starting") {
    return <StageLoading label={<T>Starting the game…</T>} detail={session?.progress} />;
  }
  if (session.phase === "failed") {
    return (
      <StageMessage
        title={<T>The session failed</T>}
        detail={session.error}
        action={
          <Button size="sm" variant="outline" onClick={restartHarnessPlay}>
            <T>Start again</T>
          </Button>
        }
      />
    );
  }
  if (session.phase === "stopping") return <StageLoading label={<T>Stopping…</T>} />;
  if (session.phase === "stopped") {
    return (
      <StageMessage
        title={<T>The session ended</T>}
        detail={session.error}
        action={
          <Button size="sm" variant="outline" onClick={restartHarnessPlay}>
            <T>Play again</T>
          </Button>
        }
      />
    );
  }
  if (!session.streamed) {
    return (
      <StageMessage
        title={<T>Nothing to watch</T>}
        detail={<T>This session runs hidden, so there is no picture. It records for the packet.</T>}
        action={null}
      />
    );
  }
  return (
    <SessionStream
      key={`${session.id}:${attempt}`}
      checkout={checkout}
      sessionId={session.id}
      viewable={session.viewable}
      onReconnect={onReconnect}
    />
  );
}

/** `detail` is what the harness says it is doing, in its own words. */
function StageLoading({ label, detail }: { label: ReactNode; detail?: string | undefined }) {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center text-sm">
      <Spinner className="size-6" />
      <span>{label}</span>
      {detail ? (
        <span className="max-w-xl wrap-anywhere text-xs text-white/60">{detail}</span>
      ) : null}
    </div>
  );
}

function StageMessage({
  title,
  detail,
  action,
}: {
  title: ReactNode;
  detail: ReactNode;
  action: ReactNode;
}) {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
      <TriangleAlertIcon aria-hidden className="size-6 text-white/60" />
      <p className="font-medium text-white">{title}</p>
      {detail ? (
        <p className="max-w-xl whitespace-pre-wrap wrap-anywhere text-sm text-white/70">{detail}</p>
      ) : null}
      {action}
    </div>
  );
}

type StreamState =
  | { readonly step: "minting" }
  | { readonly step: "connecting"; readonly src: string }
  | { readonly step: "playing"; readonly src: string }
  | { readonly step: "failed"; readonly message: string };

/** The stream page in a frame, kept behind the loading state until it shows a frame. */
function SessionStream({
  checkout,
  sessionId,
  viewable,
  onReconnect,
}: {
  checkout: HarnessCheckout;
  sessionId: HarnessSessionId;
  viewable: boolean;
  onReconnect: () => void;
}) {
  const gt = useGT();
  const connection = usePreparedConnection(checkout.environmentId);
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  const mintViewer = useAtomCommand(harnessEnvironment.viewer, { reportFailure: false });
  const [stream, setStream] = useState<StreamState>({ step: "minting" });
  const mint = useStableCallback(async () => {
    const result = await mintViewer({
      environmentId: checkout.environmentId,
      input: { sessionId },
    });
    if (result._tag === "Success") {
      return {
        step: "connecting",
        src: harnessViewerUrl(httpBaseUrl, result.value.path),
      } as const;
    }
    return {
      step: "failed",
      message:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
        m(msg("The stream could not be opened.")),
    } as const;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mints a viewer token from the server once the game is up; the key remounts this for a reconnect
  useEffect(() => {
    if (!viewable) return;
    let cancelled = false;
    void mint().then((next) => {
      if (!cancelled) setStream(next);
    });
    return () => {
      cancelled = true;
    };
  }, [viewable, mint]);

  if (stream.step === "failed") {
    return (
      <StageMessage
        title={<T>The stream did not start</T>}
        detail={stream.message}
        action={
          <Button size="sm" variant="outline" onClick={onReconnect}>
            <T>Reconnect</T>
          </Button>
        }
      />
    );
  }
  return (
    <>
      {stream.step === "playing" ? null : <StageLoading label={<T>Connecting to the stream…</T>} />}
      {stream.step === "minting" ? null : (
        <StreamFrame
          src={stream.src}
          title={gt("Harness stream")}
          playing={stream.step === "playing"}
          onPlaying={() => setStream({ step: "playing", src: stream.src })}
          onStalled={() =>
            setStream({
              step: "failed",
              message: m(msg("The stream page loaded but no picture arrived.")),
            })
          }
        />
      )}
    </>
  );
}

/**
 * Same-origin, the page's video is watched for its first frame; a page of another origin is
 * shown as soon as it loads, since nothing of it can be read.
 */
function StreamFrame({
  src,
  title,
  playing,
  onPlaying,
  onStalled,
}: {
  src: string;
  title: string;
  playing: boolean;
  onPlaying: () => void;
  onStalled: () => void;
}) {
  const watchRef = useRef<number | null>(null);
  const stopWatching = () => {
    if (watchRef.current !== null) window.clearInterval(watchRef.current);
    watchRef.current = null;
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the first-frame watch on the stream page when the frame goes away
  useEffect(
    () => () => {
      if (watchRef.current !== null) window.clearInterval(watchRef.current);
    },
    [],
  );

  const watch = (frame: HTMLIFrameElement) => {
    stopWatching();
    let document: Document | null = null;
    try {
      document = frame.contentDocument;
    } catch {
      document = null;
    }
    if (document === null) {
      onPlaying();
      return;
    }
    const since = Date.now();
    watchRef.current = window.setInterval(() => {
      const video = document.querySelector("video");
      if (video !== null && video.readyState >= 2 && video.videoWidth > 0) {
        stopWatching();
        onPlaying();
      } else if (Date.now() - since > FIRST_FRAME_TIMEOUT_MS) {
        stopWatching();
        onStalled();
      }
    }, 200);
  };

  return (
    // oxlint-disable-next-line react/iframe-missing-sandbox -- the stream page is the environment's own and needs pointer lock and keyboard capture, which a sandbox would block
    <iframe
      src={src}
      title={title}
      className={cn("size-full border-0", !playing && "opacity-0")}
      allow="fullscreen; pointer-lock; keyboard-map; clipboard-read; clipboard-write; autoplay"
      allowFullScreen
      onLoad={(event) => watch(event.currentTarget)}
    />
  );
}

function MarkForm({
  session,
  canOperate,
  checkout,
  stageRef,
}: {
  session: HarnessSession;
  canOperate: boolean;
  checkout: HarnessCheckout;
  stageRef: RefObject<HTMLDivElement | null>;
}) {
  const gt = useGT();
  const mark = useAtomCommand(harnessEnvironment.mark, { reportFailure: false });
  const [note, setNote] = useState("");
  const [lastSeconds, setLastSeconds] = useState<string>("moment");
  const [saving, setSaving] = useState(false);
  const enabled = canOperate && session.phase === "running";

  const formSeconds = lastSeconds === "moment" ? undefined : Number(lastSeconds);
  const clipSeconds = formSeconds ?? MARK_CLIP_DEFAULT_SECONDS;

  /** A shortcut marks at once, with the typed note if there is one; the form needs a note. */
  const submit = useStableCallback(async (command: HarnessMarkCommand | null) => {
    const typed = note.trim();
    if (!enabled || saving || (command === null && typed.length === 0)) return;
    setSaving(true);
    const seconds =
      command === null ? formSeconds : command === "harness.markClip" ? clipSeconds : undefined;
    const result = await mark({
      environmentId: checkout.environmentId,
      input: {
        sessionId: session.id,
        note: typed.length > 0 ? typed : m(msg("Marked from the keyboard")),
        ...(seconds === undefined ? {} : { lastSeconds: seconds }),
      },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("The mark was not saved")),
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          m(msg("The harness request failed.")),
      });
      return;
    }
    setNote("");
    // The form shows its own result; a key pressed mid-game has nothing else to answer it.
    if (command !== null) {
      toastManager.add({
        type: "success",
        title:
          seconds === undefined
            ? m(msg("Screenshot marked"))
            : m(msg("Clip marked: last {seconds}s", { seconds })),
      });
    }
  });

  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const screenshotKey = shortcutLabelForCommand(keybindings, "harness.markScreenshot");
  const clipKey = shortcutLabelForCommand(keybindings, "harness.markClip");
  const streamShortcuts = enabled ? harnessStreamShortcuts(keybindings, navigator.platform) : [];
  const streamWindow = useStableCallback(
    () => stageRef.current?.querySelector("iframe")?.contentWindow ?? null,
  );
  const postStreamShortcuts = useStableCallback(() => {
    streamWindow()?.postMessage({ t3: HARNESS_STREAM_SHORTCUTS, shortcuts: streamShortcuts }, "*");
  });
  const streamShortcutsKey = JSON.stringify(streamShortcuts);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the stream page, another document, which keys to keep from the game
  useEffect(postStreamShortcuts, [postStreamShortcuts, streamShortcutsKey]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hears the mark keys from the app's own window and, through the stream page's messages, from the game
  useEffect(() => {
    const press = (command: HarnessMarkCommand) => (event: KeyboardEvent) => {
      event.preventDefault();
      if (!event.repeat) void submit(command);
    };
    const unregister = registerCommands(
      {
        "harness.markScreenshot": press("harness.markScreenshot"),
        "harness.markClip": press("harness.markClip"),
      },
      { capture: true },
    );
    const onMessage = (event: MessageEvent) => {
      const data: unknown = event.data;
      if (event.source === null || event.source !== streamWindow()) return;
      if (typeof data !== "object" || data === null || !("t3" in data)) return;
      if (data.t3 === HARNESS_STREAM_READY) postStreamShortcuts();
      if (data.t3 === HARNESS_STREAM_COMMAND && "command" in data) {
        if (isHarnessMarkCommand(data.command)) void submit(data.command);
      }
    };
    window.addEventListener("message", onMessage);
    return () => {
      unregister();
      window.removeEventListener("message", onMessage);
    };
  }, [submit, postStreamShortcuts, streamWindow]);

  const choices: Record<string, string> = {
    moment: gt("Now"),
    ...Object.fromEntries(
      MARK_LAST_SECONDS_CHOICES.map((seconds) => [
        String(seconds),
        gt("Last {seconds}s", { seconds }),
      ]),
    ),
  };

  return (
    <form
      className="flex min-w-0 items-center gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(null);
      }}
    >
      <Input
        className="w-40 min-w-0 sm:w-64"
        size="sm"
        aria-label={gt("Mark note")}
        placeholder={gt("Mark what you see…")}
        maxLength={HARNESS_MARK_NOTE_MAX_CHARS}
        disabled={!enabled || saving}
        value={note}
        onChange={(event) => setNote(event.currentTarget.value)}
      />
      <Select
        value={lastSeconds}
        items={choices}
        disabled={!enabled || saving}
        onValueChange={(value) => {
          if (typeof value === "string") setLastSeconds(value);
        }}
      >
        <SelectTrigger size="sm" className="w-auto max-sm:hidden" aria-label={gt("Mark range")}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {Object.entries(choices).map(([value, label]) => (
            <SelectItem key={value} value={value}>
              {label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      <Button
        type="submit"
        size="sm"
        variant="outline"
        disabled={!enabled || saving || note.trim().length === 0}
      >
        {saving ? <Spinner /> : null}
        <T context="verb, marks a moment of the recording">Mark</T>
      </Button>
      {screenshotKey === null && clipKey === null ? null : (
        <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground max-lg:hidden">
          {screenshotKey === null ? null : (
            <>
              <Kbd>{screenshotKey}</Kbd>
              <T context="what a keyboard shortcut marks in a recording">screenshot</T>
            </>
          )}
          {clipKey === null ? null : (
            <>
              <Kbd>{clipKey}</Kbd>
              {gt("last {seconds}s", { seconds: clipSeconds })}
            </>
          )}
        </span>
      )}
    </form>
  );
}
