// 纯函数独立成模块（core/settings-migration），运行期零依赖，
// 无需加载 settings.ts 的重型视图链，规避 jest 下的循环依赖问题。
import {
	migrateBlockOpsFocusStyle,
	migrateBlockOpsMobileHandles,
	shouldInheritStampMarker,
	shouldMigrateChangeRulerSideToLeft,
	shouldMigrateDocDupHighlightToOn,
} from "../core/settings-migration";

// 块操作移动端手柄：旧「开/关触摸带」→ 新三档（始终可见 / 仅当前块 / 关）。
// 2026-10-20 起移动端不再单占左侧一列（改画在段落行首）。
describe("移动端手柄三档迁移：migrateBlockOpsMobileHandles", () => {
	test("旧值 false（显式关过）→ off：那份意图要保留", () => {
		const saved: any = { blockOpsMobileBand: false };
		expect(migrateBlockOpsMobileHandles(saved)).toBe(true);
		expect(saved.blockOpsMobileHandles).toBe("off");
		expect(saved.blockOpsMobileBand).toBeUndefined();
	});

	test("旧值 true → all（新默认）", () => {
		const saved: any = { blockOpsMobileBand: true };
		expect(migrateBlockOpsMobileHandles(saved)).toBe(true);
		expect(saved.blockOpsMobileHandles).toBe("all");
	});

	test("没有旧字段 → 不迁、不写盘", () => {
		const saved: any = {};
		expect(migrateBlockOpsMobileHandles(saved)).toBe(false);
		expect(saved.blockOpsMobileHandles).toBeUndefined();
	});

	test("已有新值 → 以新值为准，只清旧字段", () => {
		const saved: any = { blockOpsMobileBand: false, blockOpsMobileHandles: "current" };
		expect(migrateBlockOpsMobileHandles(saved)).toBe(true);
		expect(saved.blockOpsMobileHandles).toBe("current");
		expect(saved.blockOpsMobileBand).toBeUndefined();
	});
});

// editorTimeTravelEmbed 曾一个开关管两件事：隐形时间戳注释 + 新建文件可见标记。
// 拆分新增 stampNewFileMarker 后，老用户的行为不能被静默改变。
describe("开关拆分迁移：shouldInheritStampMarker", () => {
	test("旧开关开过 + 从未设过新开关 → 继承为开（老用户行为不变）", () => {
		expect(shouldInheritStampMarker({ editorTimeTravelEmbed: true })).toBe(true);
	});

	test("旧开关关着 → 不继承", () => {
		expect(shouldInheritStampMarker({ editorTimeTravelEmbed: false })).toBe(false);
	});

	test("新开关已显式设过 → 一律不继承（尊重用户显式选择，无论真假）", () => {
		expect(
			shouldInheritStampMarker({ editorTimeTravelEmbed: true, stampNewFileMarker: false }),
		).toBe(false);
		expect(
			shouldInheritStampMarker({ editorTimeTravelEmbed: true, stampNewFileMarker: true }),
		).toBe(false);
	});

	test("无存档（首次安装）→ 不继承", () => {
		expect(shouldInheritStampMarker(null)).toBe(false);
		expect(shouldInheritStampMarker(undefined)).toBe(false);
		expect(shouldInheritStampMarker({})).toBe(false);
	});

	test("新开关缺省（undefined）与旧开关联动时才继承，否则不继承", () => {
		// stampNewFileMarker 为 undefined 是「老用户从未设过」的标志；其余一律不继承
		expect(shouldInheritStampMarker({ editorTimeTravelEmbed: true })).toBe(true);
		expect(shouldInheritStampMarker({ editorTimeTravelEmbed: true, stampNewFileMarker: undefined })).toBe(true);
		expect(shouldInheritStampMarker({ stampNewFileMarker: undefined })).toBe(false);
	});
});

