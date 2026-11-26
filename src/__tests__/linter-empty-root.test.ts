/**
 * 排版整理 · 非法 YAML 根节点 `{}` 清理
 * 事故样本：---\n{}\n修改: ...\n创建: ...\n--- → 属性面板整体读不出来。
 */
import { lintText } from "../core/linter";

const MTIME = new Date("2026-11-24T11:18:00").getTime();
const CTIME = new Date("2026-07-24T08:45:00").getTime();

const RULES_OFF = {
	writeModified: false,
	writeCreated: false,
	blankAfterFrontmatter: false,
	blankBeforeHeading: false,
	blankAfterHeading: false,
	collapseBlankLines: false,
	trailingNewline: false,
	trimTrailingSpaces: false,
	collapseSpaces: false,
};

describe("排版整理 · 清理属性块空根节点 {}", () => {
	it("删掉 {}，保留其后已有的修改/创建属性", () => {
		const raw = "---\n{}\n修改: 2026-11-24 11:18\n创建: 2026-07-24 08:45\n---\n正文";
		const r = lintText(raw, MTIME, RULES_OFF, CTIME);
		expect(r.next).toBe("---\n修改: 2026-11-24 11:18\n创建: 2026-07-24 08:45\n---\n正文");
		expect(r.next).not.toContain("{}");
		expect(r.changed).toBe(true);
		expect(r.fixes.join(" ")).toContain("修复属性块空根节点");
	});

	it("只有 {} 时，补写的属性落在合法属性块里", () => {
		const r = lintText(
			"---\n{}\n---\n正文",
			MTIME,
			{ ...RULES_OFF, writeModified: true, propName: "修改", dateFormat: "minute" },
			CTIME,
		);
		expect(r.next).toBe("---\n修改: 2026-11-24 11:18\n---\n正文");
		expect(r.next).not.toContain("{}");
	});

	it("CRLF 行尾原样保留", () => {
		const raw = "---\r\n{}\r\ntitle: A\r\n---\r\n正文";
		const r = lintText(raw, MTIME, RULES_OFF, CTIME);
		expect(r.next).toBe("---\r\ntitle: A\r\n---\r\n正文");
	});

	it("正文里的 {} 不动", () => {
		const raw = "---\ntitle: A\n---\n{}\n正文";
		const r = lintText(raw, MTIME, RULES_OFF, CTIME);
		expect(r.next).toBe(raw);
		expect(r.changed).toBe(false);
	});

	it("清理后再次整理零改动（幂等）", () => {
		const once = lintText("---\n{}\ntitle: A\n---\n正文", MTIME, RULES_OFF, CTIME).next;
		expect(lintText(once, MTIME, RULES_OFF, CTIME).changed).toBe(false);
	});
});
