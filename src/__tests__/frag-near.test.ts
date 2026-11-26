import { candidatePairs, findNearGroups, overlapCoef, shinglesFor, type NearFrag } from "../core/frag-near";

/** 40+ 字，满足相似模式的最小长度默认值。 */
const S = "这是一段用于测试跨文档片段相似判定的正文内容它足够长以便超过默认的最小长度阈值设置";
/** 与 S 只差末尾两个字（设置 → 设定）。 */
const T = "这是一段用于测试跨文档片段相似判定的正文内容它足够长以便超过默认的最小长度阈值设定";
/** 完全不同的另一段。 */
const X = "另外一段毫不相干的内容讲的是完全不同的事情用于验证不会被误判成相似的片段对照样本";

function frag(path: string, raw: string, norm = raw): NearFrag {
	return { path, norm, raw, from: 0, to: raw.length, line: 1 };
}

describe("相似片段 · 瓦片与相似度", () => {
	it("采样瓦片不超过 4 个，每个 8 字（不是全量 bigram，避免索引爆炸）", () => {
		const s = shinglesFor(S);
		expect(s.length).toBeLessThanOrEqual(4);
		expect(s.every((x) => x.length === 8)).toBe(true);
	});

	it("重叠系数：完全相同 = 1；完全不同 ≈ 0；改两个字后仍然很高", () => {
		expect(overlapCoef(S, S)).toBe(1);
		expect(overlapCoef(S, X)).toBeLessThan(0.3);
		expect(overlapCoef(S, T)).toBeGreaterThan(0.9);
	});
});

describe("相似片段 · 候选与成组", () => {
	it("候选对只看**跨文件**（同一文件内的相似片段归「本文重复」）", () => {
		const pairs = candidatePairs([frag("a.md", S), frag("a.md", T)]);
		expect(pairs).toHaveLength(0);
	});

	it("默认阈值 0.92 能找出「差两个字」的跨文件相似片段", () => {
		const g = findNearGroups([frag("a.md", S), frag("b.md", T)], { threshold: 0.92, maxGroups: 200 });
		expect(g).toHaveLength(1);
		expect(g[0].files).toBe(2);
		expect(g[0].locs.map((l) => l.path)).toEqual(["a.md", "b.md"]);
		expect(g[0].score).toBeGreaterThan(0.92);
		expect(g[0].preview).toContain("阈值设置");
	});

	it("阈值调到很严（0.99）就找不到 —— 阈值确实在起作用", () => {
		expect(
			findNearGroups([frag("a.md", S), frag("b.md", T)], { threshold: 0.99, maxGroups: 200 }),
		).toHaveLength(0);
	});

	it("完全不同的内容不会成组（宁可漏，不可误报）", () => {
		expect(
			findNearGroups([frag("a.md", S), frag("b.md", X)], { threshold: 0.92, maxGroups: 200 }),
		).toHaveLength(0);
	});

	it("**每段只留最佳搭档** —— 一条段落不会刷出多组结果（防天量）", () => {
		// a 与 b、c 都相似 → 只保留分数最高的那一对
		const t2 = `${T}额外`;
		const g = findNearGroups(
			[frag("a.md", S), frag("b.md", T), frag("c.md", t2)],
			{ threshold: 0.85, maxGroups: 200 },
		);
		expect(g.length).toBeLessThanOrEqual(1);
	});

	it("结果数量受 maxGroups 限制", () => {
		const frags: NearFrag[] = [];
		for (let i = 0; i < 12; i++) {
			frags.push(frag(`a${i}.md`, `${S}${i}`));
			frags.push(frag(`b${i}.md`, `${T}${i}`));
		}
		const g = findNearGroups(frags, { threshold: 0.5, maxGroups: 3 });
		expect(g.length).toBeLessThanOrEqual(3);
	});
});
