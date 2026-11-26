import {
	domainMarker,
	parseDomainMarker,
	countDomainUsage,
	countAllDomainUsages,
} from "../core/domain-usage";

const doc = [
	"# 联邦司法",
	"%%hd-domain:d-1%%",
	"## 文章A",
	"## 文章B",
	"",
	"# 别的领域",
	"%%hd-domain:d-2%%",
	"## 文章C",
	"### 小节（不算条目）",
].join("\n");

describe("领域引用统计（S1 影响面预览）", () => {
	it("标记写法与解析", () => {
		expect(domainMarker("d-1")).toBe("%%hd-domain:d-1%%");
		expect(parseDomainMarker("%%hd-domain:d-1%%")).toBe("d-1");
		expect(parseDomainMarker("%%hd-domain:d-1%%  ")).toBe("d-1");
		expect(parseDomainMarker("普通正文")).toBeNull();
		expect(parseDomainMarker("%%ht:1368%%")).toBeNull();
	});

	it("只数领域段内的 H2，H3 不计数", () => {
		expect(countDomainUsage([doc], "d-1")).toEqual({ files: 1, items: 2 });
		expect(countDomainUsage([doc], "d-2")).toEqual({ files: 1, items: 1 });
		expect(countDomainUsage([doc], "d-3")).toEqual({ files: 0, items: 0 });
	});

	it("一次遍历统计全部 id，跨文件累计", () => {
		expect(countAllDomainUsages([doc, doc], ["d-1", "d-2", "d-3"])).toEqual({
			"d-1": { files: 2, items: 4 },
			"d-2": { files: 2, items: 2 },
			"d-3": { files: 0, items: 0 },
		});
	});

	it("S2 之前正文没有标记 → 引用数真实为 0，不是占位", () => {
		expect(countDomainUsage(["# 普通文档\n## 一篇文章"], "d-1")).toEqual({ files: 0, items: 0 });
	});
});
