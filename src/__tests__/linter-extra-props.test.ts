/**
 * 排版整理 · 补充自定义属性（纯函数契约）
 * ------------------------------------------------------------------
 * 默认策略：**只补缺失、不覆盖已有**；值允许为空串（写成 `键:` 占位，供之后手填）。
 * 用例里把其它规则全部关掉，只留 extraProps，避免结构规则干扰断言。
 */
import { lintText, setModifiedProp, type LintExtraProp } from "../core/linter";

const MTIME = new Date("2026-10-10T09:00:00").getTime();

/** 只启用 extraProps，其余规则一律关。 */
const RULES_OFF = {
	writeModified: false,
	blankAfterFrontmatter: false,
	blankBeforeHeading: false,
	blankAfterHeading: false,
	collapseBlankLines: false,
	trailingNewline: false,
	trimTrailingSpaces: false,
	collapseSpaces: false,
};

const run = (raw: string, extra: LintExtraProp[]) =>
	lintText(raw, MTIME, { ...RULES_OFF, extraProps: extra });

const prop = (key: string, value: string, overwrite = false): LintExtraProp => ({
	key,
	value,
	overwrite,
});

describe("排版整理 · 补充自定义属性", () => {
	it("缺失时补上，并记入 fixes", () => {
		const r = run("---\ntitle: A\n---\n正文", [prop("阅读状态", "未读")]);
		expect(r.next).toContain("阅读状态: 未读");
		expect(r.fixes.join(" ")).toContain("补充属性 阅读状态");
	});

	it("空值写成 `键:`（占位，供之后手填）", () => {
		const r = run("---\ntitle: A\n---\n正文", [prop("阅读状态", "")]);
		expect(r.next).toContain("阅读状态:");
		expect(r.next).not.toContain("阅读状态: ");
	});

	it("默认不覆盖已有值（幂等：无改动）", () => {
		const r = run("---\n阅读状态: 已读\n---\n正文", [prop("阅读状态", "未读")]);
		expect(r.next).toContain("阅读状态: 已读");
		expect(r.next).not.toContain("未读");
		expect(r.changed).toBe(false);
	});

	it("overwrite=true 时覆盖已有值", () => {
		const r = run("---\n阅读状态: 已读\n---\n正文", [prop("阅读状态", "在读", true)]);
		expect(r.next).toContain("阅读状态: 在读");
		expect(r.next).not.toContain("已读");
	});

	it("整篇没有属性块 → 在最前面新建一块", () => {
		const r = run("正文", [prop("阅读状态", "未读")]);
		expect(r.next.startsWith("---")).toBe(true);
		expect(r.next).toContain("阅读状态: 未读");
	});

	it("多条属性一次补齐", () => {
		const r = run("---\ntitle: A\n---\n正文", [prop("阅读状态", ""), prop("评分", "4")]);
		expect(r.next).toContain("阅读状态:");
		expect(r.next).toContain("评分: 4");
	});

	it("空键名 / 纯空白键名被忽略", () => {
		expect(run("---\ntitle: A\n---\n正文", [prop("  ", "x")]).changed).toBe(false);
	});

	it("幂等：补过之后第二遍零改动", () => {
		const once = run("---\ntitle: A\n---\n正文", [prop("阅读状态", "未读")]).next;
		expect(run(once, [prop("阅读状态", "未读")]).changed).toBe(false);
	});

	it("setModifiedProp：空值 append 为 `键:`", () => {
		const out = setModifiedProp("---\ntitle: A\n---\n正文", "阅读状态", "");
		expect(out).toContain("阅读状态:\n---");
	});
});

describe("排版整理 · 写入创建时间属性（created）", () => {
	const CTIME = new Date("2026-01-02T08:30:00").getTime();
	const base = { ...RULES_OFF, writeModified: false, writeCreated: true, createdPropName: "created" };

	it("缺失时补上 created（取自 ctime）", () => {
		const r = lintText("---\ntitle: A\n---\n正文", MTIME, base, CTIME);
		expect(r.next).toContain("created:");
		expect(r.next).toContain("2026-01-02 08:30");
		expect(r.fixes.join(" ")).toContain("写入属性 created");
	});

	it("已有 created 不覆盖（幂等）", () => {
		const raw = "---\ntitle: A\ncreated: 2020-05-05 05:05\n---\n正文";
		const r = lintText(raw, MTIME, base, CTIME);
		expect(r.next).toContain("created: 2020-05-05 05:05");
		expect(r.next).not.toContain("2026-01-02 08:30");
		expect(r.changed).toBe(false);
	});

	it("writeCreated 关闭时不写 created", () => {
		const r = lintText("---\ntitle: A\n---\n正文", MTIME, { ...base, writeCreated: false }, CTIME);
		expect(r.next).not.toContain("created:");
	});

	it("ctime 缺失（移动端 null）时静默跳过，不报错", () => {
		const r = lintText("---\ntitle: A\n---\n正文", MTIME, base, null);
		expect(r.next).not.toContain("created:");
	});
});
