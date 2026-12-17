/**
 * dsh-task-notify — desktop toast when a DSH turn finishes.
 *
 * Listens to the durable `turn/end` session event, derives a short summary
 * (reason, duration, session title, final answer preview) and hands it to a
 * short-lived PowerShell process that raises a Windows toast with the
 * DeepSeek Harness AppUserModelID. Keeping the toast in its own process keeps
 * the DSH host free of WinRT / threading work.
 */
import { spawn } from 'node:child_process'
import { rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'task-notify'

const TOAST_SCRIPT = fileURLToPath(new URL('./toast.ps1', import.meta.url))
const POWERSHELL = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const TOAST_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', TOAST_SCRIPT]
const NOTIFICATION_GROUP = 'dsh-task-notify'
const MAX_TITLE_LINE = 160

const REASON_LABELS = {
  completed: '任务完成',
  blocked: '任务被阻止',
  error: '任务出错结束',
  'max-tokens': '达到输出上限',
  interrupted: '任务被中断',
  forked: '会话已分叉',
  aborted: '任务已取消',
}

export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-task-notify',
    validate(value) {
      const source = value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
      const issues = []
      // Hand-edited YAML is the main way this config arrives, so coerce the obvious string
      // spellings and fail only when a value cannot be read as the expected kind at all.
      const number = (key, fallback, min, max) => {
        const candidate = source[key]
        if (candidate === undefined || candidate === null || candidate === '') return fallback
        const parsed = typeof candidate === 'number' ? candidate : Number(candidate)
        if (!Number.isFinite(parsed)) {
          issues.push({ message: 'expected a number', path: [key] })
          return fallback
        }
        return Math.min(max, Math.max(min, Math.round(parsed)))
      }
      const flag = (key, fallback) => {
        const candidate = source[key]
        if (candidate === undefined || candidate === null || candidate === '') return fallback
        if (typeof candidate === 'boolean') return candidate
        const text = String(candidate).trim().toLowerCase()
        if (text === 'true' || text === 'yes' || text === '1') return true
        if (text === 'false' || text === 'no' || text === '0') return false
        issues.push({ message: 'expected a boolean', path: [key] })
        return fallback
      }
      let appId = 'com.deepseek.dsh'
      const rawAppId = source.appId
      if (rawAppId !== undefined && rawAppId !== null) {
        if (typeof rawAppId === 'string' && rawAppId.trim() !== '') appId = rawAppId.trim()
        else issues.push({ message: 'expected a non-empty string', path: ['appId'] })
      }
      const config = {
        appId,
        minDurationSeconds: number('minDurationSeconds', 0, 0, 86_400),
        notifyOnAbort: flag('notifyOnAbort', false),
        notifyOnError: flag('notifyOnError', true),
        notifyOnMaxTokens: flag('notifyOnMaxTokens', true),
        subagents: flag('subagents', false),
        sound: flag('sound', true),
        showAnswerPreview: flag('showAnswerPreview', true),
        previewLength: number('previewLength', 120, 20, 400),
      }
      return issues.length > 0 ? { issues } : { value: config }
    },
  },
}

export function apply(ctx, config) {
  if (process.platform !== 'win32') {
    ctx.logger.info(`dsh-task-notify: desktop toasts need Windows, plugin idle on ${process.platform}`)
    return
  }

  const turns = new Map()

  ctx.on('session/event', (session, event) => {
    const id = session.id
    switch (event.type) {
      case 'turn/start': {
        turns.set(id, { startedAt: typeof event.time === 'number' ? event.time : Date.now(), text: '' })
        return
      }
      case 'assistant/message': {
        const state = turns.get(id)
        if (state === undefined) return
        const text = assistantText(event.data?.message)
        if (text !== '') state.text = text
        return
      }
      case 'turn/end': {
        const state = turns.get(id)
        turns.delete(id)
        try {
          notifyTurn(ctx, config, session, event, state)
        } catch (error) {
          ctx.logger.warn(`dsh-task-notify: could not build notification: ${errorText(error)}`)
        }
        return
      }
    }
  })

  ctx.on('session/disposed', (session) => {
    turns.delete(session.id)
  })

  ctx.effect(() => () => turns.clear(), 'dsh-task-notify: drop turn bookkeeping')
}

