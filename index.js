/**
 * CPU guard — reclaim CPU from stray DeepSeek Harness host processes.
 *
 * ## Why this exists
 *
 * A second `dsh` host loaded from a temporary profile (for example
 * `--profile probe --port 3311`, used while developing a plugin) is a full
 * host: it mounts the same feature set as the GUI and starts the same polling
 * loops. Those loops never stop, and nothing in a headless host ever stops
 * them: with no window and no session, the process still burns a full core
 * forever. Because it is launched from the same executable as the GUI, it is
 * invisible in the task manager's app list and looks like "DeepSeek Harness is
 * using 100% CPU" even though the GUI itself is idle.
 *
 * This plugin is the recovery net: on an interval it classifies every process
 * that belongs to the Harness executable and terminates the ones that are
 * provably not serving the live app. It also times the live process family so
 * the remaining cost is attributable.
 *
 * ## Classification
 *
 * Every `DeepSeek Harness.exe` process falls in exactly one bucket:
 *
 * - `helper`   — a Chromium child (`--type=renderer`, `--type=gpu-process`,
 *                `--type=utility`, ...). Never touched: killing one closes the
 *                window.
 * - `live`     — the host row the GUI launched (`dsh-desktop-host`). Never
 *                touched.
 * - `runner`   — a shell/tool subprocess the harness spawned (its command
 *                line carries `dsh-subprocess-local`). Never touched.
 * - `probe`    — a host serving a profile other than the live one, or on a
 *                port other than the live one. This is the leak this plugin
 *                exists for.
 * - `legacy`   — a host row launched straight from the installed `cli.js`
 *                without a profile/port marker (the pre-desktop launch
 *                shape). Also a stray host.
 *
 * `probe` wins over `legacy` when both match, and the parent of the live host
 * is never reclaimed (the GUI's own supervisor outlives the window).
 *
 * ## Platform
 *
 * Windows only: it uses `Win32_Process` for command lines. On other platforms
 * the row still loads and is a no-op.
 *
 * @module dsh-cpu-guard
 */

import { execFile } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'cpu-guard'

/**
 * The Host is useful on its own: it needs no service. It is inert until its
 * timer fires, so it must not gate any other row.
 */
export const inject = []

/**
 * Defaults. A `Config` schema is optional for a plugin; this one declares
 * none so the package stays dependency-free (a linked workspace bundle cannot
 * resolve the harness's hoisted `@deepseek-ai/schemastery` by bare name).
 * Every knob is still overridable from the Loader patch row's `config`.
 */
const DEFAULTS = {
  enabled: true,
  intervalMs: 60_000,
  kill: true,
  warnOnly: false,
  traceToFile: false,
}

/** Executable base name of the Harness (Electron or standalone Node). */
const EXE_NAMES = ['DeepSeek Harness.exe', 'dsh.exe', 'dsh']

/** Marker that identifies a spawned shell/tool runner. */
const RUNNER_MARKER = 'dsh-subprocess-local'

/** Marker carried by the watchdog wrapper process this plugin may spawn. */
const WATCHDOG_MARKER = 'dsh-cpu-guard-runner'

/** A stray host must have run at least this long before it is reclaimed. */
const MIN_ORPHAN_AGE_MS = 60_000

/** The live host's port, parsed once from its own argv or the boot URL. */
function liveIdentity() {
  const profile = process.env.DSH_PROFILE ?? ''
  const profileDir = process.env.DSH_PROFILE_DIR ?? ''
  let port = ''
  const webUrl = process.env.DSH_WEB_URL ?? ''
  const match = /:(\d+)/.exec(webUrl)
  if (match !== null) port = match[1]
  return { profile, profileDir, port }
}

/**
 * Parse the `--profile <name>` and `--port <n>` markers out of a command line.
 * @param {string} commandLine
 */
function hostMarkers(commandLine) {
  const profile = /--profile\s+(?:"([^"]+)"|(\S+))/.exec(commandLine)
  const port = /--port\s+(\d+)/.exec(commandLine)
  return {
    profile: profile === null ? '' : (profile[1] ?? profile[2] ?? ''),
    port: port === null ? '' : port[1],
  }
}

/**
 * Classify one process.
 * @param {{ name: string, commandLine: string }} process
 * @param {{ profile: string, port: string }} live
 * @returns {'skip'|'probe'|'legacy'}
 */
