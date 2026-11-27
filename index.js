/**
 * Blender capability for DeepSeek Harness.
 *
 * Registers three model-facing tools that drive an installed Blender binary in
 * background mode, plus a runtime `blender` skill that documents the headless
 * workflow. Every call owns one short-lived Blender process: state does not
 * survive between calls, so scripts save or rebuild what later calls need.
 *
 * @module @sweetpoints/dsh-blender
 */

import { spawn } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'tool-blender'
export const inject = ['tools', 'workingDirectory']

const HERE = dirname(fileURLToPath(import.meta.url))
const RESULT_MARKER = 'DSH_BLENDER_RESULT '
const DEFAULT_TIMEOUT_MS = 300_000
const MIN_TIMEOUT_MS = 1_000
const MAX_TIMEOUT_MS = 1_800_000
const DEFAULT_MAX_OUTPUT_BYTES = 32_768

const DEFAULTS = Object.freeze({
  blenderPath: '',
  timeoutMs: DEFAULT_TIMEOUT_MS,
  maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
  factoryStartup: true,
})

const ENGINE_HINT = 'Render engine id; common values are BLENDER_EEVEE, BLENDER_WORKBENCH, and CYCLES. Defaults to the engine stored in the file.'

/* ------------------------------------------------------------------ config */

function normalizeConfig(config) {
  const raw = isRecord(config) ? config : {}
  const blenderPath = typeof raw.blenderPath === 'string' ? raw.blenderPath.trim() : DEFAULTS.blenderPath
  const timeoutMs = isFiniteNumber(raw.timeoutMs) && raw.timeoutMs >= MIN_TIMEOUT_MS
    ? Math.floor(Math.min(raw.timeoutMs, MAX_TIMEOUT_MS))
    : DEFAULTS.timeoutMs
  const maxOutputBytes = isFiniteNumber(raw.maxOutputBytes) && raw.maxOutputBytes >= 1024
    ? Math.floor(raw.maxOutputBytes)
    : DEFAULTS.maxOutputBytes
  const factoryStartup = typeof raw.factoryStartup === 'boolean' ? raw.factoryStartup : DEFAULTS.factoryStartup
  return { blenderPath, timeoutMs, maxOutputBytes, factoryStartup }
}

/* ------------------------------------------------------------------ helpers */

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function expandHome(candidate) {
  return candidate.startsWith('~/') ? join(homedir(), candidate.slice(2)) : candidate
}

function platformCandidates() {
  const candidates = ['/opt/homebrew/bin/blender', '/usr/local/bin/blender', '/usr/bin/blender']
  if (process.platform === 'darwin') {
    candidates.push('/Applications/Blender.app/Contents/MacOS/Blender')
    candidates.push('/Applications/Blender.app/Contents/MacOS/blender')
    try {
      for (const entry of readdirSync('/Applications')) {
        if (/^Blender[^/]*\.app$/.test(entry)) {
          candidates.push(`/Applications/${entry}/Contents/MacOS/Blender`)
          candidates.push(`/Applications/${entry}/Contents/MacOS/blender`)
        }
      }
    } catch {
      // /Applications is unreadable; the fixed candidates above still apply.
    }
  } else if (process.platform === 'win32') {
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
      if (typeof base !== 'string' || base === '') continue
      const root = join(base, 'Blender Foundation')
      try {
        for (const entry of readdirSync(root)) candidates.push(join(root, entry, 'blender.exe'))
      } catch {
        // No Blender Foundation directory under this Program Files root.
      }
    }
  }
  return candidates
}

/** Resolve the Blender binary from config, environment, then platform defaults. */
function findBlender(configured) {
  const candidates = [configured, process.env.BLENDER_PATH, ...platformCandidates()]
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.trim() === '') continue
    try {
      if (statSync(expandHome(candidate.trim())).isFile()) return expandHome(candidate.trim())
    } catch {
      // Not this candidate; try the next one.
    }
  }
  return undefined
}

function missingBlenderMessage() {
  return 'Blender executable not found. Install Blender, or set the plugin\'s blenderPath config (or the BLENDER_PATH environment variable) to the Blender binary. '
    + 'Searched BLENDER_PATH, common install locations, and the configured path.'
}

async function sessionDirectory(ctx, exec) {
  if (exec.agent !== undefined) {
    try {
      return await ctx.workingDirectory.ensure(exec.agent, exec.signal)
    } catch {
      // Fall back to the deployment directory; an aborted signal still stops the child.
    }
  }
  return ctx.workingDirectory.defaultDirectory
}

