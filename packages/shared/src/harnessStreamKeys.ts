// While a person plays a harness session, the stream page holds the keyboard and may be of
// another origin than the app, so the page itself keeps T3 Code's shortcuts from the game and
// reports them to the app around it.

/** A shortcut the stream page takes from the game, with the command it reports. */
export interface HarnessStreamShortcut {
  readonly command: string;
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
}

/** Page to app: the script is listening and has no shortcuts yet. */
export const HARNESS_STREAM_READY = "t3-harness-stream-ready";
/** App to page: `{ shortcuts }`, replacing the ones it had. */
export const HARNESS_STREAM_SHORTCUTS = "t3-harness-stream-shortcuts";
/** Page to app: `{ command }`, once per press of one of the shortcuts. */
export const HARNESS_STREAM_COMMAND = "t3-harness-stream-command";

// Runs ahead of the page's own scripts, so its capture listeners are the first on the window.
const HARNESS_STREAM_KEYS_SCRIPT = `(function(){if(window.parent===window)return;var K=[];function m(e){var k=(e.key||"").toLowerCase(),c=e.code||"",p=/^Key[A-Z]$/.test(c)?c.slice(3).toLowerCase():/^Digit[0-9]$/.test(c)?c.slice(5):"";if(k===" ")k="space";for(var i=0;i<K.length;i++){var s=K[i];if(s&&s.metaKey===e.metaKey&&s.ctrlKey===e.ctrlKey&&s.shiftKey===e.shiftKey&&s.altKey===e.altKey&&(s.key===k||s.key===p))return s;}return null;}function h(e){var s=e.isTrusted?m(e):null;if(!s)return;e.preventDefault();e.stopImmediatePropagation();if(e.type==="keydown"&&!e.repeat)window.parent.postMessage({t3:${JSON.stringify(HARNESS_STREAM_COMMAND)},command:s.command},"*");}window.addEventListener("message",function(e){var d=e.data;if(e.source===window.parent&&d&&d.t3===${JSON.stringify(HARNESS_STREAM_SHORTCUTS)}&&Array.isArray(d.shortcuts))K=d.shortcuts;});window.addEventListener("keydown",h,true);window.addEventListener("keyup",h,true);window.parent.postMessage({t3:${JSON.stringify(HARNESS_STREAM_READY)}},"*");})();`;

/** The stream page with the script as the first thing in its head; a page without one is left alone. */
export function withHarnessStreamKeys(page: string): string {
  const head = /<head(?:\s[^<>]*)?>/i.exec(page);
  if (head === null) return page;
  const at = head.index + head[0].length;
  return `${page.slice(0, at)}<script>${HARNESS_STREAM_KEYS_SCRIPT}</script>${page.slice(at)}`;
}
