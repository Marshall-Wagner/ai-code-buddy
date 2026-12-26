import { execFile } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

/**
 * inspect_app: what a running app shows, for an Android device or emulator (through adb) or a window on this
 * Windows computer. The texts and controls on screen come as a list (Android: the UI Automator dump; Windows:
 * UI Automation), so a model that cannot see images can still check a screen. On Android the agent can also tap,
 * type and press keys. A screenshot shows only the device's screen or that one window.
 */

interface RunResult {
  stdout: Buffer;
  stderr: string;
  code: number | null;
}

function run(file: string, args: string[], opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { encoding: 'buffer', windowsHide: true, timeout: opts.timeoutMs ?? 30_000, maxBuffer: 64 * 1024 * 1024, signal: opts.signal },
      (err, stdout, stderr) => {
        if (err && (err as { code?: unknown }).code === 'ENOENT') return reject(new Error(`${path.basename(file)} could not be started (not found).`));
        if (err && opts.signal?.aborted) return reject(new Error('Stopped.'));
        if (err && (err as { killed?: boolean }).killed) return reject(new Error(`${path.basename(file)} did not finish within ${Math.round((opts.timeoutMs ?? 30_000) / 1000)}s.`));
        resolve({ stdout: stdout as Buffer, stderr: (stderr as Buffer).toString('utf8'), code: err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1) : 0 });
      },
    );
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------
// Android

/** adb: the configured one, else from the Android SDK (ANDROID_HOME, the default SDK folders) or PATH. */
export function findAdb(setting: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, exists: (p: string) => boolean = fs.existsSync): string | undefined {
  const configured = setting.trim();
  if (configured) return exists(configured) ? configured : undefined;
  const p = platform === 'win32' ? path.win32 : path.posix;
  const exe = platform === 'win32' ? 'adb.exe' : 'adb';
  const sdks = [
    env.ANDROID_HOME,
    env.ANDROID_SDK_ROOT,
    platform === 'win32' && env.LOCALAPPDATA ? p.join(env.LOCALAPPDATA, 'Android', 'Sdk') : undefined,
    platform === 'darwin' && env.HOME ? p.join(env.HOME, 'Library', 'Android', 'sdk') : undefined,
    platform === 'linux' && env.HOME ? p.join(env.HOME, 'Android', 'Sdk') : undefined,
  ];
  for (const sdk of sdks) {
    if (sdk && exists(p.join(sdk, 'platform-tools', exe))) return p.join(sdk, 'platform-tools', exe);
  }
  for (const dir of (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':')) {
    if (dir && exists(p.join(dir, exe))) return p.join(dir, exe);
  }
  return undefined;
}

export interface AdbDevice {
  serial: string;
  state: string;
  model?: string;
}

/** `adb devices -l`. */
export function parseAdbDevices(text: string): AdbDevice[] {
  const out: AdbDevice[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\S+)\s+(device|offline|unauthorized|recovery|sideload|bootloader|authorizing|connecting|no permissions)\b(.*)$/.exec(line.trim());
    if (!m || line.startsWith('List of devices')) continue;
    out.push({ serial: m[1], state: m[2], model: /\bmodel:(\S+)/.exec(m[3])?.[1] });
  }
  return out;
}

export interface UiNode {
  text: string;
  desc: string;
  id: string;
  cls: string;
  clickable: boolean;
  checkable: boolean;
  checked: boolean;
  enabled: boolean;
  focused: boolean;
  scrollable: boolean;
  password: boolean;
  /** Center of the element on the screen. */
  x: number;
  y: number;
}

