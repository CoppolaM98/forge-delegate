import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Run, Step } from '../types'

// forge-delegate (our fork) writes every inline delegation's event stream to
// ~/.forge-delegate/runs/inline_*.log: opencode's JSON lines plus live
// reasoning_delta lines. This mod tails that log while the tool call runs and
// draws it under the call's row (like a subagent's steps) and in a side pane.

const TOOL = 'mcp__forge-delegate__delegate'
const PANE = 'forge-live'
const MAX_STEPS = 300

const runs = atom({ plugin: 'forge-live', key: 'runs' } as const, [], { shape: 'runs-2' })

const oneLine = (t: string, max: number) => {
  const s = t.replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max - 1) + '…' : s
}
const tail = (t: string, max: number) => {
  const s = t.replace(/\s+/g, ' ').trim()
  return s.length > max ? '…' + s.slice(-(max - 1)) : s
}

// Byte length of a string in UTF-8, so the read offset stays in bytes.
const utf8Len = (s: string) => {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c <= 0xdbff) {
      n += 4
      i++
    } else n += 3
  }
  return n
}

const ICON: Record<Step['kind'], string> = { think: '💭', tool: '🔧', say: '💬', error: '⚠', note: '↻' }

function toolStep(part: any): string {
  const i = part?.state?.input ?? {}
  const path = i.filePath ?? i.path
  // A path shows its last two segments: the band has one line to spare.
  const short = path ? String(path).split(/[\\/]/).filter(Boolean).slice(-2).join('/') : undefined
  const arg = i.command ?? short ?? i.pattern ?? i.url ?? i.description ?? ''
  const failed = part?.state?.status === 'error' ? ' ✗' : ''
  return `${part?.tool ?? 'tool'}${arg ? ' ' + String(arg).split('\n')[0] : ''}${failed}`
}

// Folds a chunk of complete log lines into a run.
function apply(run: Run, text: string): Run {
  let { steps, thought } = run
  steps = [...steps]
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue
    let ev: any
    try {
      ev = JSON.parse(line)
    } catch {
      continue
    }
    if (ev.type === 'reasoning_start') thought = ''
    else if (ev.type === 'reasoning_delta') thought += ev.part?.text ?? ''
    else if (ev.type === 'reasoning' && ev.part?.text?.trim()) {
      steps.push({ kind: 'think', text: ev.part.text.trim() })
      thought = ''
    } else if (ev.type === 'tool_use' && ev.part?.tool) steps.push({ kind: 'tool', text: toolStep(ev.part) })
    else if (ev.type === 'text' && ev.part?.text?.trim()) steps.push({ kind: 'say', text: ev.part.text.trim() })
    else if (ev.type === 'fallback') steps.push({ kind: 'note', text: `fell back to ${ev.model}` })
    else if (ev.type === 'retry')
      steps.push({ kind: 'error', text: `retry ${ev.attempt ?? ''}: ${String(ev.error?.message ?? 'provider error').split('. ')[0]}` })
    else if (ev.type === 'error')
      steps.push({ kind: 'error', text: String(ev.error?.data?.message ?? ev.error?.message ?? 'error') })
  }
  return { ...run, steps: steps.slice(-MAX_STEPS), thought }
}

let timer: { cancel: () => void } | undefined
let runsDir: string | undefined
let lastTick = 0

async function dir($: any) {
  if (!runsDir) {
    const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? ''
    runsDir = `${home.replace(/[\\/]$/, '')}/.forge-delegate/runs`
  }
  return runsDir
}

