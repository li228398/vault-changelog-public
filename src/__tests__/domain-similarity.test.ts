import {
	shingleSimilarity,
	sharedRoot,
	rankDomainCandidates,
	type DomainLike,
} from "../core/domain-similarity";

// 这些数字来自 S0 用同一算法对真实词对的实测，锁死回归口径。
describe("领域名相似度（S1）", () => {
	it("包含关系天然满分：要防的变体全部命中", () => {
		expect(shingleSimilarity("联邦", "联邦司法")).toBe(1);
		expect(shingleSimilarity("联邦司法", "联邦司法制度")).toBe(1);
		expect(shingleSimilarity("联邦司法", "美国联邦司法")).toBe(1);
	});

	it("但『政治 ~ 政治学』也是 1.00 → 绝不自动合并", () => {
		expect(shingleSimilarity("政治", "政治学")).toBe(1);
		expect(shingleSimilarity("联邦", "欧盟")).toBe(0);
	});

	it("短词根漏网由 sharedRoot 补回", () => {
		expect(shingleSimilarity("联邦司法", "联邦法院")).toBeCloseTo(1 / 3, 4);
		expect(sharedRoot("联邦司法", "联邦法院")).toBe(true);
		expect(sharedRoot("联邦", "欧盟")).toBe(false);
	});

	const domains: DomainLike[] = [
		{ id: "a", name: "联邦司法", aliases: ["美国联邦司法"] },
		{ id: "b", name: "欧盟", aliases: [] },
		{ id: "c", name: "联邦法院", aliases: [], disabled: true },
	];

	it("候选按信号强度排序，停用领域默认不进插入候选", () => {
		const hits = rankDomainCandidates("联邦司法制度", domains);
		expect(hits[0].id).toBe("a");
		expect(hits[0].signal).toBe("contain");
		expect(hits.some((h) => h.id === "b")).toBe(false);
		expect(hits.some((h) => h.id === "c")).toBe(false);
	});

	it("别名精确命中且优先于相似度", () => {
		const hits = rankDomainCandidates("美国联邦司法", domains);
		expect(hits[0].id).toBe("a");
		expect(hits[0].signal).toBe("alias");
		expect(hits[0].score).toBe(1);
	});

	it("includeDisabled 时停用领域仍可查；空查询不返回候选", () => {
		// 「联邦法院」与「联邦司法」共享词根 → 启用领域 a 仍会作为弱候选返回（只排序不设门槛）
		expect(rankDomainCandidates("联邦法院", domains).some((h) => h.id === "c")).toBe(false);
		expect(rankDomainCandidates("联邦法院", domains, { includeDisabled: true }).some((h) => h.id === "c")).toBe(true);
		expect(rankDomainCandidates("", domains)).toEqual([]);
	});
});
