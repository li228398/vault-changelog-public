/**
 * 编号根判定护栏（2026-09-27 起）+ 根带「隐含前导号」的语义（2026-10-22 修正）。
 *
 * 编号根允许自身以数字开头（如「1城市规划包括其它杂谈」→ 隐含前导号 [1]），
 * 其子孙本就该是 `1.1` / `1.2` / `1.3.x` —— 段数 = 相对根段数 + 根号段数。
 * 此前引擎假设根不带号、根下第一层是单段（1/2/3），会把 `1.3` 误判为 foreign，
 * 级联补齐时把 `1.3` 错改成 `3`、子项变成 `3.1`（见 1.3→3.1 血案）。
 *
 * 这里守住：
 *  1. 目标是编号根本身 → 给明确原因，绝不误报「不在任何编号根内」。
 *  2. 在根下新建子项：继承根号前导号 → `1.1` / `1.2` / `1.3`（而非旧设计的 `1` / `2` / `3`）。
 *  3. 在 `1.3` 文件夹下新建：应为 `1.3.10`，且绝不把父文件夹 `1.3` 错改成 `3`。
 */
import { createNumberedChild, planCascadeNumbering } from "../commands/auto-organize";
import { DEFAULT_NUMBERING_CONFIG } from "../core/auto-number";
import { TFolder, TFile } from "obsidian";

const ROOT = "1城市规划包括其它杂谈";
const CFG = { ...DEFAULT_NUMBERING_CONFIG, roots: [ROOT] };

function folder(path: string, name: string, children: unknown[] = []): TFolder {
	const f = new TFolder();
	Object.assign(f, { path, name, children, parent: null });
	return f;
}

describe("编号根本身不误报「不在任何编号根内」", () => {
	it("级联目标就是编号根：提示「编号根本身」，而非「不在根内」", () => {
		// 目标是根本身时会在用 app 之前就返回，故空 app 即可
		const res = planCascadeNumbering({} as never, ROOT, CFG);
		expect(res.ok).toBe(false);
		if (res.ok) return;
		expect(res.reason).toContain("编号根本身");
		expect(res.reason).not.toContain("不在任何编号根内");
	});
});

