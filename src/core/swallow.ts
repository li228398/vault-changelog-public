/**
 * 静默失败也要留痕（2026-11-16，与高亮块 / 大纲同款机制）。
 *
 * 为什么需要：本插件原本有 **216 处** `catch {}` / `catch (e) {}` 空吞异常（三者中最多的）。
 * git 调用、快照写入、索引重建这类地方失败时静默降级是合理的，但**日志面板里一个字都没有**，
 * 用户只能报"某个视图是空的"，我们只能从头猜。这里把它统一成一句话：吞可以，但要留痕。
 *
 * 三条约束：
 * 1. **限流**：同一站点 60 秒内只上报一次（滚动/渲染类代码每帧都可能失败，
 *    全量上报会把日志面板刷满，把真正的首错挤掉）。
 * 2. **不动控制流**：调用方 catch 后返回什么、继续做什么，一律不变。
 * 3. **不递归**：`core/log.ts` 自己内部的失败不回到这里（否则日志服务吞自己）。
 */
import { logWarn } from './log'

const lastReportedAt = new Map<string, number>()
/** 同一站点两次上报的最小间隔（毫秒） */
const THROTTLE_MS = 60_000

function brief(e: unknown): string {
  if (e instanceof Error) return e.message || e.name
  if (typeof e === 'string') return e
  try {
    return JSON.stringify(e)
  } catch {
    return String(e)
  }
}

/**
 * 吞掉一个异常，但留下痕迹。
 *
 * @param tag 站点标识，建议 `模块名:动作`，**不要用行号**（行号会漂，日志里对不上代码）
 * @param e   捕获到的异常
 */
export function swallow(tag: string, e: unknown): void {
  const text = brief(e)
  console.debug(`[Vault] 忽略异常 ${tag}: ${text}`)

  const now = Date.now()
  const last = lastReportedAt.get(tag) ?? 0
  if (now - last < THROTTLE_MS) return
  lastReportedAt.set(tag, now)
  logWarn(`已忽略异常 · ${tag}：${text}`)
}

/** 仅测试用：重置限流窗口 */
export function __resetSwallowThrottle(): void {
  lastReportedAt.clear()
}