async function poll($: any) {
  const list = await read($, runs)
  const active = list.filter(r => !r.isDone || r.log === undefined)
  if (active.length === 0) {
    timer?.cancel()
    timer = undefined
    return
  }
  // Redraw about once a second so the band's elapsed time moves between events.
  if (list.some(r => !r.isDone) && Date.now() - lastTick >= 1000) {
    lastTick = Date.now()
    $.ui.invalidate('ui.render')
  }
  const base = await dir($)
  for (const run of active) {
    let { log, pos } = run
    if (!log) {
      // A log touched since this call started whose forge_meta line names this
      // call's task: other sessions delegate into the same folder at the same time.
      const claimed = new Set(list.map(r => r.log).filter(Boolean))
      const entries = await $.fs.list(base).catch(() => [])
      const candidates = entries
        .filter((f: any) => f.name.startsWith('inline_') && f.name.endsWith('.log'))
        .filter((f: any) => f.mtimeMs >= run.started - 2000 && !claimed.has(`${base}/${f.name}`))
        .sort((a: any, b: any) => a.mtimeMs - b.mtimeMs)
      let pick: any
      for (const f of candidates) {
        const head: string = await $.fs.read(`${base}/${f.name}`, { offset: 0, length: 2048 }).catch(() => '')
        try {
          const meta = JSON.parse(head.split('\n')[0] ?? '')
          if (meta.type === 'forge_meta' && meta.task === run.task) {
            pick = f
            break
          }
        } catch {}
      }
      if (!pick) {
        if (run.isDone) await update($, runs, l => l.map(r => (r.id === run.id ? { ...r, log: '' } : r)))
        continue
      }
      log = `${base}/${pick.name}`
      pos = 0
    }
    if (!log) continue
    const size = (await $.fs.stat(log).catch(() => ({ size: pos }))).size
    if (size <= pos) {
      if (log !== run.log) await update($, runs, l => l.map(r => (r.id === run.id ? { ...r, log } : r)))
      continue
    }
    const chunk: string = await $.fs.read(log, { offset: pos, length: Math.min(size - pos, 4 * 1024 * 1024) })
    const cut = chunk.lastIndexOf('\n')
    if (cut < 0) continue
    const whole = chunk.slice(0, cut + 1)
    const nextPos = pos + utf8Len(whole)
    await update($, runs, l => l.map(r => (r.id === run.id ? { ...apply(r, whole), log, pos: nextPos } : r)))
  }
}

function ensureTimer($: any) {
  if (!timer) timer = $.clock.every(400, () => void poll($).catch(() => {}))
}

