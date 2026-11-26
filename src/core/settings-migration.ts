// 纯迁移逻辑，单独成模块，避免引入 settings.ts 的重型视图依赖链（测试里直接 import settings
// 会因 incomplete-notes-view → obsidian 桩的循环依赖，在 jest 下报 "Class extends value undefined"）。
// 这里只用 `import type`，运行期零依赖。
import type { VaultChangelogSettings } from "../settings";

/** editorTimeTravelEmbed 拆分后的一次性迁移决策（纯函数，便于单测）。
 *  旧逻辑里该开关同时管两件事：「隐形时间戳注释」与「新建文件可见标记」。拆分后，
 *  已开启过、且从未显式设置过新开关的老用户，应保持可见标记仍然开启（行为不变），
 *  之后两个开关可各自独立调节。其余情况一律不继承。 */
export function shouldInheritStampMarker(
	saved: Partial<VaultChangelogSettings> | null | undefined,
): boolean {
	return !!saved && saved.stampNewFileMarker === undefined && saved.editorTimeTravelEmbed === true;
}

/** 变更总览条侧别的一次性迁移决策（纯函数，便于单测）。
 *
 *  2026-10-04 起默认侧别由「靠右」改为「靠左」——右侧边缘常被悬浮大纲 / minimap 这类
 *  悬浮层占用，总览条贴右会和它们叠在一起；贴左则天然错开。
 *
 *  为什么不能只改 DEFAULT_SETTINGS：`loadSettings()` 走 `Object.assign({}, DEFAULT_SETTINGS, saved)`，
 *  **data.json 里已存在的值优先级更高**。老库只要保存过任意一次设置，data.json 里就已固化了
 *  `changeRulerSide: "right"`，改默认值对它完全无效。
 *
 *  迁移规则：只迁一次（靠 `changeRulerSideMigrated` 标记）。
 *  - 全新库（saved 为 null）：无需迁移，默认值本身就是 left。
 *  - 已迁过：返回 false，永久尊重用户当前的手动选择。
 *  - 未迁过：一律迁到 left（含显式选过 right 的老库——用户可随时在设置里切回，切换会置位标记）。 */
export function shouldMigrateChangeRulerSideToLeft(
	saved: Partial<VaultChangelogSettings> | null | undefined,
): boolean {
	if (!saved) return false;
	return saved.changeRulerSideMigrated !== true;
}

/** 「本文重复」编辑器内高亮默认值由「关」改「开」的一次性迁移决策（纯函数，便于单测）。
 *
 *  2026-10-04：用户实测「复制一段内容测试没有任何变化」——根因正是这个开关默认关，
 *  且开关藏在设置页第三层。改为默认开启（触发条件本就苛刻，不会满屏铺底色）。
 *
 *  为什么不能只改 DEFAULT_SETTINGS：同 changeRulerSide —— `loadSettings()` 走
 *  `Object.assign({}, DEFAULT_SETTINGS, saved)`，**data.json 里已存在的值优先级更高**，
 *  老库只要保存过任意一次设置，就已把 `false` 固化下来了，改默认值对它完全无效。
 *
 *  迁移规则：只迁一次（靠 `docDupHighlightMigrated` 标记）。
 *  - 全新库（saved 为 null）：无需迁移，默认值本身就是 true。
 *  - 存档里压根没有该字段（undefined）：默认值生效即可，不必多写一次盘。
 *  - 存档里明确写着 false：可能只是"当时默认值被顺带写入"，无从区分 → 一律迁到 true
 *    （与 changeRulerSide 同一取舍：用户随时可在视图右上或设置里关掉，关掉即置位标记）。 */
export function shouldMigrateDocDupHighlightToOn(
	saved: Partial<VaultChangelogSettings> | null | undefined,
): boolean {
	if (!saved) return false;
	if (saved.docDupHighlightMigrated === true) return false;
	return saved.docDupHighlight === false;
}

/**
 * 块操作「当前块指示器」由**互斥三档**改成**两个可叠加开关**的一次性迁移（就地改，纯函数便于单测）。
 *
 * 2026-10-16：旧的 `blockOpsFocusStyle: "both" | "bar" | "off"` 换成
 * `blockOpsFocusTint`（微高亮底色，默认开）+ `blockOpsFocusBar`（左侧竖条，默认关）。
 *
 * 映射（并说明为什么这么映射）：
 *  - `bar` → 底色关、竖条开：老用户显式选过"不占背景"，这份意图要保留；
 *  - `off` → 都关：显式选过"不显示"，保留；
 *  - `both` → 底色开、竖条**关**（= 新默认）：`both` 是这轮之前**写进 data.json 的默认值**
 *    （老库只要保存过一次设置就固化了它），无从区分"用户显式选过"与"默认带出来的"；
 *    而"再叠一根竖条"是本轮新增的能力，老档案里不可能有这份真实意图。所以按新默认处理，
 *    用户想要竖条随时可在设置里打开（同 changeRulerSide 的取舍）。
 *
 * 迁完**把旧字段删掉**：留着的话每次加载都会再迁一遍，会把用户后来改的新设置冲回去。
 * 返回是否真的发生了迁移（调用方据此决定要不要写一次盘）。
 */
export function migrateBlockOpsFocusStyle(
	saved: Partial<VaultChangelogSettings> | null | undefined,
): boolean {
	if (!saved) return false;
	const old = saved.blockOpsFocusStyle;
	if (old === undefined) return false;
	// 用户已经在新开关上做过显式选择（例如迁移过一次又回滚了旧字段）→ 以新值为准，只清旧字段
	if (saved.blockOpsFocusTint === undefined && saved.blockOpsFocusBar === undefined) {
		saved.blockOpsFocusTint = old === "both";
		saved.blockOpsFocusBar = old === "bar";
	}
	delete saved.blockOpsFocusStyle;
	return true;
}

/**
 * 移动端手柄由**开/关触摸带**改成**三档显示**的一次性迁移（就地改，纯函数便于单测）。
 *
 * 2026-10-20：移动端不再在左侧单独占一列（触屏 34px，等于永久吃掉约 9% 正文宽度），
 * 手柄改画在**段落行首**——有首行缩进时借缩进最后一格站，正文零位移。
 * 旧开关 `blockOpsMobileBand: boolean` 于是失去意义，换成：
 *   `blockOpsMobileHandles: "all"（始终可见，默认）/ "current"（仅当前块）/ "off"（关）`。
 *
 * 映射：
 *  - 旧值 `false`（用户显式关掉过触摸带）→ `"off"`：这份"手机上不要手柄"的意图要保留；
 *  - 旧值 `true` / 缺省 → `"all"`（新默认）：`true` 本来就等于"开"。
 *
 * 迁完**把旧字段删掉**，否则每次加载都会再迁一遍（同 migrateBlockOpsFocusStyle 的理由）。
 */
export function migrateBlockOpsMobileHandles(
	saved: Partial<VaultChangelogSettings> | null | undefined,
): boolean {
	if (!saved) return false;
	const old = saved.blockOpsMobileBand;
	if (old === undefined) return false;
	if (saved.blockOpsMobileHandles === undefined) {
		saved.blockOpsMobileHandles = old ? "all" : "off";
	}
	delete saved.blockOpsMobileBand;
	return true;
}
