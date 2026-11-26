import {
	BLOCK_REF_RE,
	blockRefText,
	extractBlockRefs,
	fallbackLinkpath,
	hotBlockRefs,
	type BlockRefInfo,
} from "../core/block-ref";
import { matchPrefixTrigger, segmentWords } from "../core/completion";
import {
	addFileWords,
	collectFileWords,
	deserializeWords,
	needsFullRebuild,
	removeFileWords,
	serializeWords,
	trimWords,
	type VaultWordAcc,
} from "../core/vault-words";

/** 造一条 BlockRefInfo（只填排序会用到的字段）。 */
function info(anchor: string, mtime: number): BlockRefInfo {
	return { anchor, file: "a.md", line: 1, theme: "", body: "", tags: [], kind: "generic", mtime };
}

describe("块引用写法：一律不带 !", () => {
	it("插入的是 [[链接#^锚点]]，不是 ![[ ]]", () => {
		expect(blockRefText("会议", "abc123")).toBe("[[会议#^abc123]]");
	});

	it("BLOCK_REF_RE 两种写法都认，且不吃普通链接", () => {
		const scan = (s: string): string[] => {
			BLOCK_REF_RE.lastIndex = 0;
			const out: string[] = [];
			let m: RegExpExecArray | null;
			while ((m = BLOCK_REF_RE.exec(s)) !== null) out.push(`${m[1]}|${m[2]}`);
			return out;
		};
		expect(scan("见 [[甲#^a1]] 与 ![[乙#^b2]]")).toEqual(["甲|a1", "乙|b2"]);
		expect(scan("普通链接 [[甲]]")).toEqual([]);
	});

	it("反向索引两种写法都统计", () => {
		const r = extractBlockRefs("[[甲#^a1]] 和 ![[甲#^a1]]", "x.md");
		expect(r.map((u) => u.anchor)).toEqual(["a1", "a1"]);
	});

	it("拿不到 fileToLinktext 时退化成文件名", () => {
		expect(fallbackLinkpath("笔记/子目录/甲.md")).toBe("甲.md");
	});
});

describe("空查询候选：被引用次数优先", () => {
	it("引用多的排前面，同分按最近改动", () => {
		const items = [info("a", 10), info("b", 20), info("c", 30)];
		const counts: Record<string, number> = { b: 5, a: 5, c: 1 };
		const out = hotBlockRefs(items, (k) => counts[k] ?? 0, 3);
		// b 与 a 同为 5 次 → mtime 新的在前（b=20 > a=10）
		expect(out.map((i) => i.anchor)).toEqual(["b", "a", "c"]);
	});
});

describe("@ 前缀触发判定（抄 a-outline，改按前缀定位）", () => {
	const p = { semantic: "/", blockRef: "@" };

	it("只打 @ 也触发（空查询给清单）", () => {
		expect(matchPrefixTrigger("@", p)).toEqual({ mode: "blockRef", query: "", start: 0 });
	});

	it("紧跟中文后面也触发（中文行文 @ 前常无空格）", () => {
		expect(matchPrefixTrigger("你好@知识", p)).toEqual({
			mode: "blockRef",
			query: "知识",
			start: 2,
		});
	});

	it("查询含空格 → 安静地不弹（绝不串台到普通词补全）", () => {
		expect(matchPrefixTrigger("见@知识 管理", p)).toBeNull();
	});

	it("连续两个 @ 不触发", () => {
		expect(matchPrefixTrigger("@@", p)).toBeNull();
	});

	it("写邮箱时不触发", () => {
		expect(matchPrefixTrigger("mail.@a.com", p)).toBeNull();
		expect(matchPrefixTrigger("abc@x", p)).toBeNull();
	});

	it("语义前缀同理；日期/路径里的 / 不当前缀", () => {
		expect(matchPrefixTrigger("/语义", p)?.mode).toBe("semantic");
		expect(matchPrefixTrigger("2026/", p)).toBeNull();
	});

	it("查询超过 40 字不触发", () => {
		expect(matchPrefixTrigger(`@${"字".repeat(41)}`, p)).toBeNull();
		expect(matchPrefixTrigger(`@${"字".repeat(40)}`, p)?.query.length).toBe(40);
	});

	it("两个前缀都合法时取靠后的那个", () => {
		expect(matchPrefixTrigger("中/选@知", p)).toEqual({
			mode: "blockRef",
			query: "知",
			start: 3,
		});
	});
});

describe("切词：当前文档与全库共用同一口径", () => {
	it("英文按整词（保留原样大小写）、中文按片段", () => {
		const f = segmentWords("我在用 Obsidian 做知识管理");
		expect(f.get("Obsidian")).toBe(1);
		// 中文按标点/空白切出的「整段」为单位（不是再切成词）
		expect(f.get("做知识管理")).toBe(1);
	});

	it("超长中文段按滑窗切，不会产出整句", () => {
		const f = segmentWords("一二三四五六七八九十一二三四五六七八九十");
		expect(f.has("一二三四五六七八九十一二三四五六七八九十")).toBe(false);
	});
});

describe("全库词索引：规模护栏", () => {
	it("单篇贡献有上限（超长篇不吃掉整张表）", () => {
		const text = Array.from({ length: 60 }, (_, i) => `术语${i} 术语${i}`).join(" ");
		const f = collectFileWords(text, 20);
		expect(f.size).toBeLessThanOrEqual(20);
	});

	it("加减一篇词的累计与回退", () => {
		const acc = new Map<string, VaultWordAcc>();
		const f = collectFileWords("知识管理 知识管理 复利");
		addFileWords(acc, f);
		expect(acc.get("知识管理")).toEqual({ count: 2, files: 1 });
		removeFileWords(acc, f);
		expect(acc.size).toBe(0);
	});

	it("只留重复出现过的词（一次性噪声不进索引）", () => {
		const acc = new Map<string, VaultWordAcc>();
		addFileWords(acc, new Map([["只写一次", 1]]));
		addFileWords(acc, new Map([["复利", 1]]));
		addFileWords(acc, new Map([["复利", 1]]));
		expect(trimWords(acc, 100).map((w) => w.text)).toEqual(["复利"]);
	});

	it("落盘往返一致（坏数据当空表）", () => {
		const acc = new Map<string, VaultWordAcc>([["复利", { count: 3, files: 2 }]]);
		const mtimes = { "a.md": 111 };
		const raw = serializeWords(acc, { mtimes, builtAt: 1000, adds: 2 }, 100);
		const back = deserializeWords(JSON.parse(JSON.stringify(raw)));
		expect(back?.acc.get("复利")).toEqual({ count: 3, files: 2 });
		expect(back?.mtimes).toEqual(mtimes);
		expect(back?.adds).toBe(2);
		expect(deserializeWords({ v: 99 })).toBeNull();
	});

	it("漂移护栏：增量次数或时长到阈值就全量重建", () => {
		expect(needsFullRebuild(0, 0, 5000)).toBe(true); // 从没建过
		expect(needsFullRebuild(1000, 10, 2000)).toBe(false);
		expect(needsFullRebuild(1000, 200, 2000)).toBe(true); // 增量次数到顶
		expect(needsFullRebuild(1000, 10, 1000 + 8 * 24 * 3600 * 1000)).toBe(true); // 超过 7 天
	});
});
