import { inlineScript, scriptString } from "../mermaidPage";

/**
 * The page every phone terminal is drawn in: xterm.js 5.5 and its addons (see
 * metro.config.js), loaded from memory into a WebView.
 *
 * It keeps the contract of the @fressh/react-native-xtermjs-webview page it
 * replaced, because TERMINAL_ENHANCE_JS (lib/session/terminalEnhance) is
 * injected into it and depends on that contract: `window.terminal` and
 * `window.fitAddon` exist by `onload`, the grid lives in `#terminal`, debug
 * messages are `{type:"debug", message}`, and `initialized` posts 200 ms after
 * boot. RN drives it with the same message types (see XtermOutbound).
 *
 * What it adds is the GPU: when `gpu` is set, xterm draws through its WebGL
 * renderer, the one VS Code's terminal uses. It falls back to xterm's default
 * DOM renderer, the only one the old page had, whenever WebGL is unusable:
 * no WebGL2, the addon failing to load, or the GPU context being lost (iOS can
 * reclaim it while the app is in the background). It also steps aside while the
 * view is zoomed past 1:1 (TERMINAL_ENHANCE_JS zooms with a CSS transform,
 * which redraws DOM text sharply but would stretch the WebGL canvas) and while
 * the grid is too large for a full-resolution canvas (a co-viewing desktop's).
 */

export type XtermOutbound =
	| { type: "write"; b64: string }
	| { type: "writeMany"; chunks: string[] }
	| { type: "resize"; cols: number; rows: number }
	| { type: "fit" }
	| { type: "setOptions"; opts: Record<string, unknown> }
	| { type: "clear" }
	| { type: "focus" };

export type XtermInbound = { type: "initialized" } | { type: "input"; str: string } | { type: "debug"; message: string };

