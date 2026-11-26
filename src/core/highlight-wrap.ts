/**
 * 「创建高亮块」的跨插件契约 —— 2026-10-16 改版：从**复刻格式**改为**委托对方命令**
 * ------------------------------------------------------------------
 * 现在的做法：本插件只负责把「当前块的文本范围」选上，然后调用**高亮块插件自己的**
 * 「创建高亮块」命令（`highlight-blocks-add`）。它会弹出自己的创建框 —— 内容、主题、
 * 主题名归一化、块 id（`hl-…` 锚点）全部由它的权威实现负责。
 *
 * **为什么改（v1 哪里不好）**：v1 是照抄对方 `blockToCallout` / `generateBlockId` /
 * `themeNameToCalloutSuffix` 自己写语法。那是**两份实现**：对方一改写盘格式，这边就会
 * 静默写坏 —— 测试里逐字钉住契约只能"早点发现"，不能"不会坏"。委托之后只有对方一份实现。
 *
 * 代价（已知且接受）：对方的命令是**弹窗式**的，点一下不会立刻落盘，要在它的创建框里
 * 确认一次。这是"只负责给文本范围"的必然形态 —— 对方没有静默写入的窄 API。
 *
 * 本文件只剩一件事：**哪些块不该交给对方**（准入判定，纯函数、可单测）。
 */
import { type BlockKind } from "./block-ops";

/**
 * 对方的「创建高亮块」命令 id。
 * Obsidian 会给插件注册的命令自动加 `<插件id>:` 前缀，故完整 id 是
 * `obsidian-highlight-blocks:highlight-blocks-add`（插件 id 见 `plugin-links.ts`）。
 * 对方的命令可在它自己设置里被隐藏 → 那时 `findCommand` 查不到，我们要能识别并说明原因。
 */
export const HIGHLIGHT_ADD_COMMAND_ID = "obsidian-highlight-blocks:highlight-blocks-add";

/** 不能转成高亮块的原因（没有则返回 null）—— 用于动作条置灰并说明（§10#3 不静默失败）。 */
export function highlightWrapBlockedReason(
	lines: string[],
	start: number,
	end: number,
	kind: BlockKind,
): string | null {
	if (!inRange(lines, start, end)) return "块范围无效";
	if (kind === "callout") {
		// 高亮块本身就是 callout，再套一层就是 callout 套 callout：对方扫描取到的是外层类型，
		// 结果会造出一个"名字对不上、菜单也删不掉"的东西。宁可拒绝。
		return "这一块已经是 Callout（高亮块也是 Callout，套进去会坏）";
	}
	if (!lines.slice(start, end + 1).some((l) => l.trim().length > 0)) return "这一块是空的";
	return null;
}

function inRange(lines: string[], start: number, end: number): boolean {
	return (
		Number.isInteger(start) &&
		Number.isInteger(end) &&
		start >= 0 &&
		end >= start &&
		end < lines.length
	);
}