/** The nodes of a UI Automator dump (window_dump.xml). */
export function parseUiDump(xml: string): UiNode[] {
  const nodes: UiNode[] = [];
  for (const m of xml.matchAll(/<node\b([^>]*?)\/?>/g)) {
    const a = (name: string) => {
      const v = new RegExp(`\\b${name}="([^"]*)"`).exec(m[1])?.[1] ?? '';
      return v.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#10;/g, '\n').replace(/&amp;/g, '&');
    };
    const b = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(a('bounds'));
    const [x1, y1, x2, y2] = b ? b.slice(1).map(Number) : [0, 0, 0, 0];
    nodes.push({
      text: a('text'),
      desc: a('content-desc'),
      id: a('resource-id'),
      cls: a('class'),
      clickable: a('clickable') === 'true' || a('long-clickable') === 'true',
      checkable: a('checkable') === 'true',
      checked: a('checked') === 'true',
      enabled: a('enabled') !== 'false',
      focused: a('focused') === 'true',
      scrollable: a('scrollable') === 'true',
      password: a('password') === 'true',
      x: Math.round((x1 + x2) / 2),
      y: Math.round((y1 + y2) / 2),
    });
  }
  return nodes;
}

/** One line per element worth showing: those with a text, a description or an id they can be tapped by. */
export function describeUiNodes(nodes: UiNode[], max = 80): string[] {
  const lines: string[] = [];
  for (const n of nodes) {
    const label = n.password ? '(password)' : n.text || n.desc;
    const shortId = n.id.replace(/^.*:id\//, '');
    if (!label && !(n.clickable && shortId) && !n.scrollable) continue;
    const state = [
      shortId ? `id ${shortId}` : '',
      n.clickable ? 'clickable' : '',
      n.checkable ? (n.checked ? 'checked' : 'not checked') : '',
      n.enabled ? '' : 'disabled',
      n.focused ? 'focused' : '',
      n.scrollable ? 'scrollable' : '',
      n.desc && n.text && n.desc !== n.text ? `description "${n.desc}"` : '',
    ].filter(Boolean);
    lines.push(`- ${n.cls.split('.').pop() || 'View'}${label ? ` "${clip(label.replace(/\s+/g, ' '), 80)}"` : ''}${state.length ? ` (${state.join(', ')})` : ''} at ${n.x},${n.y}`);
    if (lines.length >= max) {
      lines.push('- … (more elements not listed)');
      break;
    }
  }
  return lines;
}

export type AndroidAction =
  | { kind: 'tap'; by: 'text' | 'id' | 'point'; value: string; x?: number; y?: number; raw: string }
  | { kind: 'type'; text: string; raw: string }
  | { kind: 'key'; code: number; name: string; raw: string }
  | { kind: 'swipe'; x1: number; y1: number; x2: number; y2: number; ms: number; raw: string }
  | { kind: 'wait'; ms: number; raw: string }
  | { kind: 'launch'; pkg: string; raw: string };

const KEYCODES: Record<string, number> = {
  back: 4, home: 3, enter: 66, tab: 61, del: 67, backspace: 67, delete: 112, menu: 82, app_switch: 187, recents: 187,
  escape: 111, search: 84, dpad_up: 19, dpad_down: 20, dpad_left: 21, dpad_right: 22, up: 19, down: 20, left: 21, right: 22,
  space: 62, page_up: 92, page_down: 93, move_home: 122, move_end: 123,
};

/** One Android step: "tap text=Add", "tap id=add_button", "tap 540,1200", "type hello", "key BACK", "swipe 500,1500 500,500", "wait 1000", "launch com.example.app". */
export function parseAndroidAction(raw: string): AndroidAction {
  const m = /^\s*([a-z_]+)\s*([\s\S]*)$/i.exec(raw);
  const verb = (m?.[1] ?? '').toLowerCase();
  const rest = (m?.[2] ?? '').trim();
  const point = (s: string) => {
    const p = /^(\d+)\s*,\s*(\d+)$/.exec(s.trim());
    return p ? { x: Number(p[1]), y: Number(p[2]) } : undefined;
  };
  switch (verb) {
    case 'tap':
    case 'click': {
      const pt = point(rest);
      if (pt) return { kind: 'tap', by: 'point', value: rest, ...pt, raw };
      if (/^id=/i.test(rest)) return { kind: 'tap', by: 'id', value: rest.slice(3).trim(), raw };
      if (/^text=/i.test(rest)) return { kind: 'tap', by: 'text', value: rest.slice(5).trim(), raw };
      if (rest) return { kind: 'tap', by: 'text', value: rest, raw };
      throw new Error(`"${raw}": write it as "tap text=Label", "tap id=button_id" or "tap 540,1200".`);
    }
    case 'type':
    case 'fill':
      if (!rest) throw new Error(`"${raw}": the text is missing.`);
      return { kind: 'type', text: rest, raw };
    case 'key':
    case 'press': {
      const name = rest.toLowerCase().replace(/^keycode_/, '').replace(/\s+/g, '_');
      const code = /^\d+$/.test(name) ? Number(name) : KEYCODES[name];
      if (code === undefined) throw new Error(`"${raw}": unknown key (use BACK, HOME, ENTER, TAB, DEL, MENU, APP_SWITCH, ESCAPE, UP, DOWN, LEFT, RIGHT or a key code).`);
      return { kind: 'key', code, name: rest.toUpperCase(), raw };
    }
    case 'back':
    case 'home':
      return { kind: 'key', code: KEYCODES[verb], name: verb.toUpperCase(), raw };
    case 'swipe':
    case 'scroll': {
      const s = /^(\d+)\s*,\s*(\d+)\s+(\d+)\s*,\s*(\d+)(?:\s+(\d+))?$/.exec(rest);
      if (!s) throw new Error(`"${raw}": write it as "swipe 500,1500 500,500" (from, to, and optionally milliseconds).`);
      return { kind: 'swipe', x1: Number(s[1]), y1: Number(s[2]), x2: Number(s[3]), y2: Number(s[4]), ms: Math.min(5000, Number(s[5] ?? 300)), raw };
    }
    case 'wait': {
      const w = /^(\d+(?:\.\d+)?)\s*(ms|s)?$/i.exec(rest);
      if (!w) throw new Error(`"${raw}": write it as "wait 1000" (milliseconds) or "wait 2s".`);
      return { kind: 'wait', ms: Math.min(10_000, Number(w[1]) * (w[2]?.toLowerCase() === 's' ? 1000 : 1)), raw };
    }
    case 'launch':
    case 'start':
    case 'open':
      if (!/^[A-Za-z][\w.]*$/.test(rest)) throw new Error(`"${raw}": give the app's package name, such as com.example.app.`);
      return { kind: 'launch', pkg: rest, raw };
    default:
      throw new Error(`"${raw}": unknown step. Use tap, type, key, swipe, wait or launch.`);
  }
}

/** Text for `adb shell input text`: spaces as %s, the device shell's special characters escaped. */
export function adbInputText(text: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[^\x20-\x7e]/.test(text)) throw new Error('adb can only type plain ASCII text (no accents, emoji or line breaks).');
  return text.replace(/([\\()<>|;&*~"'`$!#?[\]{}])/g, '\\$1').replace(/ /g, '%s');
}

export interface InspectResult {
  report: string;
  screenshot?: Buffer;
}

export async function inspectAndroid(o: { adb: string; device?: string; actions: AndroidAction[]; screenshot: boolean; signal: AbortSignal }): Promise<InspectResult> {
  const devices = parseAdbDevices((await run(o.adb, ['devices', '-l'], { signal: o.signal, timeoutMs: 20_000 })).stdout.toString('utf8'));
  const ready = devices.filter((d) => d.state === 'device');
  const others = devices.filter((d) => d.state !== 'device');
  if (!ready.length) {
    const why = others.length
      ? ` Found but not ready: ${others.map((d) => `${d.serial} (${d.state}${d.state === 'unauthorized' ? ': accept the USB debugging prompt on the device' : ''})`).join(', ')}.`
      : ' Start an emulator (Android Studio > Device Manager) or connect a phone with USB debugging turned on.';
    throw new Error(`No Android device or emulator is ready (adb devices).${why}`);
  }
  const device = o.device ? ready.find((d) => d.serial === o.device) : ready[0];
  if (!device) throw new Error(`No ready device "${o.device}". Ready: ${ready.map((d) => d.serial).join(', ')}.`);
  const adb = (args: string[], timeoutMs = 30_000) => run(o.adb, ['-s', device.serial, ...args], { signal: o.signal, timeoutMs });
  const shell = async (command: string[]) => {
    const r = await adb(['shell', ...command]);
    const out = `${r.stdout.toString('utf8')}${r.stderr}`.trim();
    if (r.code !== 0 || /^(error|Error:|Exception)/m.test(out)) throw new Error(clip(out || `exit code ${r.code}`, 300));
    return out;
  };

  let nodes: UiNode[] | undefined;
  const dump = async (): Promise<UiNode[]> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      // Straight to the output where it works; through a file on the device otherwise.
      const direct = (await adb(['exec-out', 'uiautomator', 'dump', '/dev/tty'])).stdout.toString('utf8');
      let xml = /<hierarchy[\s\S]*<\/hierarchy>/.exec(direct)?.[0];
      if (!xml) {
        await adb(['shell', 'uiautomator', 'dump', '/sdcard/ai-code-buddy-ui.xml']);
        xml = /<hierarchy[\s\S]*<\/hierarchy>/.exec((await adb(['exec-out', 'cat', '/sdcard/ai-code-buddy-ui.xml'])).stdout.toString('utf8'))?.[0];
        await adb(['shell', 'rm', '-f', '/sdcard/ai-code-buddy-ui.xml']).catch(() => undefined);
      }
      if (xml) return parseUiDump(xml);
      // "could not get idle state": something is still moving.
      await sleep(1000);
    }
    throw new Error('UI Automator could not read the screen (the app may keep animating). Try again with a "wait 1000" step first.');
  };

  const steps: string[] = [];
  for (let i = 0; i < o.actions.length; i++) {
    const a = o.actions[i];
    let result: string;
    try {
      result = await runStep(a);
    } catch (e) {
      result = `failed: ${(e as Error).message}`;
    }
    steps.push(`${i + 1}. ${a.raw}: ${result}`);
    if (/^(failed|not done)/.test(result)) {
      if (i + 1 < o.actions.length) steps.push(`(The remaining ${o.actions.length - i - 1} step${o.actions.length - i - 1 === 1 ? '' : 's'} were not done.)`);
      break;
    }
  }

  async function runStep(a: AndroidAction): Promise<string> {
    switch (a.kind) {
      case 'wait':
        await sleep(a.ms);
        return 'waited';
      case 'tap': {
        let x = a.x;
        let y = a.y;
        let what = `${x},${y}`;
        if (a.by !== 'point') {
          nodes = await dump();
          const want = a.value.toLowerCase();
          const byId = (n: UiNode) => n.id === a.value || n.id.endsWith(`:id/${a.value}`);
          const label = (n: UiNode) => (n.text || n.desc).toLowerCase();
          const match =
            a.by === 'id' ? nodes.find(byId) : (nodes.find((n) => label(n) === want && n.enabled) ?? nodes.find((n) => label(n).includes(want) && n.enabled) ?? nodes.find((n) => label(n).includes(want)));
          if (!match) return `not done: nothing on screen has ${a.by === 'id' ? `the id ${a.value}` : `the text "${a.value}"`}`;
          x = match.x;
          y = match.y;
          what = `${match.cls.split('.').pop()} "${match.text || match.desc || match.id.replace(/^.*:id\//, '')}" at ${x},${y}${match.enabled ? '' : ' (it is disabled)'}`;
        }
        await shell(['input', 'tap', String(x), String(y)]);
        nodes = undefined;
        await sleep(400);
        return `tapped ${what}`;
      }
      case 'type':
        await shell(['input', 'text', adbInputText(a.text)]);
        nodes = undefined;
        return 'typed';
      case 'key':
        await shell(['input', 'keyevent', String(a.code)]);
        nodes = undefined;
        await sleep(300);
        return `pressed ${a.name}`;
      case 'swipe':
        await shell(['input', 'swipe', String(a.x1), String(a.y1), String(a.x2), String(a.y2), String(a.ms)]);
        nodes = undefined;
        await sleep(400);
        return 'swiped';
      case 'launch': {
        const out = await shell(['monkey', '-p', a.pkg, '-c', 'android.intent.category.LAUNCHER', '1']);
        if (/No activities found|monkey aborted/i.test(out)) return `not done: ${a.pkg} is not installed or has no launcher activity`;
        nodes = undefined;
        await sleep(1500);
        return `started ${a.pkg}`;
      }
    }
  }

  if (o.actions.length) await sleep(600);
  nodes = nodes ?? (await dump());
  const focus = await adb(['shell', 'dumpsys window | grep -E "mCurrentFocus|mFocusedApp"'])
    .then((r) => /mCurrentFocus=Window\{\S+ \S+ ([^}\s]+)\}/.exec(r.stdout.toString('utf8'))?.[1])
    .catch(() => undefined);
  let screenshot: Buffer | undefined;
  let shotNote = '';
  if (o.screenshot) {
    const r = await adb(['exec-out', 'screencap', '-p'], 30_000);
    if (r.stdout.length > 8 && r.stdout[0] === 0x89) screenshot = r.stdout;
    else shotNote = `No screenshot: screencap gave no image${r.stderr ? ` (${clip(r.stderr.trim(), 200)})` : ''}.`;
  }

  const lines = [`Android device ${device.serial}${device.model ? ` (${device.model.replace(/_/g, ' ')})` : ''}.${ready.length > 1 ? ` Other devices: ${ready.filter((d) => d !== device).map((d) => d.serial).join(', ')}.` : ''}`];
  if (steps.length) lines.push('Steps:', ...steps);
  if (focus) lines.push(`In front: ${focus}`);
  const listed = describeUiNodes(nodes);
  lines.push(listed.length ? `On screen (${listed.length} element${listed.length === 1 ? '' : 's'}; tap them by text, id or position):` : 'Nothing with a text or id is on screen.', ...listed);
  if (shotNote) lines.push(shotNote);
  return { report: lines.join('\n'), screenshot };
}

