import { Notice } from "obsidian";

const lastByKey = new Map<string, number>();

/**
 * 限频弹 Notice：同一 key 在 ms 内只弹一次，避免高频重算（每次按键去抖 350ms）反复刷屏。
 * 用于「变更高亮因尺寸 / 规模被抑制」时给用户一句可见的解释，而不是默默不标。
 */
export function throttledNotice(
	key: string,
	msg: string,
	ms = 15000,
	timeout = 6000,
): void {
	const now = Date.now();
	const last = lastByKey.get(key) ?? 0;
	if (now - last < ms) return;
	lastByKey.set(key, now);
	new Notice(msg, timeout);
}