/** The page's background as CSS, or none if the theme's value is not a plain colour. */
function cssColor(value: unknown): string | undefined {
	return typeof value === "string" && (/^#[0-9a-f]{3,8}$/i.test(value) || /^[a-z]+$/i.test(value)) ? value : undefined;
}

export function xtermPageHtml({ runtime, options, gpu }: { runtime: string; options: Record<string, unknown>; gpu: boolean }): string {
	const theme = options.theme as { background?: unknown } | undefined;
	const background = cssColor(theme?.background);
	const bodyBackground = background ? `; background-color: ${background}` : "";
	return `<!doctype html>
<html style="margin: 0; padding: 0; width: 100%; height: 100%">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=1, user-scalable=no" />
<script>${inlineScript(runtime)}</script>
</head>
<body style="margin: 0; padding: 0px; width: 100%; height: 100%${bodyBackground}">
<div id="terminal" style="margin: 0; padding: 0; width: 100%; height: 100%"></div>
<script>
var AO_XTERM_OPTIONS = JSON.parse(${scriptString(JSON.stringify(options))});
var AO_XTERM_GPU = ${gpu ? "true" : "false"};
${PAGE_SCRIPT}
</script>
</body>
</html>`;
}

/** The page's own script, after the runtime. Exported for its tests. */
export const PAGE_SCRIPT = `
(function () {
  function post(msg) {
    try { if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify(msg)); } catch (_) {}
  }
  function debug(message) { post({ type: 'debug', message: message }); }

  if (window.__AO_XTERM_CSS) {
    var css = document.createElement('style');
    css.textContent = window.__AO_XTERM_CSS;
    document.head.appendChild(css);
  }

  function bytes(b64) {
    var bin = atob(b64), out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  window.onload = function () {
    try {
      if (window.__AO_XTERM_BRIDGE__) { debug('bridge already installed; ignoring duplicate boot'); return; }
      window.__AO_XTERM_BRIDGE__ = true;
      var term = new window.Terminal(AO_XTERM_OPTIONS);
      var fit = new window.FitAddon.FitAddon();
      term.loadAddon(fit);
      term.open(document.getElementById('terminal'));

      // ---- GPU renderer, with xterm's DOM renderer as the fallback --------
      var gpu = { addon: null, failed: false, blocked: false, timer: 0 };
      // The largest canvas side every WebGL implementation draws at full
      // resolution. A desktop-sized grid at a phone's pixel density can pass
      // it, and some GPUs then quietly shrink the canvas, blurring the text.
      var GPU_MAX_SIDE = 4096;
      function gpuOff() {
        var addon = gpu.addon;
        gpu.addon = null;
        if (addon) { try { addon.dispose(); } catch (_) {} }
      }
      function gpuOn() {
        if (!AO_XTERM_GPU || gpu.failed || gpu.blocked || gpu.addon || !window.WebglAddon) return;
        var addon = null;
        try {
          addon = new window.WebglAddon.WebglAddon();
          addon.onContextLoss(function () {
            // For the rest of this page's life: a context lost once is likely
            // to be lost again, and the DOM renderer draws the same grid.
            gpu.failed = true;
            gpuOff();
            debug('AO_RENDERER dom (GPU context lost)');
          });
          term.loadAddon(addon);
          gpu.addon = addon;
        } catch (err) {
          gpu.failed = true;
          if (addon) { try { addon.dispose(); } catch (_) {} }
          debug('AO_RENDERER dom (' + String(err) + ')');
        }
      }
      // Whether the DOM renderer should draw instead: zoomed past 1:1 (it stays
      // sharp under TERMINAL_ENHANCE_JS's CSS transform, a canvas would not), or
      // a grid too large for a full-resolution canvas.
      function gpuBlocked(scale) {
        if (scale > 1.001) return true;
        var screen = document.querySelector('.xterm-screen');
        var dpr = window.devicePixelRatio || 1;
        return !!screen && (screen.offsetWidth * dpr > GPU_MAX_SIDE || screen.offsetHeight * dpr > GPU_MAX_SIDE);
      }
      // TERMINAL_ENHANCE_JS reports here on every zoom change and every grid
      // resize. Coming back to the GPU waits for things to settle, so a pinch
      // hovering around 1:1 does not rebuild the renderer on every frame.
      window.__aoTerminalScale = function (scale) {
        var blocked = gpuBlocked(scale);
        if (blocked === gpu.blocked) return;
        gpu.blocked = blocked;
        clearTimeout(gpu.timer);
        if (blocked) gpuOff();
        else gpu.timer = setTimeout(gpuOn, 150);
      };
      // Fit first, so the size check sees the grid the page actually opens at.
      fit.fit();
      gpu.blocked = gpuBlocked(1);
      gpuOn();

      window.terminal = term;
      window.fitAddon = fit;
      term.onData(function (str) { post({ type: 'input', str: str }); });

      if (window.__AO_XTERM_MSG_HANDLER__) window.removeEventListener('message', window.__AO_XTERM_MSG_HANDLER__);
      var onMessage = function (event) {
        try {
          var msg = event.data;
          if (!msg || typeof msg.type !== 'string') return;
          switch (msg.type) {
            case 'write': term.write(bytes(msg.b64)); break;
            case 'writeMany': for (var i = 0; i < msg.chunks.length; i++) term.write(bytes(msg.chunks[i])); break;
            case 'resize': term.resize(msg.cols, msg.rows); break;
            case 'fit': fit.fit(); break;
            case 'setOptions': {
              var next = Object.assign({}, term.options, msg.opts, { theme: Object.assign({}, term.options.theme, msg.opts.theme) });
              delete next.cols; delete next.rows;
              term.options = next;
              if (next.theme && next.theme.background) document.body.style.backgroundColor = next.theme.background;
              break;
            }
            case 'clear': term.clear(); break;
            case 'focus': term.focus(); break;
          }
        } catch (err) {
          debug('message handler error: ' + String(err));
        }
      };
      window.__AO_XTERM_MSG_HANDLER__ = onMessage;
      window.addEventListener('message', onMessage);

      setTimeout(function () {
        var input = document.querySelector('.xterm-helper-textarea');
        if (!input) { debug('xterm-helper-textarea not found'); return; }
        input.setAttribute('autocomplete', 'off');
        input.setAttribute('autocorrect', 'off');
        input.setAttribute('autocapitalize', 'none');
        input.setAttribute('spellcheck', 'false');
        input.setAttribute('inputmode', 'verbatim');
        post({ type: 'initialized' });
      }, 200);
    } catch (err) {
      debug('error in xterm page: ' + String(err));
    }
  };
})();
`;
