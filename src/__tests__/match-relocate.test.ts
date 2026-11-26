/**
 * §4.15 命中定位健壮性（2026-11-16）
 *
 * 验收口径：
 *  1. 词还在 → 取**离旧偏移最近**的一次（不是第一次：长文同词多次，取第一个就跳远）；
 *  2. 词被删 → 用命中段落做锚点就近落点，而不是直接"只打开不跳"；
 *  3. 都没有 → 返回 null，让调用方明确提示（沉默停在顶部最像"坏了"）；
 *  4. 标题被改名/删除 → 行号不能沿用旧的（会指向别的内容）。
 */
import { describe, it, expect } from "@jest/globals";
import {
	offsetToPos,
	relocateInContent,
	findHeadingLine,
} from "../core/match-relocate";

describe("offsetToPos", () => {
	it("LF / CRLF 都按行计数，ch 不含行尾 \\r", () => {
		const lf = "aaa\nbbb\nccc";
		expect(offsetToPos(lf, 0)).toEqual({ line: 0, ch: 0 });
		expect(offsetToPos(lf, 4)).toEqual({ line: 1, ch: 0 });
		expect(offsetToPos(lf, 6)).toEqual({ line: 1, ch: 2 });

		const crlf = "aaa\r\nbbb";
		expect(offsetToPos(crlf, 5)).toEqual({ line: 1, ch: 0 }); // 指向 b 之前
		expect(offsetToPos(crlf, 7)).toEqual({ line: 1, ch: 2 });
	});

	it("越界偏移夹到合法范围（不产生负 ch / 幻影行）", () => {
		expect(offsetToPos("abc", -5)).toEqual({ line: 0, ch: 0 });
		expect(offsetToPos("abc", 999)).toEqual({ line: 0, ch: 3 });
	});
});

describe("relocateInContent：词还在", () => {
	const content = "开头 命中词 中间\n第二行\n第三行 命中词 尾巴";

	it("多处出现 → 取离旧偏移最近的一次", () => {
		const first = content.indexOf("命中词"); // 3
		const second = content.indexOf("命中词", first + 1);
		expect(relocateInContent(content, { terms: ["命中词"], oldOffset: second }).at).toBe(second);
		expect(relocateInContent(content, { terms: ["命中词"], oldOffset: first }).at).toBe(first);
	});

	it("偏移未知（-1）→ 取第一次出现", () => {
		expect(relocateInContent(content, { terms: ["命中词"], oldOffset: -1 }).at).toBe(content.indexOf("命中词"));
	});

	it("英文查询大小写不敏感，中文不折叠也能命中", () => {
		expect(relocateInContent("HELLO world", { terms: ["hello"], oldOffset: 0 }).at).toBe(0);
		expect(relocateInContent(content, { terms: ["命中词"], oldOffset: 0 }).strategy).toBe("term");
	});

	it("多候选词：长词优先（更具体），短词兜底", () => {
		const res = relocateInContent("甲 联邦制 乙", { terms: ["甲", "联邦制"], oldOffset: 6 });
		expect(res?.at).toBe(2); // 联邦制（长词）优先
		expect(res?.strategy).toBe("term");
	});
});

describe("relocateInContent：词被删 → 上下文兜底", () => {
	it("原词没了但段落还在 → 按锚点就近落点（不再只能'只打开不跳'）", () => {
		const old = "前文\n欧盟人工智能法案规定了高风险系统提供者的合规义务清单\n后文";
		const fresh = old.replace("高风险系统提供者的合规义务清单", "高风险系统的义务");
		const res = relocateInContent(fresh, {
			terms: ["提供者"],
			oldOffset: 30,
			context: "欧盟人工智能法案规定了高风险系统提供者的合规义务清单",
		});
		expect(res).not.toBeNull();
		expect(res?.strategy).toBe("context");
		expect(fresh.slice(res!.at)).toContain("欧盟人工智能法案");
	});

	it("词与上下文都不在 → null（由调用方提示「未能定位」）", () => {
		expect(relocateInContent("完全换掉的内容", { terms: ["命中词"], oldOffset: 3, context: "另一段完全不同的段落文字" })).toBeNull();
	});

	it("空文本 / 空词表 → null，不抛", () => {
		expect(relocateInContent("", { terms: ["甲"], oldOffset: 0 })).toBeNull();
		expect(relocateInContent("甲", { terms: [], oldOffset: 0 })).toBeNull();
	});
});

describe("findHeadingLine：标题改名/移动/删除", () => {
	const doc = ["# 总标题", "", "正文", "## 甲节", "内容", "## 乙节", "内容"].join("\n");

	it("期望行仍正确 → 原样返回（零成本路径）", () => {
		expect(findHeadingLine(doc, "甲节", 3)).toBe(3);
	});

	it("标题被上移/下移 → 全文按文本找回，不沿用旧行号", () => {
		const moved = "\n\n" + doc; // 顶部插两行 → 甲节从 3 变 5
		expect(findHeadingLine(moved, "甲节", 3)).toBe(5);
	});

	it("标题改名后旧行号指向别的内容 → 返回 null（调用方回落到关键词/提示）", () => {
		expect(findHeadingLine(doc, "丙节", 3)).toBeNull();
	});

	it("忽略 # 前缀差异；同名标题取靠近期望行的那个", () => {
		expect(findHeadingLine(doc, "# 甲节", 3)).toBe(3);
		const dup = ["## 甲节", "", "## 乙节", "", "## 甲节"].join("\n");
		// 期望行 3 是空行（原标题被挤走）→ 两个同名标题里取离 3 更近的（索引 4），不是第一个
		expect(findHeadingLine(dup, "甲节", 3)).toBe(4);
	});
});