describe("编号根第一层新建编号子项", () => {
	function fakePlugin() {
		const root = folder(ROOT, ROOT, [
			folder(`${ROOT}/1.1郑州市`, "1.1郑州市"),
			folder(`${ROOT}/1.2郑州商城`, "1.2郑州商城"),
			folder(`${ROOT}/1.3城市规划`, "1.3城市规划"),
		]);
		const created: string[] = [];
		const createdFolders: string[] = [];
		const app = {
			vault: {
				getAbstractFileByPath: (p: string) => (p === ROOT ? root : null),
				create: async (p: string) => {
					created.push(p);
					return Object.assign(new TFile(), { path: p, extension: "md" });
				},
				createFolder: async (p: string) => {
					createdFolders.push(p);
					return folder(p, p.split("/").pop() ?? p);
				},
			},
			workspace: { getLeaf: () => ({ openFile: async () => {} }) },
		};
		const plugin = {
			app,
			suppressRenameRenumber: false,
			store: { refresh: () => {} },
		};
		return { plugin, created, createdFolders };
	}

	it("在根下新建：继承根号隐含前导号 → 生成「1.4xxx」（1.1/1.2/1.3 已占）", async () => {
		const { plugin, created } = fakePlugin();
		const res = await createNumberedChild(plugin as never, ROOT, CFG, true, "新笔记");
		expect(res.ok).toBe(true);
		expect(res.path).toBe(`${ROOT}/1.4新笔记.md`);
		expect(created).toEqual([`${ROOT}/1.4新笔记.md`]);
	});

	it("在根下新建文件夹：同样继承根号前导号", async () => {
		const { plugin, created, createdFolders } = fakePlugin();
		const res = await createNumberedChild(plugin as never, ROOT, CFG, false, "新文件夹");
		expect(res.ok).toBe(true);
		expect(res.path).toBe(`${ROOT}/1.4新文件夹`);
		expect(created).toEqual([]);
		expect(createdFolders).toEqual([`${ROOT}/1.4新文件夹`]);
	});

	describe("根带隐含前导号：在 1.3 文件夹下新建（修复 1.3→3.1 血案）", () => {
		// 根下：1.1 / 1.2 / 1.3；其中 1.3 文件夹内含 1.3.9。
		function deepPlugin() {
			const root = folder(ROOT, ROOT, [
				folder(`${ROOT}/1.1郑州市`, "1.1郑州市"),
				folder(`${ROOT}/1.2郑州商城`, "1.2郑州商城"),
				folder(`${ROOT}/1.3城市规划`, "1.3城市规划", [
					(folder(`${ROOT}/1.3城市规划/1.3.9君臣关系与诸侯之臣.md`, "1.3.9君臣关系与诸侯之臣.md") as unknown) as TFolder,
				]),
			]);
			const map = new Map<string, TFolder | TFile>();
			map.set(ROOT, root);
			map.set(`${ROOT}/1.3城市规划`, root.children[2] as TFolder);
			const created: string[] = [];
			const createdFolders: string[] = [];
			const app = {
				vault: {
					getAbstractFileByPath: (p: string) => map.get(p) ?? null,
					create: async (p: string) => {
						created.push(p);
						return Object.assign(new TFile(), { path: p, extension: "md" });
					},
					createFolder: async (p: string) => {
						createdFolders.push(p);
						return folder(p, p.split("/").pop() ?? p);
					},
				},
				workspace: { getLeaf: () => ({ openFile: async () => {} }) },
			};
			const plugin = { app, suppressRenameRenumber: false, store: { refresh: () => {} } };
			return { plugin, created, createdFolders };
		}

		it("在 1.3 文件夹下新建 → 应是 1.3.10，且绝不把父文件夹 1.3 错改成 3", async () => {
			const { plugin, created, createdFolders } = deepPlugin();
			const res = await createNumberedChild(
				plugin as never,
				`${ROOT}/1.3城市规划`,
				CFG,
				true,
				"新笔记",
			);
			expect(res.ok).toBe(true);
			// 关键断言：父文件夹没被改名（无 3城市规划 这种错名），新项落在 1.3 之下且编号为 1.3.10
			expect(created).toEqual([`${ROOT}/1.3城市规划/1.3.10新笔记.md`]);
			expect(createdFolders).toEqual([]);
		});

		it("在 6.x 形态的根（如 6民本…）下，6.1 文件夹内新建应为 6.1.10", async () => {
			// 用同形态的「6 前缀」根复现用户 6.1.10 诉求，验证根前导号泛化
			const R6 = "6民本与皇权与贵族王权";
			const root = folder(R6, R6, [
				folder(`${R6}/6.1官僚制`, "6.1官僚制", [
					(folder(`${R6}/6.1官僚制/6.1.9君臣关系与诸侯之臣.md`, "6.1.9君臣关系与诸侯之臣.md") as unknown) as TFolder,
				]),
			]);
			const map = new Map<string, TFolder | TFile>();
			map.set(R6, root);
			map.set(`${R6}/6.1官僚制`, root.children[0] as TFolder);
			const created: string[] = [];
			const app = {
				vault: {
					getAbstractFileByPath: (p: string) => map.get(p) ?? null,
					create: async (p: string) => {
						created.push(p);
						return Object.assign(new TFile(), { path: p, extension: "md" });
					},
					createFolder: async () => folder("x", "x"),
				},
				workspace: { getLeaf: () => ({ openFile: async () => {} }) },
			};
			const plugin = { app, suppressRenameRenumber: false, store: { refresh: () => {} } };
			const cfg6 = { ...DEFAULT_NUMBERING_CONFIG, roots: [R6] };
			const res = await createNumberedChild(plugin as never, `${R6}/6.1官僚制`, cfg6, true, "新笔记");
			expect(res.ok).toBe(true);
			expect(created).toEqual([`${R6}/6.1官僚制/6.1.10新笔记.md`]);
		});

		it("无需配置编号根：自动发现 6民本 为根，6.1 下新建 → 6.1.10", async () => {
			const R6 = "6民本与皇权与贵族王权";
			const root = folder(R6, R6, [
				folder(`${R6}/6.1官僚制`, "6.1官僚制", [
					(folder(`${R6}/6.1官僚制/6.1.9君臣关系与诸侯之臣.md`, "6.1.9君臣关系与诸侯之臣.md") as unknown) as TFolder,
				]),
			]);
			const map = new Map<string, TFolder | TFile>();
			map.set(R6, root);
			map.set(`${R6}/6.1官僚制`, root.children[0] as TFolder);
			const created: string[] = [];
			const app = {
				vault: {
					getAbstractFileByPath: (p: string) => map.get(p) ?? null,
					create: async (p: string) => {
						created.push(p);
						return Object.assign(new TFile(), { path: p, extension: "md" });
					},
					createFolder: async () => folder("x", "x"),
				},
				workspace: { getLeaf: () => ({ openFile: async () => {} }) },
			};
			const plugin = { app, suppressRenameRenumber: false, store: { refresh: () => {} } };
			// 关键：roots 为空，完全靠自动发现
			const cfgEmpty = { ...DEFAULT_NUMBERING_CONFIG, roots: [] as string[] };
			const res = await createNumberedChild(plugin as never, `${R6}/6.1官僚制`, cfgEmpty, true, "新笔记");
			expect(res.ok).toBe(true);
			expect(created).toEqual([`${R6}/6.1官僚制/6.1.10新笔记.md`]);
		});
	});
});
