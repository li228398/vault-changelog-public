/**
 * 「本文重复」判重算法契约（src/core/doc-dup.ts）
 * ------------------------------------------------------------------
 * 断言的是**判定口径**，不是实现细节：
 *   · 整段相同 / 段间部分相同 都算重复，且归到同一组的多处出现；
 *   · 连续重复 3 次以上要报出「3 处」（最大匹配会退化成自重叠的两份，须做最小周期归约）；
 *   · 忽略标点 / 空白 / 全半角 / 大小写的差异（归一化）；
 *   · 短于阈值、代码块 / 行内代码 / frontmatter、低信息量文本都不报；
 *   · 跨行片段给出「最长单行子串」供加入「待查片段」（换行会被归一成空格而失配）。
 */
import {
	DOC_DUP_MAX_BYTES,
	DOC_DUP_MIN_FLOOR,
	alignByNormalize,
	findDocDuplicates,
	summarizeDocDup,
} from "../core/doc-dup";

/**
 * 判重阈值下限（2026-10-06 用户报「它会把『郑州商城』四个字都当成重复的」）。
 * 已复现：阈值 20 / 12 都不报，**阈值 4** 才会把 5 字的「郑州商城的」整段判成重复。
 * 也就是说算法是按阈值走的，真正的问题是下限太低；下限 8 即用来挡住这类中文常用短语。
 */
describe("本文重复 · 判重阈值下限", () => {
	const SHORT = [
		"郑州商城的城墙规模很大，遗址位于市区北部。",
		"",
		"继续讨论，郑州商城的发现改变了既有认识。",
		"",
		"这一段落与前面完全无关，说的另外一件事。",
	].join("\n");

	it("下限是 12（设置页校验、核心函数、旧数据迁移共用这一常量）", () => {
		expect(DOC_DUP_MIN_FLOOR).toBe(12);
	});

	it("即便传入更小的阈值，4–5 字的常用短语也不会被判成重复", () => {
		for (const min of [4, 5, 7, 8, 11]) {
			// 「郑州商城的」只有 5 字 → 被下限挡掉
			expect(findDocDuplicates(SHORT, { minLength: min }).groups).toHaveLength(0);
		}
	});

	it("8–11 字的短词重复也不报（实测这类会在学术长笔记里刷屏）", () => {
		const term = "郑州商城的城墙"; // 8 字
		expect(
			findDocDuplicates(`${term}甲。\n\n${term}乙。`, { minLength: 8 }).groups,
		).toHaveLength(0);
	});

	it("真正成句的重复（≥ 12 字）仍然报得出来 —— 下限没把功能挡死", () => {
		const long = "郑州商城的城墙规模很大并且保存完整，这点与其它早商城址不同。";
		const r = findDocDuplicates(`${long}\n\n${long}`, { minLength: 4 });
		expect(r.groups.length).toBeGreaterThan(0);
	});
});

/** 够长（归一化后 > 20 字）的一句中文，用于构造重复。末尾带标点，用于验证「尾部标点被裁掉」。 */
const SENTENCE = "这一段文字是用来测试文档内重复片段检测功能的，它足够长以便超过默认阈值。";
/** 去掉尾部标点后的原文 —— 归一化会丢掉标点，所以高亮区间的原文到这里为止。 */
const SENTENCE_BODY = SENTENCE.slice(0, -1);

