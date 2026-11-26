/**
 * 文件写锁：串行化同一文件的「读-改-写」，避免并发写互相覆盖（2026-11-16，与高亮块/大纲同款）。
 *
 * 为什么需要：`vault.process` 只保证"读与写之间不被 Obsidian 插队"，**不能**解决本插件
 * 内部两个入口同时改同一文件（如跨文档修复 + 用户保存）造成的交错覆盖。
 *
 * ⚠️ 不可重入：同一路径的锁内再取同一路径的锁会死等。加锁前确认没有嵌套。
 */
const locks = new Map<string, Promise<void>>()

export function withFileWriteLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
	const prev = locks.get(filePath) ?? Promise.resolve()
	let release!: () => void
	const gate = new Promise<void>((res) => {
		release = res
	})
	// prev.then(fn, fn)：前一个任务失败也要继续排队，不能因一次抛错卡死整条队列
	const run = prev.then(fn, fn).finally(() => release())
	locks.set(filePath, gate)
	// 队列走完就清表，避免长时间使用按路径无限累积
	void gate.then(() => {
		if (locks.get(filePath) === gate) locks.delete(filePath)
	})
	return run
}

/** 仅测试用：当前排队中的路径数 */
export function __lockQueueSize(): number {
	return locks.size
}