function notifyTurn(ctx, config, session, event, state) {
  const reason = event.data?.reason
  const kind = typeof reason?.kind === 'string' ? reason.kind : 'completed'
  if (kind === 'aborted' && !config.notifyOnAbort) return
  if (kind === 'error' && !config.notifyOnError) return
  if (kind === 'max-tokens' && !config.notifyOnMaxTokens) return
  if (session.header?.origin === 'subagent' && !config.subagents) return

  const endedAt = typeof event.time === 'number' ? event.time : Date.now()
  const startedAt = typeof state?.startedAt === 'number' ? state.startedAt : undefined
  const durationMs = startedAt === undefined ? 0 : Math.max(0, endedAt - startedAt)
  if (durationMs < config.minDurationSeconds * 1000) return

  const label = REASON_LABELS[kind] ?? '本轮已结束'
  const lines = [durationMs >= 1000 ? `${label} · ${formatDuration(durationMs)}` : label]

  const title = sessionTitle(ctx, session)
  if (title !== '') lines.push(fitText(title, MAX_TITLE_LINE))

  if (config.showAnswerPreview) {
    const preview = answerPreview(state?.text)
    if (preview !== '') lines.push(fitText(preview, config.previewLength))
  }

  showToast(ctx, {
    appId: config.appId,
    tag: notificationTag(session.id),
    group: NOTIFICATION_GROUP,
    silent: !config.sound,
    lines,
  })
}

function showToast(ctx, payload) {
  const path = join(tmpdir(), `dsh-task-notify-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.json`)
  try {
    writeFileSync(path, JSON.stringify(payload), 'utf8')
  } catch (error) {
    ctx.logger.warn(`dsh-task-notify: could not write toast payload: ${errorText(error)}`)
    return
  }
  // Not detached: a detached PowerShell child inherited by this console starts and exits
  // without running the script (observed here), while `unref()` alone already keeps the
  // child out of the event loop's lifetime.
  const child = spawn(POWERSHELL, [...TOAST_ARGS, path], { stdio: 'ignore', windowsHide: true })
  child.on('error', (error) => {
    ctx.logger.warn(`dsh-task-notify: could not start PowerShell: ${errorText(error)}`)
    try {
      rmSync(path, { force: true })
    } catch {}
  })
  child.unref()
}

function sessionTitle(ctx, session) {
  try {
    const snapshot = ctx.get?.('sessionTitle')?.get?.(session)
    const title = typeof snapshot?.title === 'string' ? snapshot.title.trim() : ''
    if (title !== '') return title
  } catch {}
  const cwd = session.header?.cwd
  return typeof cwd === 'string' && cwd.trim() !== '' ? basename(cwd.trim()) : ''
}

function assistantText(message) {
  if (message === null || typeof message !== 'object') return ''
  const content = message.content
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

function answerPreview(text) {
  if (typeof text !== 'string') return ''
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim()
    if (line === '' || line.startsWith('```')) continue
    line = line.replace(/^#{1,6}\s+/, '').replace(/^>\s?/, '').replace(/^([-*+]|\d+[.)])\s+/, '')
    line = line.replace(/\*\*/g, '').replace(/`/g, '').replace(/\[(.*?)\]\((.*?)\)/g, '$1')
    line = line.replace(/\s+/g, ' ').trim()
    if (line !== '') return line
  }
  return ''
}

function formatDuration(durationMs) {
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000))
  if (totalSeconds < 60) return `${totalSeconds} 秒`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return seconds === 0 ? `${minutes} 分` : `${minutes} 分 ${seconds} 秒`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours} 小时` : `${hours} 小时 ${rest} 分`
}

function fitText(text, limit) {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= limit) return flat
  return `${flat.slice(0, Math.max(1, limit - 1))}…`
}

function notificationTag(id) {
  const tag = String(id ?? '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 64)
  return tag === '' ? 'dsh-turn' : tag
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}