describe("findDocDuplicates：重复判定", () => {
	it("整段完全相同的两段 → 一组、两处", () => {
		const content = `${SENTENCE}\n\n${SENTENCE}`;
		const r = findDocDuplicates(content);
		expect(r.groups).toHaveLength(1);
		const g = r.groups[0];
		expect(g.occurrences).toHaveLength(2);
		expect(g.occurrences[0].raw).toBe(SENTENCE_BODY);
		expect(g.occurrences[1].line).toBe(3);
		expect(g.occurrences[1].from).toBe(content.indexOf(SENTENCE_BODY, 1));
	});

	it("段内**部分**重复（两段共用的同一句）→ 只报那一句", () => {
		const shared = "这是被两个段落共用的同一句话内容比较长一些以便被检测出来";
		const content = `开头随便写点什么${shared}甲甲甲。\n\n另起炉灶写别的东西${shared}乙乙乙。`;
		const r = findDocDuplicates(content);
		expect(r.groups).toHaveLength(1);
		expect(r.groups[0].occurrences).toHaveLength(2);
		expect(r.groups[0].occurrences[0].raw).toBe(shared);
	});

	it("连续重复三处 → 仍然报「三处」（最小周期归约）", () => {
		const content = [SENTENCE, "别的内容甲乙丙丁戊己庚辛壬癸子丑寅卯。", SENTENCE, SENTENCE].join(
			"\n",
		);
		const r = findDocDuplicates(content);
		expect(r.groups).toHaveLength(1);
		expect(r.groups[0].occurrences).toHaveLength(3);
	});

	it("忽略标点 / 空白差异", () => {
		const a = "归一化容差测试：你好世界，这是一个比较长的句子，用来验证标点与空白被忽略。";
		const b = "归一化容差测试 你好世界 这是一个比较长的句子 用来验证标点与空白被忽略";
		const r = findDocDuplicates(`${a}\n\n${b}`);
		expect(r.groups).toHaveLength(1);
		expect(r.groups[0].occurrences).toHaveLength(2);
		expect(r.groups[0].normText).not.toMatch(/[，：]/);
	});

	it("忽略全角 / 半角与大小写差异", () => {
		const latin = "abcdefghijklmnopqrstuvwxyz";
		const full = latin
			.toUpperCase()
			.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
		const tail = "这是用来验证全角半角归一化的一段中文内容";
		const r = findDocDuplicates(`${full}${tail}\n\n${latin}${tail}`);
		expect(r.groups).toHaveLength(1);
		expect(r.groups[0].occurrences).toHaveLength(2);
		expect(r.groups[0].normText).toBe(`${latin}${tail}`);
	});
});

describe("findDocDuplicates：噪声与屏蔽", () => {
	it("短于阈值不报；阈值调到下限（12）能检出，低于下限一律夹到 12", () => {
		// 归一化后 14 字（标点被忽略）：低于默认 20 → 不报；调到下限 → 报
		const content = "短句甲乙丙丁戊己庚辛壬癸子丑。\n\n短句甲乙丙丁戊己庚辛壬癸子丑。";
		expect(findDocDuplicates(content).groups).toHaveLength(0);

		const loose = findDocDuplicates(content, { minLength: DOC_DUP_MIN_FLOOR });
		expect(loose.groups).toHaveLength(1);
		expect(loose.groups[0].occurrences).toHaveLength(2);

		// 传更小的值（4）不会退化成「4 字也算重复」：被下限夹到 12 → 结果与上面一致
		expect(findDocDuplicates(content, { minLength: 4 }).groups).toHaveLength(1);
	});

	it("围栏代码块内完全相同的内容不参与判重", () => {
		const block = "这是一段足够长的代码注释内容用于测试屏蔽，长度肯定超过默认阈值。";
		const content = `\`\`\`\n${block}\n\`\`\`\n\n\`\`\`\n${block}\n\`\`\``;
		const r = findDocDuplicates(content);
		expect(r.groups).toHaveLength(0);
		expect(r.reason).toBe("no-repeat");
	});

	it("行内代码不参与判重", () => {
		const code = "`这是一段足够长的行内代码内容用于测试屏蔽效果是否生效`";
		expect(findDocDuplicates(`${code}\n\n${code}`).groups).toHaveLength(0);
	});

	it("frontmatter 不参与判重", () => {
		const fm = "---\ntitle: 同一个标题\n标签: 测试标签\n说明: 一段足够长的元数据内容\n---";
		const content = `${fm}\n\n正文甲。\n\n${fm}\n\n正文乙。`;
		expect(findDocDuplicates(content).groups).toHaveLength(0);
	});

	it("低信息量文本（同字符重复）不报", () => {
		const content = `${"哈".repeat(30)}。\n\n${"哈".repeat(30)}。`;
		expect(findDocDuplicates(content).groups).toHaveLength(0);
	});

	it("双链 / 嵌入整段不参与判重（默认口径，用户 2026-10-13）", () => {
		const a = "甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲";
		const b = "乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙";
		// 两段各自 ≥20 字且都只由 [[链接]] + 别名组成 → 屏蔽后无有效字符，不报
		const content = `[[${a}|别名一]]\n\n![[${b}]]`;
		expect(findDocDuplicates(content).groups).toHaveLength(0);
	});

	it("双链夹在长文里：链接文字被剔除，剩下的正文照样能判出重复", () => {
		const body = "这是一段用于测试双链剔除的正文内容需要足够长超过判定阈值。";
		// 两处正文相同、夹的链接不同（指向不同文件）→ 屏蔽双链后应判为重复
		const content = `${body} [[笔记甲]]\n\n${body} [[另一篇完全不同的笔记]]`;
		const r = findDocDuplicates(content);
		expect(r.groups).toHaveLength(1);
		// 重复区间只覆盖正文（标点本就不在判定内，故末尾句号不在区间里）
		expect(r.groups[0].rawText).toContain("这是一段用于测试双链剔除的正文内容需要足够长超过判定阈值");
		expect(r.groups[0].rawText).not.toContain("[[");
	});

	it("关掉 ignoreLinks 后双链文字重新参与判重", () => {
		// 同样的链接文字出现两次（地支文字无周期规律，不会被最小周期归约拦掉）
		const link = "[[笔记甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥]]";
		const same = `${link}\n\n${link}`;
		expect(findDocDuplicates(same, { ignoreLinks: false }).groups).toHaveLength(1);
		// 默认口径（忽略双链）下不报
		expect(findDocDuplicates(same).groups).toHaveLength(0);
	});
});