function resolveTimeout(requested, fallback) {
  if (!isFiniteNumber(requested) || requested <= 0) return fallback
  return Math.floor(Math.min(Math.max(requested, MIN_TIMEOUT_MS), MAX_TIMEOUT_MS))
}

function optionalString(args, key) {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`invalid ${key}: expected a non-empty string`)
  }
  return value
}

function optionalInteger(args, key, min, max) {
  const value = args[key]
  if (value === undefined) return undefined
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`invalid ${key}: expected an integer from ${min} to ${max}`)
  }
  return value
}

function optionalBoolean(args, key) {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new Error(`invalid ${key}: expected a boolean`)
  return value
}

function arrayOfStrings(args, key) {
  const value = args[key]
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string')) {
    throw new Error(`invalid ${key}: expected an array of strings`)
  }
  return value
}

function requireBlendFile(cwd, raw) {
  const absolute = resolve(cwd, raw)
  try {
    if (!statSync(absolute).isFile()) throw new Error('not a file')
  } catch {
    throw new Error(`no such .blend file: ${absolute}`)
  }
  return absolute
}

function safeReadFileSync(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

/* ------------------------------------------------------------- subprocess */

function createCollector(limit) {
  return { text: '', limit }
}

function appendChunk(collector, chunk) {
  collector.text += chunk
  if (collector.text.length > collector.limit * 2) {
    collector.text = collector.text.slice(-collector.limit)
  }
}

function takeText(collector) {
  if (collector.text.length <= collector.limit) return collector.text
  return `[trimmed to the last ${collector.limit} characters]\n${collector.text.slice(-collector.limit)}`
}

function boundHead(text, limit) {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n… [truncated: ${text.length - limit} more characters]`
}

function boundTail(text, limit) {
  if (text.length <= limit) return text
  return `[trimmed to the last ${limit} characters]\n${text.slice(-limit)}`
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

function buildBlenderArgs({ blend, script, extra, factoryStartup }) {
  const args = ['--background']
  if (factoryStartup) args.push('--factory-startup')
  if (blend !== undefined) args.push(blend)
  args.push('--python-exit-code', '1', '-P', script)
  if (extra.length > 0) args.push('--', ...extra)
  return args
}

/** Run one Blender process to completion, bounding captured output. */
function spawnBlender({ binary, args, cwd, timeoutMs, signal, cap }) {
  return new Promise((resolvePromise) => {
    let child
    try {
      child = spawn(binary, args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONUNBUFFERED: '1' },
      })
    } catch (error) {
      resolvePromise({ spawnError: error, exitCode: -1, stdout: '', stderr: '', durationMs: 0, timedOut: false })
      return
    }

    const limit = Math.max(cap * 2, 65_536)
    const stdout = createCollector(limit)
    const stderr = createCollector(limit)
    const startedAt = Date.now()
    let settled = false
    let timedOut = false
    let killTimer

    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer !== undefined) clearTimeout(killTimer)
      signal?.removeEventListener('abort', onAbort)
      resolvePromise({
        ...result,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout: takeText(stdout),
        stderr: takeText(stderr),
      })
    }

    const kill = () => {
      try {
        child.kill('SIGKILL')
      } catch {
        // The process already exited.
      }
    }

    const onAbort = () => kill()

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGTERM')
      } catch {
        // The process already exited.
      }
      killTimer = setTimeout(kill, 5_000)
      killTimer.unref?.()
    }, timeoutMs)

    if (signal !== undefined) {
      if (signal.aborted) kill()
      else signal.addEventListener('abort', onAbort, { once: true })
    }

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => appendChunk(stdout, chunk))
    child.stderr.on('data', chunk => appendChunk(stderr, chunk))
    child.on('error', error => finish({ spawnError: error, exitCode: -1 }))
    child.on('close', code => finish({ exitCode: typeof code === 'number' ? code : -1 }))
  })
}

/** JSON has no negative zero; normalize a parsed marker value before validation. */
function sanitizeMarkerValue(value) {
  if (typeof value === 'number') return Object.is(value, -0) ? 0 : value
  if (Array.isArray(value)) return value.map(sanitizeMarkerValue)
  if (isRecord(value)) {
    const result = {}
    for (const [key, entry] of Object.entries(value)) result[key] = sanitizeMarkerValue(entry)
    return result
  }
  return value
}

function parseMarker(stdout) {
  const lines = stdout.split(/\r?\n/)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]
    if (line === undefined || !line.startsWith(RESULT_MARKER)) continue
    try {
      return sanitizeMarkerValue(JSON.parse(line.slice(RESULT_MARKER.length)))
    } catch {
      return undefined
    }
  }
  return undefined
}

function failureDetail(result) {
  const parts = []
  if (result.timedOut) parts.push('The process was stopped after the call timed out.')
  if (result.stderr.trim() !== '') parts.push(`stderr:\n${result.stderr.trim()}`)
  if (result.stdout.trim() !== '') parts.push(`stdout:\n${result.stdout.trim()}`)
  return boundTail(parts.join('\n\n'), 6_000)
}

function timestampSuffix() {
  const now = new Date()
  const pad = value => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`
}

/* -------------------------------------------------------------- rendering */

function renderRunResult(value) {
  const status = value.timedOut
    ? `Blender was stopped after ${value.durationMs} ms (timeout).`
    : `Blender exited with code ${value.exitCode} in ${value.durationMs} ms.`
  const sections = [status]
  if (value.stdout.trim() !== '') sections.push(`stdout:\n\`\`\`\n${value.stdout.replace(/\s+$/, '')}\n\`\`\``)
  if (value.stderr.trim() !== '') sections.push(`stderr:\n\`\`\`\n${value.stderr.replace(/\s+$/, '')}\n\`\`\``)
  if (value.stdout.trim() === '' && value.stderr.trim() === '') sections.push('No output.')
  return [{ type: 'text', text: sections.join('\n\n') }]
}

function renderRenderResult(value) {
  const seconds = (value.durationMs / 1000).toFixed(2)
  return [{
    type: 'text',
    text: `Rendered frame ${value.frame} with ${value.engine} at ${value.width}x${value.height} in ${seconds}s.\n`
      + `${value.path} (${formatBytes(value.bytes)})\n`
      + 'Use read_image on the path to inspect the result.',
  }]
}

function renderInspectResult(value, maxOutputBytes) {
  const text = JSON.stringify(value, null, 2)
  return [{ type: 'text', text: boundHead(text, maxOutputBytes) }]
}

function textFromContent(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function presentTerminalCall(args) {
  const parts = []
  if (isRecord(args)) {
    if (typeof args.blend === 'string' && args.blend !== '') parts.push(args.blend)
    if (typeof args.script === 'string' && args.script !== '') parts.push(args.script)
    if (parts.length === 0 && typeof args.code === 'string') parts.push('inline Python')
    if (parts.length === 0 && typeof args.output === 'string') parts.push(args.output)
  }
  return {
    card: 'terminal',
    title: 'Blender',
    ...parts.length > 0 ? { description: parts.join(' · ') } : {},
  }
}

function presentTerminalResult(args, result) {
  const value = isRecord(result.value) ? result.value : undefined
  const exitCode = value !== undefined && Number.isInteger(value.exitCode)
    ? value.exitCode
    : result.isError ? 1 : 0
  return {
    card: 'terminal',
    title: 'Blender',
    output: textFromContent(result.content),
    exitCode,
  }
}

/* ------------------------------------------------------------------- tools */

function createTools(ctx, options) {
  /** Shared prologue for every tool call. */
  async function prepare(exec) {
    const blender = findBlender(options.blenderPath)
    if (blender === undefined) throw new Error(missingBlenderMessage())
    return { blender, cwd: await sessionDirectory(ctx, exec) }
  }

  const runTool = {
    name: 'blender_run',
    description: 'Run a Python script inside Blender in background mode. Use it to build or edit scenes, apply modifiers and geometry nodes, animate, import or export formats (glTF, FBX, OBJ, STL), and do anything the render and inspect tools do not cover. `bpy` is available and print() output is returned. Provide exactly one of `code` or `script`. State does not persist between calls: save a .blend or rebuild the scene each time. Background mode has no viewport, so viewport-only operators fail; prefer the data API.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        code: { type: 'string', description: 'Python source to execute. Mutually exclusive with script.' },
        script: { type: 'string', description: 'Path to an existing .py file to run, relative to the session working directory. Mutually exclusive with code.' },
        blend: { type: 'string', description: 'A .blend file to open before running the script, relative to the session working directory.' },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Extra arguments appended after `--`; the script reads them with sys.argv.',
        },
        timeoutMs: { type: 'integer', description: 'Kill Blender after this many milliseconds; defaults to the plugin timeout (300000) and is capped at 1800000.' },
        factoryStartup: { type: 'boolean', description: 'Load factory settings instead of the user\'s startup file, preferences, and addons. Defaults to true.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          exitCode: { type: 'integer' },
          timedOut: { type: 'boolean' },
          durationMs: { type: 'integer' },
          stdout: { type: 'string' },
          stderr: { type: 'string' },
        },
        required: ['exitCode', 'timedOut', 'durationMs', 'stdout', 'stderr'],
      },
      render: (_args, value) => renderRunResult(value),
    },
    presentCall: presentTerminalCall,
    presentResult: presentTerminalResult,
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('invalid arguments: expected an object')
      const code = optionalString(args, 'code')
      const scriptPath = optionalString(args, 'script')
      if (code === undefined && scriptPath === undefined) throw new Error('provide `code` or `script`')
      if (code !== undefined && scriptPath !== undefined) throw new Error('provide only one of `code` or `script`')
      const blend = optionalString(args, 'blend')
      const extraArgs = arrayOfStrings(args, 'args')
      const timeoutMs = resolveTimeout(args.timeoutMs, options.timeoutMs)
      const factoryStartup = optionalBoolean(args, 'factoryStartup') ?? options.factoryStartup
      const { blender, cwd } = await prepare(exec)

      let source = code
      if (scriptPath !== undefined) {
        const absolute = resolve(cwd, scriptPath)
        try {
          source = await readFile(absolute, 'utf8')
        } catch {
          throw new Error(`cannot read Python script: ${absolute}`)
        }
      }
      const blendPath = blend === undefined ? undefined : requireBlendFile(cwd, blend)

      const work = await mkdtemp(join(tmpdir(), 'dsh-blender-'))
      try {
        const scriptFile = join(work, 'script.py')
        await writeFile(scriptFile, source, 'utf8')
        const result = await spawnBlender({
          binary: blender,
          args: buildBlenderArgs({ blend: blendPath, script: scriptFile, extra: extraArgs, factoryStartup }),
          cwd,
          timeoutMs,
          signal: exec.signal,
          cap: options.maxOutputBytes,
        })
        if (result.spawnError !== undefined) {
          throw new Error(`could not start Blender (${blender}): ${result.spawnError.message}`)
        }
        if (!result.timedOut && result.exitCode !== 0) {
          throw new Error(`Blender exited with code ${result.exitCode}.\n\n${failureDetail(result)}`)
        }
        return {
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          durationMs: result.durationMs,
          stdout: boundTail(result.stdout, options.maxOutputBytes),
          stderr: boundTail(result.stderr, options.maxOutputBytes),
        }
      } finally {
        await rm(work, { recursive: true, force: true })
      }
    },
  }

  const renderTool = {
    name: 'blender_render',
    description: 'Render one frame from a .blend file (or the default startup scene) to an image with Blender in background mode, and return the image path. The result is a file on disk: inspect it with read_image. Iterate at low resolution and raise it for the final pass.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        blend: { type: 'string', description: 'A .blend file to render, relative to the session working directory. Omit to render the factory startup scene.' },
        output: { type: 'string', description: 'Output image path, relative to the session working directory. Defaults to renders/blender-<timestamp>.png in the session directory. A missing extension follows the format option.' },
        frame: { type: 'integer', description: 'Frame to render. Defaults to the scene\'s current frame.' },
        camera: { type: 'string', description: 'Name of the camera object to render from. Defaults to the scene\'s active camera.' },
        engine: { type: 'string', description: ENGINE_HINT },
        width: { type: 'integer', description: 'Resolution width in pixels, from 1 to 16384. Defaults to the file\'s setting.' },
        height: { type: 'integer', description: 'Resolution height in pixels, from 1 to 16384. Defaults to the file\'s setting.' },
        samples: { type: 'integer', description: 'Render samples, from 1 to 100000, applied to the active engine (Cycles samples or EEVEE render samples).' },
        transparent: { type: 'boolean', description: 'Render with a transparent background (film transparent).' },
        timeoutMs: { type: 'integer', description: 'Kill Blender after this many milliseconds; defaults to the plugin timeout (300000) and is capped at 1800000.' },
        factoryStartup: { type: 'boolean', description: 'Load factory settings instead of the user\'s startup file, preferences, and addons. Defaults to true.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string' },
          bytes: { type: 'integer' },
          width: { type: 'integer' },
          height: { type: 'integer' },
          engine: { type: 'string' },
          frame: { type: 'integer' },
          durationMs: { type: 'integer' },
          stdout: { type: 'string' },
        },
        required: ['path', 'bytes', 'width', 'height', 'engine', 'frame', 'durationMs', 'stdout'],
      },
      render: (_args, value) => renderRenderResult(value),
    },
    presentCall: presentTerminalCall,
    presentResult: presentTerminalResult,
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('invalid arguments: expected an object')
      const blend = optionalString(args, 'blend')
      const requestedOutput = optionalString(args, 'output')
      const frame = optionalInteger(args, 'frame', -1_000_000, 1_000_000)
      const camera = optionalString(args, 'camera')
      const engine = optionalString(args, 'engine')
      const width = optionalInteger(args, 'width', 1, 16_384)
      const height = optionalInteger(args, 'height', 1, 16_384)
      const samples = optionalInteger(args, 'samples', 1, 100_000)
      const transparent = optionalBoolean(args, 'transparent')
      const timeoutMs = resolveTimeout(args.timeoutMs, options.timeoutMs)
      const factoryStartup = optionalBoolean(args, 'factoryStartup') ?? options.factoryStartup
      const { blender, cwd } = await prepare(exec)

      const blendPath = blend === undefined ? undefined : requireBlendFile(cwd, blend)
      const output = resolve(cwd, requestedOutput ?? join('renders', `blender-${timestampSuffix()}.png`))
      const extension = extname(output).toLowerCase()
      const format = ({ '.jpg': 'JPEG', '.jpeg': 'JPEG', '.webp': 'WEBP', '.png': 'PNG' })[extension] ?? 'PNG'
      const finalOutput = extension === '' ? `${output}.png` : output
      await mkdir(dirname(finalOutput), { recursive: true })

      const work = await mkdtemp(join(tmpdir(), 'dsh-blender-'))
      try {
        const jobFile = join(work, 'job.json')
        await writeFile(jobFile, JSON.stringify({
          output: finalOutput,
          format,
          ...frame !== undefined ? { frame } : {},
          ...camera !== undefined ? { camera } : {},
          ...engine !== undefined ? { engine } : {},
          ...width !== undefined ? { width } : {},
          ...height !== undefined ? { height } : {},
          ...samples !== undefined ? { samples } : {},
          ...transparent !== undefined ? { transparent } : {},
        }), 'utf8')
        const timeStarted = Date.now()
        const result = await spawnBlender({
          binary: blender,
          args: buildBlenderArgs({
            blend: blendPath,
            script: join(HERE, 'python', 'render.py'),
            extra: [jobFile],
            factoryStartup,
          }),
          cwd,
          timeoutMs,
          signal: exec.signal,
          cap: options.maxOutputBytes,
        })
        if (result.spawnError !== undefined) {
          throw new Error(`could not start Blender (${blender}): ${result.spawnError.message}`)
        }
        if (result.timedOut) {
          throw new Error(`Blender render timed out after ${timeoutMs} ms.\n\n${failureDetail(result)}`)
        }
        if (result.exitCode !== 0) {
          throw new Error(`Blender render failed (exit ${result.exitCode}).\n\n${failureDetail(result)}`)
        }
        const info = parseMarker(result.stdout)
        if (info === undefined) {
          throw new Error(`Blender finished without reporting a render result.\n\n${failureDetail(result)}`)
        }
        let bytes = 0
        try {
          bytes = statSync(finalOutput).size
        } catch {
          throw new Error(`Blender reported a render but no image exists at ${finalOutput}.`)
        }
        return {
          path: finalOutput,
          bytes,
          width: info.width,
          height: info.height,
          engine: String(info.engine),
          frame: info.frame,
          durationMs: Date.now() - timeStarted,
          stdout: boundTail(result.stdout, options.maxOutputBytes),
        }
      } finally {
        await rm(work, { recursive: true, force: true })
      }
    },
  }

  const inspectTool = {
    name: 'blender_inspect',
    description: 'Summarize a .blend file: scene and render settings, frame range, objects with transforms/materials/mesh statistics, collections, materials, images, actions, and data-block counts. Use it before editing an existing scene to learn object, camera, and material names.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        blend: { type: 'string', description: 'The .blend file to inspect, relative to the session working directory.' },
        maxObjects: { type: 'integer', description: 'Maximum objects to list, from 1 to 5000. Defaults to 200; the total count is always reported.' },
        timeoutMs: { type: 'integer', description: 'Kill Blender after this many milliseconds; defaults to the plugin timeout (300000).' },
        factoryStartup: { type: 'boolean', description: 'Load factory settings instead of the user\'s preferences and addons. Defaults to true; the file\'s own data is unaffected.' },
      },
      required: ['blend'],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => renderInspectResult(value, options.maxOutputBytes),
    },
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('invalid arguments: expected an object')
      const blend = optionalString(args, 'blend')
      if (blend === undefined) throw new Error('`blend` is required')
      const maxObjects = optionalInteger(args, 'maxObjects', 1, 5_000) ?? 200
      const timeoutMs = resolveTimeout(args.timeoutMs, options.timeoutMs)
      const factoryStartup = optionalBoolean(args, 'factoryStartup') ?? options.factoryStartup
      const { blender, cwd } = await prepare(exec)
      const blendPath = requireBlendFile(cwd, blend)

      const work = await mkdtemp(join(tmpdir(), 'dsh-blender-'))
      try {
        const jobFile = join(work, 'job.json')
        await writeFile(jobFile, JSON.stringify({ file: blendPath, maxObjects }), 'utf8')
        const result = await spawnBlender({
          binary: blender,
          args: buildBlenderArgs({
            blend: blendPath,
            script: join(HERE, 'python', 'inspect.py'),
            extra: [jobFile],
            factoryStartup,
          }),
          cwd,
          timeoutMs,
          signal: exec.signal,
          cap: options.maxOutputBytes,
        })
        if (result.spawnError !== undefined) {
          throw new Error(`could not start Blender (${blender}): ${result.spawnError.message}`)
        }
        if (result.timedOut) {
          throw new Error(`Blender inspection timed out after ${timeoutMs} ms.\n\n${failureDetail(result)}`)
        }
        if (result.exitCode !== 0) {
          throw new Error(`Blender inspection failed (exit ${result.exitCode}).\n\n${failureDetail(result)}`)
        }
        const summary = parseMarker(result.stdout)
        if (summary === undefined) {
          throw new Error(`Blender finished without reporting a scene summary.\n\n${failureDetail(result)}`)
        }
        return summary
      } finally {
        await rm(work, { recursive: true, force: true })
      }
    },
  }

  const viewsTool = {
    name: 'blender_views',
    description: 'Render orthographic QC views of a .blend or the whole scene (front, back, left, right, top) into a directory and return their paths plus the scene bounds. Use it to check silhouette, proportions, symmetry, floating parts, and placement before a beauty render; read the images with read_image.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        blend: { type: 'string', description: 'A .blend file to open, relative to the session working directory. Omit to render the factory startup scene.' },
        object: { type: 'string', description: 'Frame only this object. Defaults to every visible mesh in the scene.' },
        views: {
          type: 'array',
          items: { type: 'string', enum: ['front', 'back', 'left', 'right', 'top'] },
          description: 'Views to render. Defaults to front, right, back, and top. front looks from -Y, right from +X, top from +Z.',
        },
        exclude: {
          type: 'array',
          items: { type: 'string' },
          description: 'Object names to leave out of the framing and the render, such as a room-sized backdrop.',
        },
        output: { type: 'string', description: 'Output directory, relative to the session working directory. Defaults to renders/views-<timestamp>.' },
        width: { type: 'integer', description: 'Image width in pixels, from 64 to 4096. Defaults to 768.' },
        height: { type: 'integer', description: 'Image height in pixels, from 64 to 4096. Defaults to 768.' },
        timeoutMs: { type: 'integer', description: 'Kill Blender after this many milliseconds; defaults to the plugin timeout (300000).' },
        factoryStartup: { type: 'boolean', description: 'Load factory settings instead of the user\'s preferences and addons. Defaults to true.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          dir: { type: 'string' },
          bounds: { type: 'object' },
          blender: { type: 'string' },
          width: { type: 'integer' },
          height: { type: 'integer' },
          views: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string' },
                path: { type: 'string' },
                bytes: { type: 'integer' },
              },
              required: ['name', 'path', 'bytes'],
            },
          },
        },
        required: ['dir', 'bounds', 'blender', 'width', 'height', 'views'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: `Rendered ${value.views.length} QC view(s) into ${value.dir}.\n`
          + value.views.map(view => `- ${view.name}: ${view.path} (${formatBytes(view.bytes)})`).join('\n')
          + `\nScene bounds: ${value.bounds.size.join(' × ')} (min ${value.bounds.min.join(', ')}).\n`
          + 'Read each view with read_image and compare it with the reference before changing geometry.',
      }],
    },
    presentCall: presentTerminalCall,
    presentResult: presentTerminalResult,
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('invalid arguments: expected an object')
      const blend = optionalString(args, 'blend')
      const target = optionalString(args, 'object')
      const exclude = Array.isArray(args.exclude) ? args.exclude : undefined
      if (exclude !== undefined && exclude.some(name => typeof name !== 'string')) {
        throw new Error('invalid exclude: expected an array of object names')
      }
      const requestedViews = Array.isArray(args.views) ? args.views : undefined
      const validViews = ['front', 'back', 'left', 'right', 'top']
      if (requestedViews !== undefined) {
        if (requestedViews.some(view => typeof view !== 'string' || !validViews.includes(view))) {
          throw new Error(`invalid views: expected any of ${validViews.join(', ')}`)
        }
        if (requestedViews.length === 0) throw new Error('views must not be empty')
      }
      const width = optionalInteger(args, 'width', 64, 4096) ?? 768
      const height = optionalInteger(args, 'height', 64, 4096) ?? 768
      const timeoutMs = resolveTimeout(args.timeoutMs, options.timeoutMs)
      const factoryStartup = optionalBoolean(args, 'factoryStartup') ?? options.factoryStartup
      const { blender, cwd } = await prepare(exec)
      const blendPath = blend === undefined ? undefined : requireBlendFile(cwd, blend)
      const outputDir = resolve(cwd, optionalString(args, 'output') ?? join('renders', `views-${timestampSuffix()}`))
      await mkdir(outputDir, { recursive: true })

      const work = await mkdtemp(join(tmpdir(), 'dsh-blender-'))
      try {
        const jobFile = join(work, 'job.json')
        await writeFile(jobFile, JSON.stringify({
          outputDir,
          width,
          height,
          ...target !== undefined ? { object: target } : {},
          ...exclude !== undefined ? { exclude } : {},
          ...requestedViews !== undefined ? { views: requestedViews } : {},
        }), 'utf8')
        const result = await spawnBlender({
          binary: blender,
          args: buildBlenderArgs({
            blend: blendPath,
            script: join(HERE, 'python', 'views.py'),
            extra: [jobFile],
            factoryStartup,
          }),
          cwd,
          timeoutMs,
          signal: exec.signal,
          cap: options.maxOutputBytes,
        })
        if (result.spawnError !== undefined) {
          throw new Error(`could not start Blender (${blender}): ${result.spawnError.message}`)
        }
        if (result.timedOut) {
          throw new Error(`Blender QC views timed out after ${timeoutMs} ms.\n\n${failureDetail(result)}`)
        }
        if (result.exitCode !== 0) {
          throw new Error(`Blender QC views failed (exit ${result.exitCode}).\n\n${failureDetail(result)}`)
        }
        const info = parseMarker(result.stdout)
        if (info === undefined) {
          throw new Error(`Blender finished without reporting QC views.\n\n${failureDetail(result)}`)
        }
        return info
      } finally {
        await rm(work, { recursive: true, force: true })
      }
    },
  }

  return [runTool, renderTool, inspectTool, viewsTool]
}

/* ------------------------------------------------------------------- skill */

function registerSkill(ctx) {
  const skills = ctx.get('skills')
  if (skills === undefined) return
  const content = safeReadFileSync(join(HERE, 'skill', 'blender.md'))
  if (content === undefined) return
  try {
    skills.register({
      name: 'blender',
      description: 'Blender headless workflows: inspect, edit, render, and export 3D scenes with the blender_* tools.',
      whenToUse: 'Use when a task involves 3D scenes, .blend files, Blender Python (bpy), rendering, or glTF/FBX/OBJ/STL export. Load before writing non-trivial Blender scripts.',
      content,
      source: 'custom',
    })
  } catch {
    // A duplicate name from another plugin must not disable the tools.
  }
}

/* -------------------------------------------------------------------- entry */

export function apply(ctx, config = {}) {
  const options = normalizeConfig(config)
  for (const tool of createTools(ctx, options)) ctx.tools.register(tool)
  registerSkill(ctx)
}