// 变更总览条默认侧别：靠右 → 靠左（2026-10-04）。右侧边缘常被悬浮大纲 / minimap 占用。
// 为什么必须迁移而不能只改 DEFAULT_SETTINGS：loadSettings() 走
// `Object.assign({}, DEFAULT_SETTINGS, saved)`，data.json 里已存在的旧值优先级更高，
// 老库只要保存过任意一次设置就已固化 "right"，改默认值对它完全无效。
describe("变更总览条侧别迁移：shouldMigrateChangeRulerSideToLeft", () => {
	test("老库（无迁移标记）→ 一律迁到靠左", () => {
		expect(shouldMigrateChangeRulerSideToLeft({ changeRulerSide: "right" })).toBe(true);
		expect(shouldMigrateChangeRulerSideToLeft({ changeRulerSide: "left" })).toBe(true);
	});

	test("已迁过 → 不再动，永久尊重用户在设置里的手动选择", () => {
		expect(
			shouldMigrateChangeRulerSideToLeft({
				changeRulerSide: "right",
				changeRulerSideMigrated: true,
			}),
		).toBe(false);
		expect(
			shouldMigrateChangeRulerSideToLeft({
				changeRulerSide: "left",
				changeRulerSideMigrated: true,
			}),
		).toBe(false);
	});

	test("首次安装（无存档）→ 不迁移：默认值本身已是 left，无需多写一次盘", () => {
		expect(shouldMigrateChangeRulerSideToLeft(null)).toBe(false);
		expect(shouldMigrateChangeRulerSideToLeft(undefined)).toBe(false);
	});
});

// 「本文重复」编辑器内高亮：默认值由「关」改「开」（2026-10-04）。
// 用户实测「复制一段内容测试没有任何变化」，根因正是默认关 + 开关藏在设置页第三层。
// 同一个坑：只改 DEFAULT_SETTINGS 对老库无效（data.json 里已固化的 false 优先级更高）。
describe("「本文重复」高亮默认值迁移：shouldMigrateDocDupHighlightToOn", () => {
	test("老库存档里明确写着 false → 迁到开", () => {
		expect(shouldMigrateDocDupHighlightToOn({ docDupHighlight: false })).toBe(true);
	});

	test("存档里压根没有该字段 → 不迁（默认值本身已是开，不必多写一次盘）", () => {
		expect(shouldMigrateDocDupHighlightToOn({})).toBe(false);
		expect(shouldMigrateDocDupHighlightToOn({ docDupHighlight: undefined })).toBe(false);
	});

	test("已迁过 → 不再动，永久尊重用户的手动关闭", () => {
		expect(
			shouldMigrateDocDupHighlightToOn({
				docDupHighlight: false,
				docDupHighlightMigrated: true,
			}),
		).toBe(false);
	});

	test("首次安装（无存档）→ 不迁移", () => {
		expect(shouldMigrateDocDupHighlightToOn(null)).toBe(false);
		expect(shouldMigrateDocDupHighlightToOn(undefined)).toBe(false);
	});
});

// 2026-10-16：块操作「当前块指示器」由互斥三档（both / bar / off）改成
// 两个可叠加的独立开关（底色默认开 + 竖条默认关）。
describe("当前块指示器迁移：migrateBlockOpsFocusStyle", () => {
	test("both（= 旧默认值）→ 底色开、竖条关（按新默认走）", () => {
		const s: any = { blockOpsFocusStyle: "both" };
		expect(migrateBlockOpsFocusStyle(s)).toBe(true);
		expect(s.blockOpsFocusTint).toBe(true);
		expect(s.blockOpsFocusBar).toBe(false);
	});

	test("bar（显式选过「不占背景」）→ 底色关、竖条开（保留原意图）", () => {
		const s: any = { blockOpsFocusStyle: "bar" };
		migrateBlockOpsFocusStyle(s);
		expect(s.blockOpsFocusTint).toBe(false);
		expect(s.blockOpsFocusBar).toBe(true);
	});

	test("off（显式选过「不显示」）→ 两个都关", () => {
		const s: any = { blockOpsFocusStyle: "off" };
		migrateBlockOpsFocusStyle(s);
		expect(s.blockOpsFocusTint).toBe(false);
		expect(s.blockOpsFocusBar).toBe(false);
	});

	test("迁完删掉旧字段：留着会每次加载再迁一遍，把用户后来改的设置冲回去", () => {
		const s: any = { blockOpsFocusStyle: "bar" };
		migrateBlockOpsFocusStyle(s);
		expect("blockOpsFocusStyle" in s).toBe(false);
	});

	test("用户已在新开关上显式选过 → 只清旧字段，不动新值", () => {
		const s: any = { blockOpsFocusStyle: "bar", blockOpsFocusTint: true, blockOpsFocusBar: true };
		migrateBlockOpsFocusStyle(s);
		expect(s.blockOpsFocusTint).toBe(true);
		expect(s.blockOpsFocusBar).toBe(true);
		expect("blockOpsFocusStyle" in s).toBe(false);
	});

	test("没有旧字段 / 无存档 → 不迁移（不白写一次盘）", () => {
		expect(migrateBlockOpsFocusStyle({} as any)).toBe(false);
		expect(migrateBlockOpsFocusStyle(null)).toBe(false);
		expect(migrateBlockOpsFocusStyle(undefined)).toBe(false);
	});
});