describe("findDocDuplicates：跨行片段（加入「待查片段」的前提）", () => {
	it("跨行重复给出 multiLine，并提供最长的单行子串", () => {
		// 两半各自 < 20 字（不会自成一组），拼起来 > 20 字 → 只有跨行这一组
		const l1 = "跨行片段的第一行内容文字";
		const l2 = "跨行片段的第二行内容文字要更长一些";
		const content = `${l1}\n${l2}\n\n${l1}\n${l2}`;
		const r = findDocDuplicates(content);
		expect(r.groups).toHaveLength(1);
		const occ = r.groups[0].occurrences;
		expect(occ).toHaveLength(2);
		expect(occ[0].multiLine).toBe(true);
		expect(occ[0].singleLine).toBe(false);
		expect(occ[0].pickText).toBe(l2);
		expect(occ[0].line).toBe(1);
		expect(occ[0].endLine).toBe(2);
	});

	it("单行重复的 pickText 就是原文", () => {
		const r = findDocDuplicates(`${SENTENCE}\n\n${SENTENCE}`);
		const occ = r.groups[0].occurrences[0];
		expect(occ.singleLine).toBe(true);
		expect(occ.multiLine).toBe(false);
		expect(occ.pickText).toBe(occ.raw);
	});
});

describe("findDocDuplicates：边界与护栏", () => {
	it("空文档 / 纯空白 → reason=empty", () => {
		expect(findDocDuplicates("").reason).toBe("empty");
		expect(findDocDuplicates("   \n\n \t").reason).toBe("empty");
	});

	it("超过 300KB → reason=too-large，且不做判重", () => {
		const big = "甲".repeat(DOC_DUP_MAX_BYTES + 1);
		const r = findDocDuplicates(big);
		expect(r.reason).toBe("too-large");
		expect(r.groups).toHaveLength(0);
	});

	it("没有重复时 reason=no-repeat", () => {
		const content = `${SENTENCE}\n\n另外一段完全不同的内容也不够相似所以不应该被判成重复片段哦。`;
		expect(findDocDuplicates(content).reason).toBe("no-repeat");
	});

	it("两组各自重复 → 两组；maxGroups 限流后标记 truncated", () => {
		const a = "第一组重复内容是一段足够长的中文用来测试组数上限";
		const b = "第二组重复内容是另一段足够长的中文用来测试组数上限";
		const x = "中间夹一段无关的独特内容避免两组连成一片";
		const content = `${a}\n\n${a}\n\n${x}\n\n${b}\n\n${b}`;
		const all = findDocDuplicates(content, { maxGroups: 5 });
		expect(all.groups).toHaveLength(2);
		expect(all.groups[0].normText).not.toBe(all.groups[1].normText);

		const one = findDocDuplicates(content, { maxGroups: 1 });
		expect(one.groups).toHaveLength(1);
		expect(one.truncated).toBe(true);
	});
});

