/**
 * 命令目录守卫（机器审查第 1 轮新增，2026-10-24）
 * ------------------------------------------------------------
 * 目的：让「命令数量 / id 唯一性 / 回调形态」变成可回归的机器事实，而不是文档里一句「91 条」。
 *
 * 为什么需要：
 * - Obsidian 里 **重复 id 的 addCommand 会被后者静默覆盖**（前一条命令从面板消失且不报错），
 *   这类问题靠手点极难发现（你不知道少了哪条）。
 * - 清单里长期写「91 条命令」，但实际注册数会随迭代漂移；没有断言就永远对不上。
 *
 * 覆盖范围（如实现：registerCommands 一个入口 + main.ts 里的 16 条）：
 * ① 运行时：用桩 plugin 真跑一遍 registerCommands，拿到它注册的全部命令；
 * ② 静态：从 main.ts 源码里扫 `this.addCommand({ id: "..." })`，补上它那部分；
 * ③ 合并后断言：总数、id 全局唯一、每条都有可执行回调。
 */
import * as fs from "fs";
import * as path from "path";
import { registerCommands } from "../commands/register";

interface CmdLike {
	id: string;
	name: string;
	callback?: unknown;
	checkCallback?: unknown;
	editorCallback?: unknown;
	editorCheckCallback?: unknown;
}

function stubPlugin() {
	const cmds: CmdLike[] = [];
	const plugin: any = {
		app: {
			workspace: { getActiveViewOfType: () => null, getLeaf: () => ({ openFile: async () => {} }) },
			vault: { adapter: {}, getAbstractFileByPath: () => null, on: () => ({}), offref: () => {} },
			metadataCache: { getFileCache: () => null },
		},
		settings: {},
		addCommand: (c: CmdLike) => {
			cmds.push(c);
			return c;
		},
		registerEvent: () => {},
		addRibbonIcon: () => ({}),
	};
	return { plugin, cmds };
}

/** 从 main.ts 源码里抠出 `this.addCommand({ ... })` 的 id 与 name */
function mainTsCommands(): { id: string; name: string }[] {
	const src = fs.readFileSync(path.join(__dirname, "..", "main.ts"), "utf8");
	const out: { id: string; name: string }[] = [];
	// 以 addCommand( 起点切块，取块内第一个 id/name（粗糙但足够稳定：两者都紧接着写）
	const chunks = src.split("this.addCommand(").slice(1);
	for (const ch of chunks) {
		const mi = /id:\s*["']([^"']+)["']/.exec(ch);
		const mn = /name:\s*["']([^"']+)["']/.exec(ch);
		if (mi) out.push({ id: mi[1], name: mn ? mn[1] : "" });
	}
	return out;
}

/** 兼容旧调用点：只要 id 列表 */
function mainTsCommandIds(): string[] {
	return mainTsCommands().map((c) => c.id);
}

describe("命令目录：数量 / 唯一性 / 回调形态", () => {
	it("registerCommands 能完整跑完并注册 90 条（含 note-refactor 1 条 + roam 2 条 + 频道 3 条 + VC-R4 复制摘要 1 条）", () => {
		const { plugin, cmds } = stubPlugin();
		registerCommands(plugin);
		// 若实现增删命令，这条会红 —— 请同步更新数字与文档里的命令数口径
		expect(cmds.length).toBe(91); // 2026-12-05 新增 open-home
	});

	it("每条命令都有 id / name，且 id 不以空白开头", () => {
		const { plugin, cmds } = stubPlugin();
		registerCommands(plugin);
		for (const c of cmds) {
			expect(typeof c.id).toBe("string");
			expect(c.id.trim()).toBe(c.id);
			expect(c.id.length).toBeGreaterThan(0);
			expect(typeof c.name).toBe("string");
			expect(c.name.length).toBeGreaterThan(0);
		}
	});

	it("每条命令至少有一个可执行回调（callback / checkCallback / editorCallback / editorCheckCallback）", () => {
		const { plugin, cmds } = stubPlugin();
		registerCommands(plugin);
		const noImpl = cmds.filter(
			(c) => !c.callback && !c.checkCallback && !c.editorCallback && !c.editorCheckCallback,
		);
		expect(noImpl.map((c) => c.id)).toEqual([]);
	});

	it("registerCommands 内部 id 唯一（重复 id 会被 Obsidian 静默覆盖）", () => {
		const { plugin, cmds } = stubPlugin();
		registerCommands(plugin);
		const seen = new Map<string, number>();
		for (const c of cmds) seen.set(c.id, (seen.get(c.id) ?? 0) + 1);
		const dup = [...seen.entries()].filter(([, n]) => n > 1).map(([id]) => id);
		expect(dup).toEqual([]);
	});

	it("整个插件（registerCommands + main.ts）的 id 全局唯一，且总数与文档口径一致", () => {
		const { plugin, cmds } = stubPlugin();
		registerCommands(plugin);
		const ids = [...cmds.map((c) => c.id), ...mainTsCommandIds()];
		const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
		expect(dup).toEqual([]);
		// 这里锁死真实值，漂移时强制同步文档（2026-10-25 新增「块编辑 · 当前块…」→ 95；
		// 同日新增「变更导航：钉住 / 取消钉住浮条」→ 96；
		// 2026-10-29 新增「变更总览条：打开本文变更清单 / 诊断为什么没有色块」→ 98；
		// 2026-11-01 新增「校准阅读进度（按标记实际位置重算）」→ 99；同日新增「新建任务（可选到期日）」→ 100；2026-11-08 S6 新增「领域变体体检」→ 106；
		// 2026-11-17 新增「查看使用频次」→ 107（usage-log 面板，跨插件一致性约定 §一）
		// 2026-11-18 新增「今天（此刻该干什么）」→ 108（三插件意义层总入口）
		// 2026-11-19 新增「诊断视图切换入口」→ 109（排查用户侧入口是否真的注入）
		// 2026-11-22 频道视图新增「打开频道 / 下一个频道 / 上一个频道」→ 112
		// 2026-11-26 VC-R4 新增「复制仓库脉搏摘要」→ 113
		// 2026-12-07 新增「复制诊断包（报障用）」→ 115
		expect(ids.length).toBe(115); // 2026-12-05 新增 open-home
	});

	it("命令显示名不重复（面板里两条同名会让人以为点错）", () => {
		const { plugin, cmds } = stubPlugin();
		registerCommands(plugin);
		const all = [...cmds.map((c) => c.name), ...mainTsCommands().map((c) => c.name)].filter(Boolean);
		const seen = new Map<string, number>();
		for (const name of all) seen.set(name, (seen.get(name) ?? 0) + 1);
		const dup = [...seen.entries()].filter(([, n]) => n > 1).map(([name, n]) => `${name} ×${n}`);
		expect(dup).toEqual([]);
	});

	it("main.ts 里的命令也只写 id/name/回调（结构完整）", () => {
		const ids = mainTsCommandIds();
		// 2026-10-29：+2（变更清单 / 诊断）→ 20；2026-11-17：+1「查看使用频次」→ 21；2026-11-18：+1「今天」→ 22；2026-11-19：+1「诊断视图切换入口」→ 23；2026-12-07：+1「复制诊断包」→ 24
		expect(ids.length).toBe(24);
		expect(ids.every((id) => id.trim().length > 0)).toBe(true);
	});
});