export function classify(process, live) {
  const commandLine = process.commandLine ?? ''

  // Chromium children: a renderer/gpu/utility child of ANY Harness instance.
  if (commandLine.includes('--type=')) return 'skip'

  // Shell and tool subprocesses spawned through the harness runner.
  if (commandLine.includes(RUNNER_MARKER)) return 'skip'

  // Our own watchdog wrapper, if one was ever started.
  if (commandLine.includes(WATCHDOG_MARKER)) return 'skip'

  // ---------------------------------------------------------------------
  // Order matters below. A stray host is launched by the SAME cli.js entry
  // this GUI uses, so its argv contains `dsh-desktop-host` as well. Matching
  // that package name as a SKIP before looking for the profile/port markers
  // would make this classifier a no-op on exactly the process it targets.
  // So the marker test runs first, and the live marker is matched against the
  // host ENTRY POINT (`.../dsh-desktop-host/lib/index.js`), never the package
  // name alone.
  // ---------------------------------------------------------------------

  // A host that names its profile or port is a candidate only when either
  // differs from the live one.
  const markers = hostMarkers(commandLine)
  if (markers.profile !== '' || markers.port !== '') {
    if (
      (markers.profile !== '' && live.profile !== '' && markers.profile !== live.profile) ||
      (markers.port !== '' && live.port !== '' && markers.port !== live.port)
    ) {
      return 'probe'
    }
    // Same profile/port as the live app: it is the live app (or a duplicate
    // that the OS would not have allowed to bind the same port). Leave it.
    return 'skip'
  }

  // The GUI's own host row: the desktop host's `index.js` entry point.
  if (/dsh-desktop-host[/\\]lib[/\\]index\.js/.test(commandLine)) return 'skip'

  // No marker at all: a host launched straight from the installed cli.js.
  if (/dsh-desktop-host[/\\]lib[/\\]cli\.js/.test(commandLine)) return 'legacy'

  return 'skip'
}

/** @returns {Promise<Array<{ pid: number, ppid: number, ageMs: number, commandLine: string }>>} */
function listHarnessProcesses() {
  return new Promise((resolve, reject) => {
    const script = [
      "$ErrorActionPreference='Stop'",
      `$names = @(${EXE_NAMES.map((n) => `'${n.replace(/'/g, "''")}'`).join(',')})`,
      "$quoted = $names | ForEach-Object { \"Name='$_'\" }",
      '$filter = $quoted -join " OR "',
      'Get-CimInstance Win32_Process -Filter $filter |',
      '  Select-Object ProcessId,ParentProcessId,Name,CommandLine,CreationDate |',
      '  ConvertTo-Json -Compress -Depth 3',
    ].join('\n')
    execFile(
      'pwsh',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 20_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error !== null && stdout.trim() === '') {
          reject(error)
          return
        }
        try {
          const text = stdout.trim()
          if (text === '') {
            resolve([])
            return
          }
          const parsed = JSON.parse(text)
          const rows = Array.isArray(parsed) ? parsed : [parsed]
          const now = Date.now()
          resolve(
            rows.map((row) => {
              // CreationDate is an ISO string under PowerShell 7.
              const created = row.CreationDate === null ? now : Date.parse(row.CreationDate)
              return {
                pid: Number(row.ProcessId),
                ppid: Number(row.ParentProcessId),
                name: String(row.Name ?? ''),
                commandLine: String(row.CommandLine ?? ''),
                ageMs: Number.isFinite(created) ? now - created : 0,
              }
            }),
          )
        } catch (parseError) {
          reject(parseError)
        }
      },
    )
  })
}

/**
 * Terminate one process by id.
 * @param {number} pid
 */
function terminate(pid) {
  return new Promise((resolve) => {
    const script = [
      `try { Stop-Process -Id ${pid} -Force -ErrorAction Stop; 'killed' }`,
      "catch { 'failed: ' + $_.Exception.Message }",
    ].join('\n')
    execFile(
      'pwsh',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 15_000 },
      (error, stdout) => {
        const text = stdout.trim()
        if (text === 'killed') resolve({ ok: true })
        else resolve({ ok: false, reason: text === '' ? String(error?.message ?? 'unknown') : text })
      },
    )
  })
}

/**
 * Attach the watchdog.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ enabled?: boolean, intervalMs?: number, kill?: boolean, warnOnly?: boolean }} config
 */