describe("alignByNormalize：并排对照的对齐", () => {
	/** 不变量：两侧分片拼接必须**逐字还原原文**（对齐不能吞字符，否则对照视图会缺字）。 */
	const assertLossless = (left: string, right: string): void => {
		const r = alignByNormalize(left, right);
		expect(r.pieces.map((p) => p.left).join("")).toBe(left);
		expect(r.pieces.map((p) => p.right).join("")).toBe(right);
	};

	it("完全相同（无标点）→ 全 same、零忽略、结论为一致", () => {
		const a = "这是一段用来对照的内容长度足够";
		const r = alignByNormalize(a, a);
		expect(r.normalizedEqual).toBe(true);
		expect(r.ignoredLeft).toBe(0);
		expect(r.ignoredRight).toBe(0);
		expect(r.differences).toBe(0);
		expect(r.pieces.every((p) => p.kind === "same")).toBe(true);
		assertLossless(a, a);
	});

	it("自身对照（带标点）→ 标点被记入**双侧**忽略，仍判一致", () => {
		// 语义澄清：ignored* 统计的是「被归一化丢掉的字符」，两边都写了标点时两边都会计；
		// 这正是对照视图要展示的"判重规则吃掉了什么"，不是"谁比谁多"。
		const a = "第一句，第二句。";
		const r = alignByNormalize(a, a);
		expect(r.normalizedEqual).toBe(true);
		expect(r.ignoredLeft).toBe(2); // ， 。
		expect(r.ignoredRight).toBe(2);
		assertLossless(a, a);
	});

	it("标点 / 空白差异：计入「忽略」，其余仍是 same", () => {
		const left = "归一化对照：你好，世界！";
		const right = "归一化对照 你好 世界";
		const r = alignByNormalize(left, right);
		expect(r.normalizedEqual).toBe(true);
		expect(r.ignoredLeft).toBe(3); // ： ， ！
		expect(r.ignoredRight).toBe(2); // 两个空格
		const sameLeft = r.pieces.filter((p) => p.kind === "same").map((p) => p.left).join("");
		expect(sameLeft).toBe("归一化对照你好世界");
		assertLossless(left, right);
	});

	it("全半角 / 大小写差异：判定为 same，但各自保留原形（对照视图要显示真实写法）", () => {
		const r = alignByNormalize("ＡＢＣ", "abc");
		expect(r.normalizedEqual).toBe(true);
		expect(r.pieces).toHaveLength(1);
		expect(r.pieces[0].kind).toBe("same");
		expect(r.pieces[0].left).toBe("ＡＢＣ");
		expect(r.pieces[0].right).toBe("abc");
	});

	it("换行差异也被忽略（跨行片段判重的依据）", () => {
		const left = "第一行\n第二行";
		const right = "第一行第二行";
		const r = alignByNormalize(left, right);
		expect(r.normalizedEqual).toBe(true);
		expect(r.ignoredLeft).toBe(1);
		expect(r.ignoredRight).toBe(0);
		assertLossless(left, right);
	});

	it("有效字符不同 → 结论为不一致，并给出 diff 片段", () => {
		const r = alignByNormalize("甲乙丙丁", "甲乙丙戊");
		expect(r.normalizedEqual).toBe(false);
		expect(r.differences).toBe(1);
		expect(r.pieces.some((p) => p.kind === "diff")).toBe(true);
		expect(r.pieces.filter((p) => p.kind === "diff")[0]).toMatchObject({
			left: "丁",
			right: "戊",
		});
	});

	it("空串 / 单侧为空：不抛错且仍然无损", () => {
		expect(alignByNormalize("", "")).toMatchObject({ normalizedEqual: true, differences: 0 });
		const r = alignByNormalize("", "abc");
		expect(r.normalizedEqual).toBe(false);
		assertLossless("", "abc");
	});
});

describe("summarizeDocDup", () => {
	it("空结果 → 全 0", () => {
		expect(summarizeDocDup(null)).toEqual({ groups: 0, occurrences: 0, redundantChars: 0 });
	});

	it("统计组数 / 处数 / 疑似冗余字数", () => {
		const r = findDocDuplicates(`${SENTENCE}\n\n${SENTENCE}\n\n${SENTENCE}`);
		const s = summarizeDocDup(r);
		expect(s.groups).toBe(1);
		expect(s.occurrences).toBe(3);
		// 3 处 → 2 处是「多余的备份」
		expect(s.redundantChars).toBe(2 * r.groups[0].chars);
	});
});

describe("英文重复片段的词数门槛（2026-10-28 · 验收 BH-35）", () => {
	it("2–3 个词的常见搭配不再被判重复（用户：两个单词就被判定了）", () => {
		const p = "federated metropolitan government";
		// 两段中文语境完全不同，确保「唯一重复」的只是那串英文（归一化后 30 字符 < 40 下限）
		const doc = [`苹果香蕉大鸭梨。`, p, `今天天气真不错。`, p].join("\n\n");
		expect(findDocDuplicates(doc).groups).toHaveLength(0);
	});

	it("成句的英文重复仍然要报出来（不能一刀切关掉英文判重）", () => {
		const p = "The federated metropolitan government announced a new policy today.";
		const r = findDocDuplicates([p, p].join("\n\n"));
		expect(r.groups.length).toBeGreaterThan(0);
	});
});
