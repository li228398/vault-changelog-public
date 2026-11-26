import {
	normalizeIndex,
	emptyIndex,
	INDEX_VERSION,
	type SnapshotIndex,
} from "../backends/snapshot-index";

// 索引自愈护栏（路线图 #1）单测：无论输入多脏，normalizeIndex 都返回结构完整、不抛异常的索引。

describe("normalizeIndex 自愈护栏", () => {
	it("null / undefined / 非对象 → 返回空索引（不崩）", () => {
		expect(normalizeIndex(null).files).toEqual({});
		expect(normalizeIndex(undefined).files).toEqual({});
		expect(normalizeIndex(42).files).toEqual({});
		expect(normalizeIndex("garbage").files).toEqual({});
	});

	it("损坏的 JSON 文本（字符串）不走 parse 也能规整，且 version 默认为当前版本", () => {
		const out = normalizeIndex("{ this is : not json");
		expect(out.version).toBe(INDEX_VERSION);
		expect(out.files).toEqual({});
		expect(out.dailyStats).toEqual({});
		expect(out.monthIndex).toEqual({});
	});

	it("files.versions 缺失/非数组 → 规整为 []，不崩", () => {
		const raw = {
			version: INDEX_VERSION,
			files: {
				"a.md": { path: "a.md", currentStatus: "modified" }, // 无 versions
				"b.md": { path: "b.md", versions: "oops" }, // 错误类型
			},
		};
		const out = normalizeIndex(raw);
		expect(Array.isArray(out.files["a.md"].versions)).toBe(true);
		expect(out.files["a.md"].versions).toHaveLength(0);
		expect(out.files["b.md"].versions).toHaveLength(0);
		expect(out.files["a.md"].currentStatus).toBe("modified");
	});

	it("file 顶层缺 createdAt → 用最早版本时间兜底", () => {
		const raw = {
			files: {
				"a.md": {
					path: "a.md",
					currentStatus: "added",
					versions: [
						{ ref: "r1", timestamp: "2026-01-02T10:00:00.000Z", status: "added", words: 10 },
						{ ref: "r2", timestamp: "2026-01-01T10:00:00.000Z", status: "modified", words: 5 },
					],
				},
			},
		};
		const out = normalizeIndex(raw);
		// createdAt 兜底为最早（按数组顺序首个）版本时间
		expect(out.files["a.md"].createdAt).toBe("2026-01-02T10:00:00.000Z");
		expect(out.files["a.md"].versions).toHaveLength(2);
		// 缺字段补默认
		expect(out.files["a.md"].versions[0].addedLines).toBe(0);
		expect(out.files["a.md"].versions[0].status).toBe("added");
	});

	it("version 字段缺失 → 默认当前版本号", () => {
		const out = normalizeIndex({ files: {} });
		expect(out.version).toBe(INDEX_VERSION);
	});

	it("dailyStats / monthIndex 缺字段补默认，且不修改入参", () => {
		const raw = {
			dailyStats: { "2026-08-01": { added: 2 } }, // 缺 modified/deleted/totalChanges
			monthIndex: { "2026-08": [{ path: "a.md", ref: "r", timestamp: "2026-08-01T00:00:00.000Z", status: "added", words: 5, netWords: 5 }] },
		};
		const out = normalizeIndex(raw);
		expect(out.dailyStats["2026-08-01"]).toEqual({
			added: 2,
			modified: 0,
			deleted: 0,
			renamed: 0,
			totalChanges: 0,
		});
		expect(out.monthIndex["2026-08"][0].addedLines).toBe(0);
		expect(out.monthIndex["2026-08"][0].removedLines).toBe(0);
		// 入参未被改动
		expect((raw.dailyStats["2026-08-01"] as any).modified).toBeUndefined();
	});

	it("baselineDone 缺省 false，bool 原样保留", () => {
		expect(normalizeIndex({}).baselineDone).toBe(false);
		expect(normalizeIndex({ baselineDone: true }).baselineDone).toBe(true);
	});

	it("正常完整索引 round-trip：结构保留", () => {
		const idx: SnapshotIndex = emptyIndex();
		idx.files["a.md"] = {
			path: "a.md",
			createdAt: "2026-08-01T00:00:00.000Z",
			currentStatus: "added",
			deleted: false,
			versions: [
				{ ref: "r1", timestamp: "2026-08-01T00:00:00.000Z", addedLines: 3, removedLines: 0, words: 10, status: "added", blob: "r1.txt" },
			],
		};
		idx.dailyStats["2026-08-01"] = { added: 1, modified: 0, deleted: 0, renamed: 0, totalChanges: 1 };
		const out = normalizeIndex(idx);
		expect(out.files["a.md"].versions[0].words).toBe(10);
		expect(out.dailyStats["2026-08-01"].totalChanges).toBe(1);
	});
});
