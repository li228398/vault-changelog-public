/**
 * 「标题行（大纲）不参与判重」（用户 2026-10-16）
 * ---------------------------------------------------------
 * 为什么要它：标题重复已经由「超级大纲」那条线标（琥珀波浪线 + ×N 全库角标）。
 * 「重复片段」再标一次会在同一行叠出两套样式，所以给一个开关**避让大纲**（默认开）。
 *
 * 本文件锁住三条判重线 + 落盘缓存签名：
 *   ① core/doc-dup.findDocDuplicates（本文档内）
 *   ② core/fragment-index.extractFileFragments + groupFragments（跨文档）
 *   ③ core/cross-doc.findBaselineMatches（手动基准的命中）
 *   ④ core/doc-dup-cache.vaultDupSignature（口径必须进签名，否则开关一翻会命中过期缓存）
 */
import { findBaselineMatches, makeBaselineText } from "../core/cross-doc";
import { findDocDuplicates, headingMaskOf } from "../core/doc-dup";
import { vaultDupSignature } from "../core/doc-dup-cache";
import { extractFileFragments, groupFragments, type FragFileIndex } from "../core/fragment-index";

/** 同一句话，一次当标题、一次当正文 */
const TITLE = "这是用于验证忽略大纲的重复标题";
const BODY = "这是一段足够长的正文用来验证跨文档重复片段判定是否成立";

describe("headingMaskOf：整行屏蔽标题", () => {
	it("只屏蔽标题行，正文行不动；没有标题行时返回 null（省内存）", () => {
		const c = `# ${TITLE}\n\n${BODY}\n`;
		const m = headingMaskOf(c);
		expect(m).not.toBeNull();
		expect(m![0]).toBe(true); // 行首的 '#'
		expect(m![c.indexOf(BODY)]).toBe(false);
		expect(headingMaskOf(BODY)).toBeNull();
	});

	it("容忍 0~3 个前导空格；`#` 后没有空格不算标题（与 extractFileFragments 同口径）", () => {
		expect(headingMaskOf(`   ## ${TITLE}`)).not.toBeNull();
		expect(headingMaskOf(`#${TITLE}`)).toBeNull();
	});
});

describe("① 本文档内判重：默认忽略大纲", () => {
	const doc = `# ${TITLE}\n\n${TITLE}\n`;

	it("默认（不传 ignoreHeadings）标题不参与，判不出重复", () => {
		expect(findDocDuplicates(doc, { minLength: 12 }).groups).toHaveLength(0);
	});

	it("显式关掉后恢复：标题与正文算同一组", () => {
		const r = findDocDuplicates(doc, { minLength: 12, ignoreHeadings: false });
		expect(r.groups.length).toBeGreaterThan(0);
	});
});

describe("② 跨文档判重：标题行不进索引", () => {
	it("extractFileFragments 默认跳过标题行，关掉后收进来", () => {
		const c = `# ${TITLE}\n\n${BODY}\n`;
		const on = extractFileFragments(c, "a.md", 12).map((i) => c.slice(i.from, i.to));
		expect(on.some((t) => t.includes(TITLE))).toBe(false);
		expect(on.some((t) => t.startsWith(BODY))).toBe(true);

		const off = extractFileFragments(c, "a.md", 12, true, false).map((i) => c.slice(i.from, i.to));
		expect(off.some((t) => t.includes(TITLE))).toBe(true);
	});

	it("两篇同名标题：默认只有正文成组，关掉后标题也成组", () => {
		const file = (p: string, ignoreHeadings: boolean): FragFileIndex => ({
			path: p,
			items: extractFileFragments(`# ${TITLE}\n\n${BODY}\n`, p, 12, true, ignoreHeadings),
		});
		const on = groupFragments([file("a.md", true), file("b.md", true)]);
		expect(on).toHaveLength(1); // 只剩正文那一组

		const off = groupFragments([file("a.md", false), file("b.md", false)]);
		expect(off).toHaveLength(2); // 标题 + 正文
	});
});

describe("③ 手动基准的命中：标题行上的命中不算", () => {
	const made = makeBaselineText(TITLE);
	const norm = "normText" in made ? made.normText : "";

	it("基准那句只出现在别篇的标题行上 → 默认 0 命中，关掉后 1 命中", () => {
		const other = `# ${TITLE}\n\n其它正文。\n`;
		expect(findBaselineMatches(other, norm, 12, true, true)).toHaveLength(0);
		expect(findBaselineMatches(other, norm, 12, true, false)).toHaveLength(1);
	});

	it("标题行不会与正文**桥接**出假命中（分段查找）", () => {
		// 前半句 + 标题行 + 后半句：整篇拼起来恰好等于基准 → 若不切段会被误判成命中
		const clue = `${TITLE.slice(0, 8)}\n# ${TITLE.slice(8)}\n`;
		expect(findBaselineMatches(clue, norm, 12, true, true)).toHaveLength(0);
	});
});

describe("④ 落盘缓存签名：口径必须参与", () => {
	const input = { files: [{ mtime: 1, size: 10 }], minLength: 20, ignoreLinks: true, ignored: [] };
	it("ignoreHeadings 翻一下 → 签名必须变（否则会命中过期缓存）", () => {
		const on = vaultDupSignature({ ...input, ignoreHeadings: true });
		const off = vaultDupSignature({ ...input, ignoreHeadings: false });
		expect(on).not.toBe(off);
	});
	it("不传时按默认（忽略标题行）算，与显式 true 同签名", () => {
		expect(vaultDupSignature(input)).toBe(vaultDupSignature({ ...input, ignoreHeadings: true }));
	});
});