// ---------------------------------------------------------------------------------------------
// Windows

/** Lists windows, or reads one: its controls through UI Automation, and a picture of that window alone. */
const WINDOW_SCRIPT = String.raw`param([string]$Mode = 'list', [string]$Match = '', [string]$Shot = '', [int]$MaxSide = 1280)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class AcbWindows {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT r, int size);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int v, int size);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public static List<IntPtr> TopWindows() {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => {
      if (IsWindowVisible(h) && GetWindowTextLength(h) > 0) {
        int cloaked = 0;
        DwmGetWindowAttribute(h, 14, out cloaked, 4);
        if (cloaked == 0) list.Add(h);
      }
      return true;
    }, IntPtr.Zero);
    return list;
  }
  public static string Title(IntPtr h) { int n = GetWindowTextLength(h); var sb = new StringBuilder(n + 1); GetWindowText(h, sb, sb.Capacity); return sb.ToString(); }
  public static RECT Bounds(IntPtr h) { RECT r; if (DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(RECT))) != 0) GetWindowRect(h, out r); return r; }
  public static RECT WindowRect(IntPtr h) { RECT r; GetWindowRect(h, out r); return r; }
}
'@
[void][AcbWindows]::SetProcessDPIAware()
function Info($h) {
  $procId = [uint32]0
  [void][AcbWindows]::GetWindowThreadProcessId($h, [ref]$procId)
  $name = ''
  try { $name = (Get-Process -Id $procId -ErrorAction Stop).ProcessName } catch {}
  [pscustomobject]@{ handle = $h.ToInt64(); title = [AcbWindows]::Title($h); pid = [int]$procId; process = $name; minimized = [AcbWindows]::IsIconic($h) }
}
$windows = @([AcbWindows]::TopWindows() | ForEach-Object { Info $_ })
if ($Mode -eq 'list') { ConvertTo-Json -Compress -Depth 3 @{ windows = $windows }; exit 0 }
$m = $Match.ToLowerInvariant()
$win = $windows | Where-Object { $_.title.ToLowerInvariant().Contains($m) } | Select-Object -First 1
if (-not $win) { $win = $windows | Where-Object { $_.process.ToLowerInvariant() -eq $m -or ($_.process + '.exe').ToLowerInvariant() -eq $m } | Select-Object -First 1 }
if (-not $win) { ConvertTo-Json -Compress -Depth 3 @{ error = 'not found'; windows = $windows }; exit 0 }
$h = [IntPtr]$win.handle
$script:controls = New-Object System.Collections.ArrayList
$script:truncated = $false
$uiaError = $null
function Walk($el, $depth) {
  if ($depth -gt 14) { return }
  $child = $script:walker.GetFirstChild($el)
  while ($child -ne $null) {
    if ($script:controls.Count -ge 150 -or $script:sw.ElapsedMilliseconds -gt 6000) { $script:truncated = $true; return }
    try {
      $c = $child.Current
      $type = $c.ControlType.ProgrammaticName -replace '^ControlType\.', ''
      $value = $null
      if ($type -eq 'Edit' -or $type -eq 'Document' -or $type -eq 'ComboBox') {
        $p = $null
        if ($child.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$p)) { $value = $p.Current.Value }
        if ($value -and $value.Length -gt 200) { $value = $value.Substring(0, 200) + '...' }
      }
      $checked = $null
      $tp = $null
      if ($child.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tp)) { $checked = [string]$tp.Current.ToggleState }
      if ($c.Name -or $c.AutomationId -or $value) {
        [void]$script:controls.Add([pscustomobject]@{ type = $type; name = $c.Name; id = $c.AutomationId; enabled = $c.IsEnabled; value = $value; toggle = $checked; depth = $depth })
      }
    } catch {}
    Walk $child ($depth + 1)
    $child = $script:walker.GetNextSibling($child)
  }
}
try {
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
  $script:walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $script:sw = [System.Diagnostics.Stopwatch]::StartNew()
  Walk ([System.Windows.Automation.AutomationElement]::FromHandle($h)) 0
} catch { $uiaError = $_.Exception.Message }
$shotOk = $false
$shotError = $null
$w = 0; $hh = 0
if ($Shot) {
  if ($win.minimized) { $shotError = 'the window is minimized' } else {
    # Windows draws the whole window, invisible resize borders included; the picture is cut to the visible frame.
    $full = [AcbWindows]::WindowRect($h)
    $vis = [AcbWindows]::Bounds($h)
    $fw = $full.Right - $full.Left; $fh = $full.Bottom - $full.Top
    $w = $vis.Right - $vis.Left; $hh = $vis.Bottom - $vis.Top
    if ($fw -le 0 -or $fh -le 0) { $shotError = 'the window has no size' } else {
      $bmp = New-Object System.Drawing.Bitmap $fw, $fh
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $hdc = $g.GetHdc()
      $ok = [AcbWindows]::PrintWindow($h, $hdc, 2)
      $g.ReleaseHdc($hdc); $g.Dispose()
      $ox = $vis.Left - $full.Left; $oy = $vis.Top - $full.Top
      if ($ok -and $w -gt 0 -and $hh -gt 0 -and $ox -ge 0 -and $oy -ge 0 -and ($ox + $w) -le $fw -and ($oy + $hh) -le $fh -and ($w -ne $fw -or $hh -ne $fh)) {
        $cut = $bmp.Clone((New-Object System.Drawing.Rectangle $ox, $oy, $w, $hh), $bmp.PixelFormat)
        $bmp.Dispose(); $bmp = $cut
      } else { $w = $fw; $hh = $fh }
      if (-not $ok) { $shotError = 'Windows could not draw the window' } else {
        $scale = [Math]::Min(1.0, $MaxSide / [Math]::Max($w, $hh))
        if ($scale -lt 1.0) {
          $nw = [int]($w * $scale); $nh = [int]($hh * $scale)
          $small = New-Object System.Drawing.Bitmap $nw, $nh
          $g2 = [System.Drawing.Graphics]::FromImage($small)
          $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
          $g2.DrawImage($bmp, 0, 0, $nw, $nh); $g2.Dispose(); $bmp.Dispose(); $bmp = $small
        }
        $bmp.Save($Shot, [System.Drawing.Imaging.ImageFormat]::Png)
        $shotOk = $true
      }
      $bmp.Dispose()
    }
  }
}
ConvertTo-Json -Compress -Depth 4 @{ window = $win; controls = $script:controls; truncated = $script:truncated; uiaError = $uiaError; shot = $shotOk; shotError = $shotError; width = $w; height = $hh }
`;

