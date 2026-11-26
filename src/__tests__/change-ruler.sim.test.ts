// 模拟测试：变更总览条「打开笔记即显示 / 冻结基线 / null 不冻结」
// 用 jest.mock 把 @codemirror/view 换成桩，避免依赖浏览器 DOM。
jest.mock("@codemirror/view", () => {
	return {
		EditorView: class {
			static scrollIntoView() {
				return {};
			}
		},
		ViewPlugin: { fromClass: () => ({}) },
		PluginValue: class {},
		ViewUpdate: class {},
	};
});

import { ChangeRulerManager } from "../ui/change-ruler";
import { clearBaselines, isBaselineFrozen } from "../core/stable-baseline";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DEBOUNCE_WAIT = 420; // > DEBOUNCE_MS(350)

/** 构造一个最小可用的 fake 插件环境。 */
function makeEnv(versions: any[], refContent: Record<string, string>) {
	const fakeFile = { path: "note.md", extension: "md" } as any;
	let current = "alpha\nbeta\ngamma\ndelta"; // 当前文档（比基线多一行）
	const fakeView: any = {
		state: {
			doc: {
				toString: () => current,
				lines: current.split("\n").length,
			},
		},
	};

	const cs: any = {
		type: "snapshot",
		calls: 0,
		content: refContent,
		async getFileHistory() {
			cs.calls++;
			return { path: "note.md", currentStatus: "modified", versions };
		},
		async getFileContent(ref: string) {
			return cs.content[ref] ?? "";
		},
	};

	const plugin: any = {
		settings: {
			editorChangeRuler: true,
			changeRulerSide: "right" as const,
			trackExtensions: ["md"],
		},
		changeSource: cs,
		app: {
			workspace: {
				getLeavesOfType: () => [
					{ view: { editor: { cm: fakeView }, file: fakeFile } },
				],
				getActiveViewOfType: () => null,
			},
		},
	};

	// 记录 strip.render 的调用参数
	const renders: any[][] = [];
	const fakeStrip: any = { view: fakeView, render: (ranges: any[]) => renders.push(ranges) };

	const mgr = new ChangeRulerManager(plugin);
	mgr.register(fakeStrip);
	return { mgr, fakeView, fakeFile, fakeStrip, renders, cs };
}

function yesterdayISO() {
	return new Date(Date.now() - 86400000).toISOString();
}

describe("变更总览条 模拟测试", () => {
	// 冻结基线是**模块级共享缓存**（总览条与文档内行背景共用），必须逐个用例清空，
	// 否则上一个用例冻结的基线会命中后续用例，导致「不回查 getFileHistory」的断言假绿。
	beforeEach(() => clearBaselines());

	it("构造期 schedule 触发后，条子显示变更区间（修复前不触发=永不显示）", async () => {
		const baseline = "alpha\nbeta\ngamma";
		const env = makeEnv(
			[{ ref: "yest", timestamp: yesterdayISO(), hasContent: true }],
			{ yest: baseline },
		);

		// 刚注册、尚未触发时，不应有任何渲染
		expect(env.renders.length).toBe(0);

		// 模拟 RulerStrip 构造函数末尾新增的 this.mgr.schedule(this.view)
		env.mgr.schedule(env.fakeView);
		await sleep(DEBOUNCE_WAIT);

		expect(env.renders.length).toBeGreaterThan(0);
		const last = env.renders[env.renders.length - 1];
		expect(Array.isArray(last)).toBe(true);
		expect(last.length).toBeGreaterThan(0); // 绿段非空 → 条子可见
	});

	it("基线冻结：第二次重算不再回查 getFileHistory", async () => {
		const baseline = "alpha\nbeta\ngamma";
		const env = makeEnv(
			[{ ref: "yest", timestamp: yesterdayISO(), hasContent: true }],
			{ yest: baseline },
		);

		env.mgr.schedule(env.fakeView);
		await sleep(DEBOUNCE_WAIT);
		const callsAfterFirst = env.cs.calls;
		expect(callsAfterFirst).toBe(1);

		// 模拟快照后端 3 秒后把基线前移（换成完全不同的历史）
		env.cs.getFileHistory = async () => ({
			path: "note.md",
			currentStatus: "modified",
			versions: [{ ref: "newbase", timestamp: yesterdayISO(), hasContent: true }],
		});
		env.cs.content = { newbase: "completely\ndifferent\nbaseline\nx" };

		env.mgr.schedule(env.fakeView);
		await sleep(DEBOUNCE_WAIT);

		// 基线已冻结 → 不重复回查
		expect(env.cs.calls).toBe(callsAfterFirst);
	});

	it("getBaseline 返回 null 时不冻结，后续有历史可正常显示", async () => {
		const env = makeEnv([], {}); // 无历史 → getBaseline 返回 null

		env.mgr.schedule(env.fakeView);
		await sleep(DEBOUNCE_WAIT);

		// null 不应被冻结（旧实现会 set(path, null) 永久压制）→ 共享缓存里查不到
		expect(isBaselineFrozen("note.md")).toBe(false);
		// 此次渲染为空（无可比对基准）
		const lastEmpty = env.renders[env.renders.length - 1];
		expect(lastEmpty.length).toBe(0);

		// 后续文件有了历史
		env.cs.getFileHistory = async () => ({
			path: "note.md",
			currentStatus: "modified",
			versions: [{ ref: "yest", timestamp: yesterdayISO(), hasContent: true }],
		});
		env.cs.content = { yest: "alpha\nbeta\ngamma" };

		env.mgr.schedule(env.fakeView);
		await sleep(DEBOUNCE_WAIT);

		const last = env.renders[env.renders.length - 1];
		expect(last.length).toBeGreaterThan(0); // 出现绿段 → 正常显示
	});
});