// Band state: expanded or not, and whether the last finished run is dismissed.
const isOpen = atom({ plugin: 'forge-live', key: 'isOpen' } as const, false)
const isDismissed = atom({ plugin: 'forge-live', key: 'isDismissed' } as const, false)

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'forge-live', description: 'Expand or collapse the forge-delegate band above the prompt' })
    await $.command.register({ name: 'forge-live-pane', description: 'Open the latest forge-delegate run in full in a side pane' })
    return next(e)
  })

  on('command.run', { command: 'forge-live' }, async $ => {
    await update($, isOpen, v => !v)
    const open = await read($, isOpen)
    await update($, isDismissed, () => false)
    return { text: `forge-delegate band ${open ? 'expanded' : 'collapsed'}.` }
  })

  on('command.run', { command: 'forge-live-pane' }, async $ => {
    await $.ui.open({ id: PANE, title: 'forge-delegate' })
    return { text: 'forge-delegate pane opened.' }
  })

  // A finished run's band line stays until the person's next prompt.
  // The mod's bookkeeping must never block a prompt or a delegation: every
  // step before and after `next` fails open.
  on('prompt.submit', async ($, e, next) => {
    try {
      const list = await read($, runs)
      if (list.length && list.every(r => r.isDone)) await update($, isDismissed, () => true)
    } catch {}
    return next(e)
  })

  on('tool.call', { tool: TOOL }, async ($, e, next) => {
    // A background job returns at once with a job id; its log is not followed here.
    if ((e as any).input?.background ?? (e as any).background) return next(e)
    const task = String((e as any).input?.task ?? (e as any).task ?? '').slice(0, 300)
    const run: Run = { id: e.tool_use_id, task, started: Date.now(), pos: 0, steps: [], thought: '', isDone: false }
    try {
      await update($, runs, l => [...l, run].slice(-20))
      await update($, isDismissed, () => false)
      ensureTimer($)
    } catch {}
    const result = await next(e)
    try {
      // One last read so the tail of the log lands.
      await poll($).catch(() => {})
      await update($, runs, l => l.map(r => (r.id === run.id ? { ...r, isDone: true, thought: '' } : r)))
      ensureTimer($)
    } catch {}
    return result
  })

  // Pinned above the prompt, one line by default; /forge-live expands it.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const list = await read($, runs)
    if (list.length === 0 || (await read($, isDismissed))) return next(e)
    const running = list.filter(r => !r.isDone)
    const run = running[running.length - 1] ?? list[list.length - 1]!
    const open = await read($, isOpen)
    const { Box, Button, Text } = $.ui.resolve(e)
    const width = Math.max(24, ((e as any).viewport?.columns ?? 90) - 52)
    const secs = Math.round((Date.now() - run.started) / 1000)
    const tools = run.steps.filter(s => s.kind === 'tool').length
    const last = run.steps[run.steps.length - 1]
    const now = !run.isDone && run.thought ? `💭 ${tail(run.thought, width)}` : last ? `${ICON[last.kind]} ${oneLine(last.text, width)}` : 'starting…'
    const status = run.isDone ? 'done' : `running ${secs}s`
    const more = running.length > 1 ? ` (+${running.length - 1} more)` : ''
    return (
      <Box flexDirection="column">
        <Box>
          <Text dimColor>
            ⚒ forge · {status}{more} · {tools} tools ·{' '}
          </Text>
          <Text dimColor={!open}>{open ? '' : now} </Text>
          <Button key="toggle" label={open ? '▾ less' : '▸ more'} onPress={() => update($, isOpen, v => !v)} />
        </Box>
        {open && (
          <Box flexDirection="column" paddingLeft={2}>
            {run.steps.slice(-8).map(s => (
              <Text dimColor={s.kind === 'think'} color={s.kind === 'error' ? 'red' : undefined}>
                {ICON[s.kind]} {oneLine(s.text, width + 16)}
              </Text>
            ))}
            {!run.isDone && run.thought && <Text dimColor italic>💭 {tail(run.thought, (width + 16) * 2)}</Text>}
          </Box>
        )}
      </Box>
    )
  })

  // Side pane (on request): the latest run in full, reasoning streaming in.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const list = await read($, runs)
    const run = list[list.length - 1]
    if (!run) return <Text dimColor>No forge-delegate runs yet in this session.</Text>
    const rows = Math.max(4, (e.viewport?.rows ?? 30) - 3)
    const blocks = run.steps.map(s => ({ kind: s.kind, text: s.text }))
    if (!run.isDone && run.thought) blocks.push({ kind: 'think', text: run.thought + ' ▍' })
    const width = Math.max(20, (e.viewport?.columns ?? 60) - 4)
    let used = 0
    let from = blocks.length
    while (from > 0) {
      const b = blocks[from - 1]!
      const cost = Math.ceil((b.text.length + 3) / width) + (b.kind === 'think' ? 1 : 0)
      if (used + cost > rows && from < blocks.length) break
      used += cost
      from--
    }
    return (
      <Box flexDirection="column">
        <Text bold>
          {run.isDone ? 'done' : 'running'} · {run.steps.filter(s => s.kind === 'tool').length} tool calls
        </Text>
        {blocks.slice(from).map(b => (
          <Box flexDirection="column" marginTop={b.kind === 'think' ? 1 : 0}>
            <Text dimColor={b.kind === 'think'} color={b.kind === 'error' ? 'red' : undefined}>
              {ICON[b.kind]} {b.text}
            </Text>
          </Box>
        ))}
      </Box>
    )
  })
}
