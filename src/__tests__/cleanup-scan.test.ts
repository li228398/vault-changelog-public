import {
	isCleanupExcluded,
	toCleanupCandidate,
	filterDupClusters,
	type CleanupExcludeCfg,
} from "../core/cleanup-scan";

const cfg: CleanupExcludeCfg = {
	excludeFolders: ["素材", "附件"],
	excludeTags: ["日记", "daily"],
	ignoredPaths: ["笔记/不想管的一篇.md"],
};

describe("待清理：排除规则优先于一切", () => {
	it("手动忽略的路径一律不入选（哪怕空文件）", () => {
		const c = toCleanupCandidate(
			{ path: "笔记/不想管的一篇.md", size: 0, words: 0, frontmatter: null, tags: [] },
			cfg,
		);
		expect(c).toBeNull();
	});

	it("排除文件夹：自身与子路径都算，前缀必须整段匹配", () => {
		expect(isCleanupExcluded("素材", [], cfg)).toBe(true);
		expect(isCleanupExcluded("素材/图片/甲.md", [], cfg)).toBe(true);
		expect(isCleanupExcluded("素材库/甲.md", [], cfg)).toBe(false);
	});

	it("排除标签：精确匹配（与未完成笔记视图同口径）", () => {
		expect(isCleanupExcluded("甲.md", ["日记"], cfg)).toBe(true);
		expect(isCleanupExcluded("甲.md", ["日记/2026"], cfg)).toBe(false);
	});
});

describe("待清理：空文件判定（与 core/note-cleanup 同口径）", () => {
	it("0 字节 → 空文件", () => {
		const c = toCleanupCandidate(
			{ path: "甲.md", size: 0, words: 3, frontmatter: null, tags: [] },
			cfg,
		);
		expect(c?.empty).toBe(true);
		expect(c?.deprecated).toBe(false);
	});

	it("有字节但 0 正文（字数） → 空文件", () => {
		const c = toCleanupCandidate(
			{ path: "甲.md", size: 200, words: 0, frontmatter: null, tags: [] },
			cfg,
		);
		expect(c?.empty).toBe(true);
	});

	it("有字节也有正文、且标记了待废弃 → 候选成立但 empty=false", () => {
		const c = toCleanupCandidate(
			{ path: "甲.md", size: 200, words: 50, frontmatter: { 废弃: true }, tags: [] },
			cfg,
		);
		expect(c?.deprecated).toBe(true);
		expect(c?.empty).toBe(false);
	});
});

describe("待清理：待废弃判定（frontmatter 属性标记）", () => {
	it("值含「待废弃」→ 待废弃", () => {
		const c = toCleanupCandidate(
			{ path: "甲.md", size: 100, words: 50, frontmatter: { 状态: "待废弃" }, tags: [] },
			cfg,
		);
		expect(c?.deprecated).toBe(true);
	});

	it("键含「废弃 / 待删除 / deprecated」→ 待废弃", () => {
		expect(toCleanupCandidate({ path: "甲.md", size: 100, words: 50, frontmatter: { 废弃: true }, tags: [] }, cfg)?.deprecated).toBe(true);
		expect(toCleanupCandidate({ path: "甲.md", size: 100, words: 50, frontmatter: { 待删除: "x" }, tags: [] }, cfg)?.deprecated).toBe(true);
		expect(toCleanupCandidate({ path: "甲.md", size: 100, words: 50, frontmatter: { deprecated: true }, tags: [] }, cfg)?.deprecated).toBe(true);
	});

	it("否定写法（不废弃 / false）不算待废弃", () => {
		expect(toCleanupCandidate({ path: "甲.md", size: 100, words: 50, frontmatter: { 不废弃: true }, tags: [] }, cfg)?.deprecated).toBeFalsy();
		expect(toCleanupCandidate({ path: "甲.md", size: 100, words: 50, frontmatter: { 状态: "不废弃" }, tags: [] }, cfg)?.deprecated).toBeFalsy();
	});
});

describe("待清理：候选合并", () => {
	it("既是空文件又是待废弃 → 两枚徽标都亮", () => {
		const c = toCleanupCandidate(
			{ path: "甲.md", size: 0, words: 0, frontmatter: { 废弃: true }, tags: [] },
			cfg,
		);
		expect(c?.empty).toBe(true);
		expect(c?.deprecated).toBe(true);
	});

	it("正常笔记（有内容、无标记）→ 不入选", () => {
		const c = toCleanupCandidate(
			{ path: "甲.md", size: 300, words: 80, frontmatter: { 类型: "笔记" }, tags: [] },
			cfg,
		);
		expect(c).toBeNull();
	});
});

describe("待清理：重复文件簇过滤（filterDupClusters）", () => {
	it("含被忽略路径的成员 → 整簇丢弃", () => {
		const clusters = [{ items: [{ path: "a.md" }, { path: "b.md" }] }];
		expect(filterDupClusters(clusters, new Set(["a.md"]), cfg).length).toBe(0);
	});

	it("含排除文件夹的簇 → 整簇丢弃（哪怕另一份不在该目录）", () => {
		const clusters = [{ items: [{ path: "素材/x.md" }, { path: "素材/y.md" }] }];
		expect(filterDupClusters(clusters, new Set(), cfg).length).toBe(0);
	});

	it("幽灵项（已删除笔记）→ 当作忽略，整簇丢弃", () => {
		const clusters = [{ items: [{ path: "a.md" }, { path: "b.md", ghost: true }] }];
		expect(filterDupClusters(clusters, new Set(), cfg).length).toBe(0);
	});

	it("忽略单个成员 → 该成员被摘掉、簇仍保留（≥2 时）", () => {
		const clusters = [{ items: [{ path: "a.md" }, { path: "b.md" }, { path: "c.md" }] }];
		const out = filterDupClusters(clusters, new Set(["b.md"]), cfg);
		expect(out.length).toBe(1);
		expect(out[0].items.map((i) => i.path)).toEqual(["a.md", "c.md"]);
	});

	it("摘掉成员后不足 2 份 → 整簇丢弃", () => {
		const clusters = [{ items: [{ path: "a.md" }, { path: "b.md" }] }];
		expect(filterDupClusters(clusters, new Set(["a.md"]), cfg).length).toBe(0);
	});
});