export function apply(ctx, config = {}) {
  const settings = {
    enabled: config.enabled ?? DEFAULTS.enabled,
    intervalMs: Math.max(15_000, config.intervalMs ?? DEFAULTS.intervalMs),
    kill: config.kill ?? DEFAULTS.kill,
    warnOnly: config.warnOnly ?? DEFAULTS.warnOnly,
    traceToFile: config.traceToFile ?? DEFAULTS.traceToFile,
  }
  if (!settings.enabled) return
  if (process.platform !== 'win32') return

  // Durable trace, off by default: the Host's console is not observable from
  // outside, so `traceToFile` appends a line per decision to
  // `$DSH_HOME/cpu-guard.log` when someone needs to confirm it is running.
  // Set via the Loader row's config or `DSH_CPU_GUARD_TRACE=1`.
  const traceToFile =
    settings.traceToFile || process.env.DSH_CPU_GUARD_TRACE === '1'
  const trace = (line) => {
    if (!traceToFile) return
    try {
      appendFileSync(
        join(homedir(), '.dsh', 'cpu-guard.log'),
        `${new Date().toISOString()} pid=${process.pid} ${line}\n`,
      )
    } catch {}
  }

  // `ctx.logger` is a getter returning a logger object, so the level methods
  // live on it directly (`ctx.logger.info`), and every call is optional-chained
  // and guarded: logging must never break the watchdog.
  const info = (message) => {
    try {
      ctx.logger?.info?.(`[cpu-guard] ${message}`)
    } catch {}
    trace(`INFO ${message}`)
  }
  const warn = (message) => {
    try {
      ctx.logger?.warn?.(`[cpu-guard] ${message}`)
    } catch {}
    trace(`WARN ${message}`)
  }
  const debug = (message) => {
    try {
      ctx.logger?.debug?.(`[cpu-guard] ${message}`)
    } catch {}
    trace(`DEBUG ${message}`)
  }
  const live = liveIdentity()
  let running = false
  let interval = 0
  let bootTimer = 0
  let lastReportAt = 0
  let reclaimedTotal = 0
  let disposed = false

  /** One scan: classify every Harness process, reclaim the strays. */
  const scan = async () => {
    if (running || disposed) return { skipped: true }
    running = true
    try {
      const processes = await listHarnessProcesses()

      // Never reclaim the live GUI host or its supervisor. The supervisor is
      // the parent of the row whose argv carries the desktop host's index.js
      // entry point, and it outlives the window.
      const keep = new Set([process.pid])
      for (const row of processes) {
        if (/dsh-desktop-host[/\\]lib[/\\]index\.js/.test(row.commandLine)) keep.add(row.pid)
      }
      for (const row of processes) {
        if (keep.has(row.pid) && row.ppid > 0) keep.add(row.ppid)
      }

      const strays = []
      for (const row of processes) {
        if (keep.has(row.pid) || row.pid <= 0) continue
        if (row.ageMs < MIN_ORPHAN_AGE_MS) continue
        const bucket = classify(row, live)
        if (bucket === 'skip') continue
        strays.push({ ...row, bucket })
      }

      const now = Date.now()
      if (strays.length > 0) {
        if (settings.warnOnly || !settings.kill) {
          for (const row of strays) {
            warn(
              `stray Harness host pid ${row.pid} (${row.bucket}, age ${Math.round(row.ageMs / 1000)}s) - report only`,
            )
          }
        } else {
          for (const row of strays) {
            const result = await terminate(row.pid)
            if (result.ok) {
              reclaimedTotal += 1
              info(`reclaimed stray Harness host pid ${row.pid} (${row.bucket})`)
            } else {
              warn(`could not reclaim pid ${row.pid}: ${result.reason}`)
            }
          }
        }
      }

      // Low-cost attribution line, at most once a minute.
      if (now - lastReportAt >= 60_000) {
        lastReportAt = now
        const helpers = processes.filter((row) => row.commandLine.includes('--type=')).length
        const hosts = processes.length - helpers
        debug(
          `${processes.length} Harness process(es): ${hosts} host, ${helpers} helper` +
            (reclaimedTotal > 0 ? `; ${reclaimedTotal} stray reclaimed since start` : ''),
        )
      }

      return { strays: strays.map((row) => ({ pid: row.pid, bucket: row.bucket })) }
    } catch (error) {
      warn(`scan failed: ${String(error?.message ?? error)}`)
      return { error: String(error?.message ?? error) }
    } finally {
      running = false
    }
  }

  // Everything goes inside `ctx.effect` so Cordis owns the lifetime: the timer
  // is torn down when the row unloads or reloads.
  ctx.effect(() => {
    debug(
      `armed: scanning every ${Math.round(settings.intervalMs / 1000)}s for stray hosts` +
        ` (live profile "${live.profile || '?'}", port "${live.port || '?'}")`,
    )

    // Let the live host finish booting before the first scan, so a window that
    // is still starting up is never mistaken for a stray.
    bootTimer = setTimeout(() => {
      if (disposed) return
      void scan()
      interval = setInterval(() => {
        void scan()
      }, settings.intervalMs)
      interval.unref?.()
    }, 15_000)
    bootTimer.unref?.()

    return () => {
      disposed = true
      clearTimeout(bootTimer)
      clearInterval(interval)
    }
  }, 'cpu-guard: stray host watchdog')
}

export default { name, inject, apply }
