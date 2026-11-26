import { applyFragEdits, locStillMatches, makeAnchorId, planFragmentLink } from "../core/frag-link";
import { hashNormText, normalizeForDup, stripLinks } from "../core/doc-dup";
import {
	extractFileFragments,
	groupFragments,
	type FragFileIndex,
	type FragGroup,
} from "../core/fragment-index";

const MIN = 20;
const P = "这是一段用于测试跨文档片段重复索引的正文它足够长以便超过默认的最小长度阈值";

function fileOf(path: string, content: string, mtime = 1): FragFileIndex {
	return { path, mtime, items: extractFileFragments(content, path, MIN) };
}

function twoFileGroup(): FragGroup {
	return groupFragments([
		fileOf("a.md", `${P}\n\n独有内容A。`),
		fileOf("b.md", `${P}\n\n独有内容B。`),
	])[0];
}

describe("引用化规划 planFragmentLink", () => {
	it("基准保留原文并补锚点，其余各处替换成引用链接", () => {
		const g = twoFileGroup();
		const plan = planFragmentLink(g, 0, "sb-1", true);
		expect(plan.baseline.path).toBe("a.md");
		expect(plan.anchorEdit?.path).toBe("a.md");
		expect(plan.anchorEdit?.text).toBe(" ^sb-1");
		expect(plan.rewrites).toHaveLength(1);
		expect(plan.rewrites[0].path).toBe("b.md");
		// 链接里用文件名（去 .md）＋锚点；**不带 `!`** —— 与「更好的嵌入 @」插入的 blockRefText 同形态，
		// 渲染没被接管时也不会被 Obsidian 撑成块级 embed、破坏段落（用户 2026-10-14 要求）
		expect(plan.rewrites[0].text).toBe("[[a#^sb-1]]");
		expect(plan.files).toBe(2);
	});

	it("可以指定引用里的路径（用 fileToLinktext 的结果，避免同名笔记引错）", () => {
		const plan = planFragmentLink(twoFileGroup(), 0, "sb-1", true, "目录/a");
		expect(plan.rewrites[0].text).toBe("[[目录/a#^sb-1]]");
	});

	it("基准已有锚点 → 不再产生补锚点编辑", () => {
		const plan = planFragmentLink(twoFileGroup(), 0, "sb-1", false);
		expect(plan.anchorEdit).toBeNull();
		expect(plan.rewrites).toHaveLength(1);
	});

	it("可以指定组内任意一处当基准（基准自己不被替换）", () => {
		const plan = planFragmentLink(twoFileGroup(), 1, "sb-9", true);
		expect(plan.baseline.path).toBe("b.md");
		expect(plan.rewrites[0].path).toBe("a.md");
	});

	it("锚点 id 带 sb- 前缀，与高亮块的 hl- 区分", () => {
		expect(makeAnchorId(1000, 0.5)).toMatch(/^sb-[a-z0-9]+$/);
	});
});

describe("文本替换 applyFragEdits", () => {
	it("替换整段后正文里不再有重复原文", () => {
		const content = `${P}\n\n独有内容。`;
		const out = applyFragEdits(content, [
			{ path: "b.md", from: 0, to: P.length, text: "[[a#^sb-1]]" },
		]);
		expect(out.startsWith("[[a#^sb-1]]")).toBe(true);
		expect(out).toContain("独有内容。");
		expect(out).not.toContain(P);
	});

	it("多处编辑按 from 降序应用，不会错位", () => {
		// 若从前往后改，第二处的 offset 会被第一处的长度变化带偏
		const out = applyFragEdits("0123456789", [
			{ path: "x", from: 0, to: 2, text: "A" },
			{ path: "x", from: 5, to: 7, text: "B" },
		]);
		expect(out).toBe("A234B789");
	});

	it("在段尾插入锚点（from == to 的纯插入）", () => {
		const out = applyFragEdits("正文内容。\n\n其它。", [
			{ path: "a.md", from: 5, to: 5, text: " ^sb-1" },
		]);
		expect(out).toBe("正文内容。 ^sb-1\n\n其它。");
	});
});

// 2026-10-16：引用化"每个位置都重复显示两次"的事故排查逼出来的护栏 ——
// 写入前必须确认偏移切出来的还是同一片段，否则宁可不写（漂了还写 = 改错地方）。
describe("引用化写入前校验 locStillMatches", () => {
	const hashOf = (raw: string): string => hashNormText(normalizeForDup(stripLinks(raw)));

	it("原文没变 → 命中；只改标点 / 空白 / 大小写也算没变", () => {
		const sent = "这是测试句，含标点与 空格。";
		const hash = hashOf(sent);
		expect(locStillMatches(sent, hash)).toBe(true);
		expect(locStillMatches("这是测试句,含标点与空格", hash)).toBe(true);
		expect(locStillMatches(`  ${sent}  `, hash)).toBe(true);
	});

	it("切出来是别的内容 / 只剩一小截 → 不命中（偏移已漂，必须中止写入）", () => {
		const hash = hashOf(P);
		expect(locStillMatches("完全不同的另一段正文内容", hash)).toBe(false);
		expect(locStillMatches(P.slice(0, 10), hash)).toBe(false);
		expect(locStillMatches(`${P}多了尾巴`, hash)).toBe(false);
	});

	it("ignoreLinks=false（双链参与判重）时按原文口径比", () => {
		const raw = `${P}[[某链接]]`;
		// 口径必须跟着设置走：同一段在"双链参与"与"忽略双链"两种口径下的哈希不同，
		// 校验用错口径就会把"没改过的段"误判成漂了（然后整轮取消 = 用户点不动）
		const withLinks = hashNormText(normalizeForDup(raw));
		expect(locStillMatches(raw, withLinks, false)).toBe(true);
		expect(locStillMatches(raw, withLinks, true)).toBe(false);
	});
});
