/** @jest-environment jsdom */
/**
 * 随机漫游：直接打开 + 范围 UI（已并入设置页）
 * ------------------------------------------------------------------
 * 契约：
 *   · 命令「随机漫游笔记」→ **直接随机打开一篇**（不弹窗）；范围为空则只提示不开
 *   · 命令「设置范围」→ 直达设置页「书架与阅读」分区
 *   · 范围 UI 渲染 4 组（文件夹/标签 × 指定/排除）+ 计数 + 底部按钮；chip 可移除、可清空
 */

import { polyfillDom } from "./_sim-dom";
import { renderRoamScope } from "../ui/roam-scope";
import { registerRoamCommands } from "../commands/roam";

polyfillDom();

const FILES = [
	{ path: "a/1.md", basename: "1" },
	{ path: "a/2.md", basename: "2" },
	{ path: "b/3.md", basename: "3" },
];

function mkApp(): { app: any; opened: string[] } {
	const opened: string[] = [];
	const app = {
		vault: { getMarkdownFiles: () => FILES, getAbstractFileByPath: () => null },
		metadataCache: { getFileCache: () => null },
		workspace: {
			getLeaf: () => ({
				openFile: async (f: any) => {
					opened.push(f.path);
				},
			}),
		},
	} as any;
	return { app, opened };
}

function mkPlugin(scope: any, app: any) {
	const commands: Record<string, any> = {};
	const plugin: any = {
		app,
		settings: { roam: scope },
		saveSettings: async () => {},
		addCommand: (c: any) => {
			commands[c.id] = c;
		},
		openSettingsTab: (tab?: string) => {
			plugin.__tab = tab;
		},
		__commands: commands,
		__tab: undefined as string | undefined,
	};
	return plugin;
}

const emptyScope = () => ({
	includeFolders: [] as string[],
	excludeFolders: [] as string[],
	includeTags: [] as string[],
	excludeTags: [] as string[],
});

describe("随机漫游：直接打开", () => {
	it("命令「随机漫游笔记」直接打开一篇范围内笔记", () => {
		const { app, opened } = mkApp();
		const plugin = mkPlugin(emptyScope(), app);
		registerRoamCommands(plugin);
		expect(plugin.__commands["roam-random-note"]).toBeTruthy();
		plugin.__commands["roam-random-note"].callback();
		expect(opened.length).toBe(1);
		expect(FILES.map((f) => f.path)).toContain(opened[0]);
	});

	it("范围命中 0 篇时不打开、只提示", () => {
		const { app, opened } = mkApp();
		const plugin = mkPlugin(
			{ includeFolders: ["不存在的目录"], excludeFolders: [], includeTags: [], excludeTags: [] },
			app,
		);
		registerRoamCommands(plugin);
		plugin.__commands["roam-random-note"].callback();
		expect(opened.length).toBe(0);
	});

	it("「设置范围」命令直达设置页「书架与阅读」分区", () => {
		const { app } = mkApp();
		const plugin = mkPlugin(emptyScope(), app);
		registerRoamCommands(plugin);
		plugin.__commands["roam-config"].callback();
		expect(plugin.__tab).toBe("bookshelf");
	});
});

describe("随机漫游：范围 UI（设置页）", () => {
	const mount = (scope: any) => {
		const { app } = mkApp();
		const plugin = mkPlugin(scope, app);
		const box = document.createElement("div");
		const draw = () => {
			box.empty();
			renderRoamScope(box, app, plugin, draw);
		};
		draw();
		return { box, plugin };
	};

	it("渲染 4 组范围 + 计数 + 底部按钮", () => {
		const { box } = mount(emptyScope());
		expect(box.querySelectorAll(".vc-roam-item").length).toBe(4);
		expect(box.querySelectorAll(".vc-roam-chips").length).toBe(4);
		expect(box.querySelector(".vc-roam-go")).toBeTruthy();
		expect(box.querySelector(".vc-roam-again")).toBeTruthy();
		expect(box.querySelector(".vc-roam-clear")).toBeTruthy();
		expect(box.querySelector(".vc-roam-head")?.textContent).toContain("3 篇");
	});

	it("渲染「防重复」开关 +「重新开始一轮」按钮", () => {
		const { box } = mount(emptyScope());
		expect(box.querySelector(".vc-roam-opt")).toBeTruthy();
		expect(box.querySelector(".vc-roam-check")).toBeTruthy();
		expect(box.querySelector(".vc-roam-reset")).toBeTruthy();
	});

	it("「重新开始一轮」清空本轮已抽记录", async () => {
		const { box, plugin } = mount(emptyScope());
		plugin.settings.roamRound = ["a.md", "b.md"];
		(box.querySelector(".vc-roam-reset") as HTMLElement).click();
		await new Promise((r) => setTimeout(r, 0));
		expect(plugin.settings.roamRound).toEqual([]);
	});

	it("取消勾选「防重复」→ roamSmart=false（退回纯随机）", async () => {
		const { box, plugin } = mount(emptyScope());
		const cb = box.querySelector(".vc-roam-check") as HTMLInputElement;
		expect(cb.checked).toBe(true); // 默认开
		cb.checked = false;
		cb.dispatchEvent(new Event("change"));
		await new Promise((r) => setTimeout(r, 0));
		expect(plugin.settings.roamSmart).toBe(false);
	});

	it("已选范围渲染为 chip（标签带 #）", () => {
		const { box } = mount({
			includeFolders: ["a"],
			excludeFolders: [],
			includeTags: ["明清"],
			excludeTags: [],
		});
		const chips = Array.from(box.querySelectorAll(".vc-roam-chip")).map((c) => c.textContent ?? "");
		expect(chips.some((t) => t.includes("a"))).toBe(true);
		expect(chips.some((t) => t.includes("#明清"))).toBe(true);
	});

	it("点 ✕ 移除该项并持久化", () => {
		const { box, plugin } = mount({
			includeFolders: ["a"],
			excludeFolders: [],
			includeTags: [],
			excludeTags: [],
		});
		(box.querySelector(".vc-roam-chip-x") as HTMLElement).click();
		expect(plugin.settings.roam.includeFolders).toEqual([]);
	});

	it("清空范围 → 四项都清空", () => {
		const { box, plugin } = mount({
			includeFolders: ["a"],
			excludeFolders: ["b"],
			includeTags: ["c"],
			excludeTags: ["d"],
		});
		(box.querySelector(".vc-roam-clear") as HTMLElement).click();
		expect(plugin.settings.roam).toEqual(emptyScope());
	});
});