/** The script is written once per version to the temp folder (its name holds a hash of its content). */
async function windowScript(): Promise<string> {
  const file = path.join(os.tmpdir(), `ai-code-buddy-window-${createHash('sha256').update(WINDOW_SCRIPT).digest('hex').slice(0, 12)}.ps1`);
  if (!fs.existsSync(file)) await fsp.writeFile(file, `\ufeff${WINDOW_SCRIPT}`, 'utf8');
  return file;
}

function asList<T>(v: T | T[] | undefined | null): T[] {
  return Array.isArray(v) ? v : v ? [v] : [];
}

interface WindowInfo {
  title: string;
  pid: number;
  process: string;
  minimized: boolean;
}

export async function inspectWindow(o: { match?: string; screenshot: boolean; signal: AbortSignal; maxSide?: number }): Promise<InspectResult> {
  if (process.platform !== 'win32') throw new Error('Windows windows can only be inspected on Windows.');
  const ps = path.join(process.env.SystemRoot ?? process.env.SYSTEMROOT ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const shotFile = o.screenshot ? path.join(os.tmpdir(), `ai-code-buddy-window-${process.pid}-${Date.now()}.png`) : '';
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', await windowScript(), '-Mode', o.match ? 'inspect' : 'list', '-Match', o.match ?? '', '-Shot', shotFile, '-MaxSide', String(o.maxSide ?? 1280)];
  try {
    const r = await run(ps, args, { signal: o.signal, timeoutMs: 45_000 });
    const text = r.stdout.toString('utf8').replace(/^\ufeff/, '').trim();
    let data: any;
    try {
      data = JSON.parse(text.slice(text.indexOf('{')));
    } catch {
      throw new Error(`Windows could not list the windows: ${clip((r.stderr || text).trim(), 300)}`);
    }
    const windows = asList<WindowInfo>(data.windows);
    const windowLine = (w: WindowInfo) => `- "${clip(w.title, 100)}" (${w.process || 'unknown program'}, process ${w.pid})${w.minimized ? ' (minimized)' : ''}`;
    if (!o.match) {
      return { report: [`Open windows (${windows.length}):`, ...windows.slice(0, 40).map(windowLine), 'Give a window\'s title (or part of it) or its program name to inspect it.'].join('\n') };
    }
    if (data.error) {
      return { report: [`No open window has "${o.match}" in its title or as its program name. Open windows:`, ...windows.slice(0, 40).map(windowLine)].join('\n') };
    }
    const w = data.window as WindowInfo;
    const controls = asList<any>(data.controls);
    const lines = [`Window "${clip(w.title, 100)}" (${w.process || 'unknown program'}, process ${w.pid})${w.minimized ? ', minimized' : ''}.`];
    if (controls.length) {
      lines.push(`Controls (${controls.length}${data.truncated ? ', not all of them' : ''}):`);
      for (const c of controls) {
        const state = [c.id ? `id ${c.id}` : '', c.enabled === false ? 'disabled' : '', c.toggle === 'On' ? 'checked' : c.toggle === 'Off' ? 'not checked' : '', c.value ? `value "${clip(String(c.value).replace(/\s+/g, ' '), 100)}"` : '']
          .filter(Boolean)
          .join(', ');
        lines.push(`${'  '.repeat(Math.min(6, Number(c.depth) || 0))}- ${c.type}${c.name ? ` "${clip(String(c.name).replace(/\s+/g, ' '), 80)}"` : ''}${state ? ` (${state})` : ''}`);
      }
    } else {
      lines.push(
        data.uiaError
          ? `Its controls could not be read: ${clip(data.uiaError, 200)}`
          : 'Windows reports no named controls in it (some programs, for example many Java and game windows, do not describe their controls).',
      );
    }
    let screenshot: Buffer | undefined;
    if (o.screenshot) {
      if (data.shot) screenshot = await fsp.readFile(shotFile).catch(() => undefined);
      if (!screenshot) lines.push(`No screenshot: ${data.shotError ?? 'it could not be saved'}.`);
    }
    return { report: lines.join('\n'), screenshot };
  } finally {
    if (shotFile) await fsp.rm(shotFile, { force: true }).catch(() => undefined);
  }
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
