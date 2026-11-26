/**
 * 入口使用频次的 schema / 裁剪 / 排行 / 命令包装护栏。
 * schema 唯一权威见总仓「三插件方案-跨插件一致性约定.md」§一：三插件字段名与语义必须一致。
 */
import {
	emptyUsageLog,
	makeKey,
	normalizeEntry,
	normalizeUsageLog,
	pruneUsageLog,
	rankUsage,
	trackCommandSpec,
	unusedEntries,
} from "../core/usage-log";

const NOW = Date.parse("2026-11-17T12:00:00+08:00");
const at = (iso: string) => iso;

describe("usage-log：跨插件统一 schema", () => {
	it("key 只允许 view: / cmd: 前缀，且必须带 id", () => {
		expect(makeKey("view", "vault-changelog-bookshelf")).toBe("view:vault-changelog-bookshelf");
		expect(makeKey("cmd", "view-usage-frequency")).toBe("cmd:view-usage-frequency");
		expect(normalizeEntry({ key: "view:x", kind: "view", at: "2026-11-17T10:00:00+08:00" })).toEqual({
			key: "view:x",
			kind: "view",
			at: "2026-11-17T10:00:00+08:00",
		});
		// 前缀与 kind 不一致、空 id、非法时间一律丢弃：宁可少算，不让脏数据污染「从没点过」判断
		expect(normalizeEntry({ key: "cmd:x", kind: "view", at: "2026-11-17T10:00:00+08:00" })).toBeNull();
		expect(normalizeEntry({ key: "view:", kind: "view", at: "2026-11-17T10:00:00+08:00" })).toBeNull();
		expect(normalizeEntry({ key: "view:x", kind: "view", at: "not-a-date" })).toBeNull();
	});

	it("旧 usage.json 的文件路径条目误喂进来也全部丢弃（两套 schema 不混用）", () => {
		const legacy = { "书架/a.md": { count: 3, lastOpen: NOW, days: { "2026-11-17": 3 } } };
		expect(normalizeUsageLog(legacy).entries).toEqual([]);
	});

	it("重复条目去重、12 周裁剪、未来时间戳丢弃", () => {
		const raw = {
			version: 1,
			entries: [
				{ key: "view:a", kind: "view", at: "2026-11-17T10:00:00+08:00" },
				{ key: "view:a", kind: "view", at: "2026-11-17T10:00:00+08:00" },
				{ key: "view:old", kind: "view", at: "2026-01-01T10:00:00+08:00" },
				{ key: "view:future", kind: "view", at: "2027-11-17T10:00:00+08:00" },
			],
		};
		const normalized = normalizeUsageLog(raw);
		expect(normalized.entries.length).toBe(3); // 去重后 3
		const pruned = pruneUsageLog(normalized, NOW);
		expect(pruned.entries.map((e) => e.key)).toEqual(["view:a"]);
		expect(pruned.version).toBe(1);
	});

	it("排行：次数降序、同次数按最近使用降序（结果稳定）", () => {
		const log = {
			version: 1,
			entries: [
				{ key: "view:a", kind: "view" as const, at: at("2026-11-10T10:00:00+08:00") },
				{ key: "view:b", kind: "view" as const, at: at("2026-11-16T10:00:00+08:00") },
				{ key: "view:b", kind: "view" as const, at: at("2026-11-16T11:00:00+08:00") },
				{ key: "cmd:c", kind: "cmd" as const, at: at("2026-11-15T10:00:00+08:00") },
			],
		};
		expect(rankUsage(log, 4, NOW).map((r) => [r.key, r.count])).toEqual([
			["view:b", 2],
			["cmd:c", 1],
			["view:a", 1],
		]);
		expect(unusedEntries(log, ["view:a", "view:z"])).toEqual(["view:z"]);
	});
});

describe("命令埋点包装：checkCallback 的探测调用不算使用", () => {
	const plugin = {} as any;

	it("callback / editorCallback 执行时记一次，参数与返回值原样透传", () => {
		const seen: string[] = [];
		const record = (p: any, kind: string, id: string) => seen.push(`${kind}:${id}`);
		const spec = trackCommandSpec(
			plugin,
			{
				id: "do-thing",
				callback: (v: number) => v * 2,
				editorCallback: (x: string) => x + "!",
			},
			record,
		);
		expect(spec.callback!(21)).toBe(42);
		expect(spec.editorCallback!("ok")).toBe("ok!");
		expect(seen).toEqual(["cmd:do-thing", "cmd:do-thing"]);
	});

	it("checkCallback(checking=true) 是命令面板渲染探测，不记；checking=false 才记", () => {
		const seen: string[] = [];
		const record = (p: any, kind: string, id: string) => seen.push(`${kind}:${id}`);
		const spec = trackCommandSpec(
			plugin,
			{
				id: "check-thing",
				checkCallback: (checking: boolean) => checking || "done",
			},
			record,
		);
		expect(spec.checkCallback!(true)).toBe(true);
		expect(seen).toEqual([]);
		expect(spec.checkCallback!(false)).toBe("done");
		expect(seen).toEqual(["cmd:check-thing"]);
	});

	it("无 id 的 spec 原样返回（不制造 cmd: 空键）", () => {
		expect(trackCommandSpec(plugin, {} as any).callback).toBeUndefined();
	});

	it("空日志形状固定（version=1 + 空 entries），可直接落盘", () => {
		expect(emptyUsageLog()).toEqual({ version: 1, entries: [] });
	});
});
