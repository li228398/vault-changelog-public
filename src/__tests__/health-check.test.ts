// 综合健康检查：快照后端完整性 + 变更基线判定 + 真实库逐文件导出。
// 不依赖 Obsidian UI，纯 Node 跑后端纯逻辑。
// - A 快照后端完整性：用内存适配器真实跑 SnapshotStore.diagnose() / pruneOrphans / 损坏桶检测。
// - B 变更基线判定：用真实 ChangeRulerManager.getBaseline（schedule→recompute）喂边界历史，验证选出基线正确。
// - C 真实库抽样核对：fs 适配器加载真实测试库的 .repo-dashboard，只读导出逐文件「稳定基线 vs 最新版」绿段（不改写）。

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

import * as fs from "fs";
import * as path from "path";
import { SnapshotStore } from "../backends/snapshot-store";
import { emptyIndex } from "../backends/snapshot-index";
import type { SnapshotIndex, IndexFileEntry, IndexVersion } from "../backends/snapshot-index";
import { computeAddedRanges } from "../core/change-marks";
import { selectStableBaseline } from "../core/baseline-select";
import { ChangeRulerManager } from "../ui/change-ruler";
import { clearBaselines } from "../core/stable-baseline";
import { swallow } from '../core/swallow'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DEBOUNCE_WAIT = 420;

