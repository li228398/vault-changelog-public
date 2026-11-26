import { swallow } from '../core/swallow'

// 头部卡收起状态的统一读写（2026-11-02）
//
// 背景：头部统一走 `ui/header-card.ts` 之后，**每个视图都要一个落盘位**。
// 如果每个视图各加一个专属设置字段（`xxxHeaderCollapsed`），十个视图就是十处字段、
// 十处默认值、十处迁移 —— 而它们其实是同一件事。
//
// 所以：新迁移的视图一律写 `settings.headCollapsed["<视图短名>"]` 这一张表；
// 老视图已有的专属字段（`incompleteNotes.headerCollapsed` / `readingCalendar.headerCollapsed` /
// `staging.summaryCollapsed`）**保持原样读取、不搬** —— 用户已经落盘的值不该因为重构而丢。
//
// 读写全部走结构化类型，不 import settings.ts（避免 dashboard→settings 的重型循环依赖，
// 同 reading-calendar-view 的处理方式），储值不可用时静默降级为「不记忆」。

/** 能提供设置与保存能力的宿（VaultChangelog 的最小面）。 */
export interface HeadCollapseHost {
	settings?: { headCollapsed?: Record<string, boolean> };
	saveSettings?: () => Promise<void> | void;
}

/** 视图短名 → 是否收起。没存过 = false（默认展开，与组件默认一致）。 */
export function isHeadCollapsed(host: HeadCollapseHost, key: string): boolean {
	try {
		return host?.settings?.headCollapsed?.[key] === true;
	} catch {
		return false;
	}
}

/** 写回收起状态并保存。异常静默：储值失败不该把一次点击变成一次报错。 */
export function setHeadCollapsed(host: HeadCollapseHost, key: string, collapsed: boolean): void {
	try {
		if (!host?.settings) return;
		host.settings.headCollapsed = { ...(host.settings.headCollapsed ?? {}), [key]: collapsed };
		void host.saveSettings?.();
	} catch (e) {
	  /* 储值不可用不影响交互 */
	  swallow('ui/head-collapse:silent', e)
	}
}