function ts(daysAgo: number): string {
	const d = new Date();
	d.setDate(d.getDate() + daysAgo);
	// 必须按【本地时区】拼日期部分：toISOString() 是 UTC，东八区 00:00–08:00 会把日期整体串到前一天，
	// 而 selectStableBaseline 用本地 todayKey 比较 → 「今天」的版本被误判成「昨天」，基线选错。
	// （时区铁律：涉及「某一天」一律本地时区，绝不用 toISOString。）
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function todayLocalKey(): string {
	const d = new Date();
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// ============ 内存 DataAdapter（供快照完整性测试） ============
class MemAdapter {
	map = new Map<string, { dir: boolean; content: string | Buffer }>();
	async exists(p: string) {
		return this.map.has(p);
	}
	async mkdir(p: string) {
		this.map.set(p, { dir: true, content: "" });
	}
	async write(p: string, d: string) {
		this.map.set(p, { dir: false, content: String(d) });
	}
	async writeBinary(p: string, ab: ArrayBuffer) {
		this.map.set(p, { dir: false, content: Buffer.from(ab) });
	}
	async read(p: string): Promise<string> {
		const e = this.map.get(p);
		if (!e || e.dir) throw new Error("ENOENT " + p);
		return e.content.toString();
	}
	async readBinary(p: string): Promise<Buffer> {
		const e = this.map.get(p);
		if (!e) throw new Error("ENOENT " + p);
		return e.content as Buffer;
	}
	async remove(p: string) {
		for (const k of [...this.map.keys()]) if (k === p || k.startsWith(p + "/")) this.map.delete(k);
	}
	async rename(o: string, n: string) {
		if (this.map.has(n)) this.remove(n);
		const e = this.map.get(o);
		if (e) {
			this.map.delete(o);
			this.map.set(n, e);
			for (const k of [...this.map.keys()])
				if (k.startsWith(o + "/")) {
					const e2 = this.map.get(k)!;
					this.map.delete(k);
					this.map.set(n + k.slice(o.length), e2);
				}
		}
	}
	async stat(p: string) {
		const e = this.map.get(p);
		if (!e) return null;
		const size = e.dir ? 0 : e.content instanceof Buffer ? e.content.length : String(e.content).length;
		return { size, mtime: 0, ctime: 0, type: e.dir ? "folder" : "file" };
	}
	async append(p: string, d: string) {
		const cur = this.map.has(p) ? await this.read(p) : "";
		await this.write(p, cur + d);
	}
	async list(p: string) {
		const files: string[] = [];
		const prefix = p + "/";
		for (const k of this.map.keys())
			if (k.startsWith(prefix)) {
				const rest = k.slice(prefix.length);
				if (!rest.includes("/")) files.push(k);
			}
		return { files, folders: [] };
	}
}

async function buildEntry(
	store: SnapshotStore,
	p: string,
	specs: { ref: string; timestamp: string; content: string; status?: string }[],
) {
	const versions: IndexVersion[] = [];
	for (const s of specs) {
		const blob = await store.writeBlob(s.ref, s.content);
		versions.push({
			ref: s.ref,
			timestamp: s.timestamp,
			addedLines: 0,
			removedLines: 0,
			words: s.content.length,
			status: (s.status ?? "modified") as IndexVersion["status"],
			blob,
			netWords: 0,
			versionNo: versions.length + 1,
		});
	}
	return {
		path: p,
		createdAt: specs[0].timestamp,
		currentStatus: (specs[specs.length - 1].status ?? "modified") as IndexFileEntry["currentStatus"],
		deleted: false,
		versions,
	} as IndexFileEntry;
}

function makeIndex(files: Record<string, IndexFileEntry>): SnapshotIndex {
	return { ...emptyIndex(), files };
}

// ============ A. 快照后端完整性 ============
describe("A 快照后端完整性（SnapshotStore.diagnose）", () => {
	it("健康索引：无损坏桶、无自愈重建项", async () => {
		const mem = new MemAdapter();
		const store = new SnapshotStore(mem as any, ".repo-dashboard", false);
		await store.ensureDirs();
		const idx = makeIndex({
			"a.md": await buildEntry(store, "a.md", [{ ref: "r1", timestamp: ts(-1), content: "hello\nworld" }]),
		});
		await store.saveIndex(idx);
		const diag = await store.diagnose();
		expect(diag.fileCount).toBe(1);
		expect(diag.corruptBuckets).toBe(0);
		expect(diag.recoveredCount).toBe(0);
		expect(diag.healthy).toBe(true);
	});

	it("损坏分片桶：diagnose 检出 corruptBuckets 且 healthy=false", async () => {
		const mem = new MemAdapter();
		const store = new SnapshotStore(mem as any, ".repo-dashboard", false);
		await store.ensureDirs();
		const idx = makeIndex({
			"a.md": await buildEntry(store, "a.md", [{ ref: "r1", timestamp: ts(-1), content: "hello" }]),
		});
		await store.saveIndex(idx);
		// 直接写入一个无法解析的桶文件（模拟磁盘损坏）
		await mem.write(".repo-dashboard/files/f123.json", "{ this is not json");
		const store2 = new SnapshotStore(mem as any, ".repo-dashboard", false);
		const diag = await store2.diagnose();
		expect(diag.corruptBuckets).toBeGreaterThanOrEqual(1);
		expect(diag.healthy).toBe(false);
	});

	it("孤儿 blob：getCacheFileList 标记未引用，pruneOrphans 可清理", async () => {
		const mem = new MemAdapter();
		const store = new SnapshotStore(mem as any, ".repo-dashboard", false);
		await store.ensureDirs();
		const entry = await buildEntry(store, "a.md", [{ ref: "real", timestamp: ts(-1), content: "hello" }]);
		await store.saveIndex(makeIndex({ "a.md": entry }));
		// 写入一个不被任何版本引用的孤儿 blob
		await mem.write(".repo-dashboard/snapshots/orphan.txt", "junk");
		const list1 = await store.getCacheFileList();
		expect(list1.find((e) => e.name === "orphan.txt")?.referenced).toBe(false);
		const removed = await store.pruneOrphans(new Set(["real.txt"]));
		expect(removed).toBe(1);
		const list2 = await store.getCacheFileList();
		expect(list2.find((e) => e.name === "orphan.txt")).toBeUndefined();
	});

	it("自愈重建项：recovered 版本被 diagnose 统计", async () => {
		const mem = new MemAdapter();
		const store = new SnapshotStore(mem as any, ".repo-dashboard", false);
		await store.ensureDirs();
		const entry = await buildEntry(store, "a.md", [{ ref: "r1", timestamp: ts(-1), content: "x" }]);
		entry.versions[0].recovered = true;
		await store.saveIndex(makeIndex({ "a.md": entry }));
		const diag = await store.diagnose();
		expect(diag.recoveredCount).toBe(1);
	});
});

// ============ B. 变更基线判定（真实 ChangeRulerManager.getBaseline） ============
function makeRuler(history: any[], contentByRef: Record<string, string>, currentText: string) {
	const fakeFile = { path: "note.md", extension: "md" } as any;
	const fakeView: any = {
		state: { doc: { toString: () => currentText, lines: currentText.split("\n").length } },
	};
	const cs: any = {
		type: "snapshot",
		_ref: null as string | null,
		async getFileHistory() {
			return { path: "note.md", currentStatus: "modified", versions: history };
		},
		async getFileContent(ref: string) {
			this._ref = ref;
			return contentByRef[ref] ?? "";
		},
	};
	const plugin: any = {
		settings: { editorChangeRuler: true, changeRulerSide: "right" as const, trackExtensions: ["md"] },
		changeSource: cs,
		app: {
			workspace: {
				getLeavesOfType: () => [{ view: { editor: { cm: fakeView }, file: fakeFile } }],
				getActiveViewOfType: () => null,
			},
		},
	};
	const mgr = new ChangeRulerManager(plugin);
	const renders: any[][] = [];
	mgr.register({ view: fakeView, render: (r: any[]) => renders.push(r) });
	return { mgr, fakeView, cs, renders };
}

function v(ref: string, day: string, hasContent = true) {
	return { ref, timestamp: day, hasContent, words: 0, versionNo: 1, addedLines: 0, removedLines: 0, message: undefined };
}

describe("B 变更基线判定（getBaseline 真实逻辑）", () => {
	// 冻结基线是**模块级共享缓存**（总览条与文档内行背景共用）：本组用例复用同一路径，
	// 不逐个清空会命中上一用例冻结的基线 → getFileHistory 根本不被调用（cs._ref 恒为 null）。
	beforeEach(() => clearBaselines());

	const Y = ts(-1);
	const T = ts(0);
	const yesterdayContent = "yesterday\nline2";
	const todayContent = "yesterday\nline2\nline3";
	const todayContent2 = "yesterday\nline2\nline3\nline4";

	it("空历史 → 基线 null，条子不显示", async () => {
		const { mgr, fakeView, cs, renders } = makeRuler([], {}, "anything");
		mgr.schedule(fakeView);
		await sleep(DEBOUNCE_WAIT);
		expect(cs._ref).toBeNull();
		expect(renders[renders.length - 1].length).toBe(0);
	});

	it("昨日+今日混合 → 选昨日为基线，绿段非空", async () => {
		const hist = [v("todayRef", T), v("yesterdayRef", Y)];
		const { mgr, fakeView, cs, renders } = makeRuler(hist, {
			yesterdayRef: yesterdayContent,
			todayRef: todayContent,
		}, todayContent);
		mgr.schedule(fakeView);
		await sleep(DEBOUNCE_WAIT);
		expect(cs._ref).toBe("yesterdayRef");
		expect(renders[renders.length - 1].length).toBeGreaterThan(0);
	});

	it("全为今日版本 → 回退到最旧可读版本（末位）为基线", async () => {
		const hist = [v("todayRef2", T), v("todayRef", T)];
		const { mgr, fakeView, cs, renders } = makeRuler(hist, {
			todayRef: todayContent,
			todayRef2: todayContent2,
		}, todayContent + "\nEXTRA");
		mgr.schedule(fakeView);
		await sleep(DEBOUNCE_WAIT);
		expect(cs._ref).toBe("todayRef"); // 回退取最旧可读（末位），而非最新
		expect(renders[renders.length - 1].length).toBeGreaterThan(0);
	});

	it("全为今日且最旧内容被回收 → 仍取最新可读版本为基线", async () => {
		const hist = [v("todayRef2", T, true), v("todayOldRef", T, false)];
		const { mgr, fakeView, cs, renders } = makeRuler(hist, {
			todayRef2: todayContent2,
			todayOldRef: "old",
		}, todayContent2 + "\nEXTRA");
		mgr.schedule(fakeView);
		await sleep(DEBOUNCE_WAIT);
		expect(cs._ref).toBe("todayRef2");
		expect(renders[renders.length - 1].length).toBeGreaterThan(0);
	});

	it("全部内容被回收 → 基线 null（避免空基线误判）", async () => {
		const hist = [v("a", T, false), v("b", T, false)];
		const { mgr, fakeView, cs, renders } = makeRuler(hist, {}, "anything");
		mgr.schedule(fakeView);
		await sleep(DEBOUNCE_WAIT);
		expect(cs._ref).toBeNull();
		expect(renders[renders.length - 1].length).toBe(0);
	});

	it("昨日版本内容被回收、今日可读 → 取今日为基线", async () => {
		const hist = [v("todayRef", T, true), v("yesterdayRef", Y, false)];
		const { mgr, fakeView, cs, renders } = makeRuler(hist, {
			todayRef: todayContent,
			yesterdayRef: "old",
		}, todayContent + "\nEXTRA");
		mgr.schedule(fakeView);
		await sleep(DEBOUNCE_WAIT);
		expect(cs._ref).toBe("todayRef");
		expect(renders[renders.length - 1].length).toBeGreaterThan(0);
	});
});

// ============ C. 真实库抽样核对（只读） ============
function detectVaultRoots(): string[] {
	try {
		const raw = fs.readFileSync(path.join(process.cwd(), "deploy-targets.json"), "utf8");
		const targets: string[] = JSON.parse(raw).targets ?? [];
		const roots = new Set<string>();
		for (const t of targets) {
			const m = t.replace(/[\\/]\.obsidian[\\/]plugins[\\/][^\\/]+$/, "");
			roots.add(m);
		}
		return [...roots];
	} catch {
		return [];
	}
}

function makeFsAdapter(root: string) {
	const j = (p: string) => path.join(root, p);
	return {
		async exists(p: string) {
			try {
				fs.statSync(j(p));
				return true;
			} catch {
				return false;
			}
		},
		async mkdir(p: string) {
			fs.mkdirSync(j(p), { recursive: true });
		},
		async write(p: string, d: string) {
			fs.writeFileSync(j(p), d, "utf8");
		},
		async writeBinary(p: string, ab: ArrayBuffer) {
			fs.writeFileSync(j(p), Buffer.from(ab));
		},
		async read(p: string) {
			return fs.readFileSync(j(p), "utf8");
		},
		async readBinary(p: string) {
			return fs.readFileSync(j(p));
		},
		async remove(p: string) {
			fs.rmSync(j(p), { recursive: true, force: true });
		},
		async rename(o: string, n: string) {
			if (fs.existsSync(j(n))) fs.rmSync(j(n), { recursive: true, force: true });
			fs.renameSync(j(o), j(n));
		},
		async stat(p: string) {
			try {
				const s = fs.statSync(j(p));
				return { size: s.size, mtime: s.mtimeMs, ctime: s.ctimeMs, type: s.isDirectory() ? "folder" : "file" };
			} catch {
				return null;
			}
		},
		async append(p: string, d: string) {
			const cur = fs.existsSync(j(p)) ? fs.readFileSync(j(p), "utf8") : "";
			fs.writeFileSync(j(p), cur + d, "utf8");
		},
		async list(p: string) {
			const dir = j(p);
			const files: string[] = [];
			if (!fs.existsSync(dir)) return { files, folders: [] };
			for (const ent of fs.readdirSync(dir, { withFileTypes: true }))
				if (ent.isFile()) files.push(p.replace(/\\/g, "/") + "/" + ent.name);
			return { files, folders: [] };
		},
	};
}

describe("C 真实库抽样核对（只读，不改写）", () => {
	it("扫描真实测试库 .repo-dashboard 并导出基线/绿段报告", async () => {
		const override = process.env.HEALTH_VAULT;
		const vaults = override ? [override] : detectVaultRoots();
		const found = vaults.find((v) => fs.existsSync(path.join(v, ".repo-dashboard")));
		if (!found) {
			console.log("[health] 未检测到真实库 .repo-dashboard，跳过真实库核对");
			return;
		}
		const adapter = makeFsAdapter(found);
		const store = new SnapshotStore(adapter as any, ".repo-dashboard", true);
		const diag = await store.diagnose();
		console.log("[health] 真实库:", found);
		console.log("[health] diagnose:", JSON.stringify(diag));
		const idx = await store.loadIndex();
		const todayKey = todayLocalKey();
		let noBaseline = 0;
		let baselineIsLatest = 0;
		const huge: { p: string; segs: number }[] = [];
		const files = Object.entries(idx.files).filter(([, e]) => !e.renamedTo && !e.deleted);
		const sampled = files.slice(0, 200);
		for (const [p, e] of sampled) {
			const versions = e.versions
				.map((vv) => ({ ref: vv.ref, timestamp: vv.timestamp, hasContent: !!vv.blob }))
				.reverse();
			const sel = selectStableBaseline(versions, todayKey);
			if (!sel) {
				noBaseline++;
				continue;
			}
			const latest = e.versions[e.versions.length - 1];
			if (sel.ref === latest.ref) {
				baselineIsLatest++;
				continue;
			}
			let baselineContent = "";
			let latestContent = "";
			try {
				baselineContent = await store.readBlob(e.versions.find((vv) => vv.ref === sel.ref)!.blob);
			} catch (e) {
			  /* ignore */
			  swallow('__tests__/health-check.test:silent', e)
			}
			try {
				latestContent = await store.readBlob(latest.blob);
			} catch (e) {
			  /* ignore */
			  swallow('__tests__/health-check.test:silent', e)
			}
			const lines = latestContent ? latestContent.split("\n").length : 0;
			const ranges = computeAddedRanges(baselineContent, latestContent, lines);
			const total = ranges.reduce((a, r) => a + (r.end - r.start + 1), 0);
			if (total > 5000) huge.push({ p, segs: ranges.length });
		}
		console.log(
			`[health] 文件总数(未删除): ${files.length}; 本次抽样处理: ${sampled.length}; 无稳定基线: ${noBaseline}; 基线即最新: ${baselineIsLatest}; 超大绿段(>5000行): ${huge.length}`,
		);
		if (huge.length) console.log("[health] 超大绿段示例:", JSON.stringify(huge.slice(0, 10)));

		// ---- 覆盖率与孤儿检测：缓存索引 vs 实际仓库文件 ----
		const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/$/, "");
		const pluginDir = path.join(found, ".obsidian", "plugins");
		let settings: any = {
			storageDir: ".repo-dashboard",
			trackExtensions: ["md"],
			ignoreFolders: [".obsidian", ".trash", ".repo-dashboard", "仓库变动导出"],
			excludedTags: [],
		};
		try {
			if (fs.existsSync(pluginDir)) {
				for (const d of fs.readdirSync(pluginDir, { withFileTypes: true })) {
					const dp = path.join(pluginDir, d.name, "data.json");
					if (d.isDirectory() && fs.existsSync(dp)) {
						const raw = JSON.parse(fs.readFileSync(dp, "utf8"));
						if (raw && typeof raw === "object") settings = { ...settings, ...raw };
						break;
					}
				}
			}
		} catch (e) {
		  /* ignore */
		  swallow('__tests__/health-check.test:silent', e)
		}
		const sd = norm(settings.storageDir || ".repo-dashboard");
		const ignores = (settings.ignoreFolders || []).map(norm);
		const exts = (settings.trackExtensions || ["md"]).map((e: string) => e.toLowerCase());
		const dirExcluded = (rel: string) => {
			const np = norm(rel);
			if (np === sd || np.startsWith(sd + "/")) return true;
			for (const f of ignores) if (np === f || np.startsWith(f + "/")) return true;
			return false;
		};
		const fileTracked = (rel: string) => {
			const np = norm(rel);
			if (np === sd || np.startsWith(sd + "/")) return false;
			for (const f of ignores) if (np === f || np.startsWith(f + "/")) return false;
			const ext = np.includes(".") ? np.split(".").pop()!.toLowerCase() : "";
			return exts.includes(ext);
		};
		const expected = new Set<string>();
		const walk = (dir: string) => {
			let ents: fs.Dirent[];
			try {
				ents = fs.readdirSync(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const ent of ents) {
				const full = path.join(dir, ent.name);
				const rel = norm(path.relative(found, full));
				if (ent.isDirectory()) {
					if (!dirExcluded(rel)) walk(full);
				} else if (ent.isFile() && fileTracked(rel)) {
					expected.add(rel);
				}
			}
		};
		walk(found);
		const tracked = new Set(
			Object.entries(idx.files)
				.filter(([, e]) => !(e as any).renamedTo && !(e as any).deleted)
				.map(([p]) => norm(p)),
		);
		let untracked = 0;
		let orphan = 0;
		for (const p of expected) if (!tracked.has(p)) untracked++;
		for (const p of tracked) if (!expected.has(p)) orphan++;
		console.log(
			`[health] 覆盖率: 实际应追踪=${expected.size}; 索引已追踪=${tracked.size}; 未追踪=${untracked}; 孤儿=${orphan}`,
		);
		if (untracked > 0)
			console.log(
				"[health] 未追踪样例:",
				JSON.stringify([...expected].filter((p) => !tracked.has(p)).slice(0, 10)),
			);
		if (orphan > 0)
			console.log(
				"[health] 孤儿样例:",
				JSON.stringify([...tracked].filter((p) => !expected.has(p)).slice(0, 10)),
			);

		expect(diag).toBeDefined();
	});
});
