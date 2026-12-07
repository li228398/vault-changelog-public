/**
 * @jest-environment node
 */

/**
 * 诊断包（core/diagnostics.ts）契约。
 *
 * 这段文本是要被用户**贴给外人/贴到论坛**的，所以三条比"好不好看"更要紧：
 * ① 设置里的密钥必须打码；② 路径里的用户名必须折掉；③ 绝不带截图 base64 与正文。
 */

import {
	buildDiagnosticsReport,
	humanBytes,
	redactSettings,
	trimPathInText,
	type DiagnosticsInput,
} from "../core/diagnostics";

const base = (over: Partial<DiagnosticsInput> = {}): DiagnosticsInput => ({
	env: {
		pluginId: "vault-changelog",
		pluginVersion: "2026.12.07",
		obsidianVersion: "1.9.14",
		platform: "windows / 桌面端",
		isMobile: false,
		vaultName: "我的笔记库",
	},
	scale: { markdownFiles: 1200, folders: 80, totalBytes: 1024 * 1024 * 250 },
	settings: { autoSnapshot: true, maxVersions: 20, deepIndexDepth: 3 },
	errors: [],
	now: "2026/12/7 13:00:00",
	...over,
});

describe("诊断包", () => {
	it("设置脱敏：key/token/secret 打码，长值截断，对象转 JSON", () => {
		const rows = redactSettings({
			apiKey: "sk-live-1234567890",
			authToken: "abcdef",
			normal: "普通值",
			long: "x".repeat(400),
			nested: { a: 1 },
			secretPath: "C:/x",
		});
		const map = new Map(rows);
		expect(map.get("apiKey")).toBe("***");
		expect(map.get("authToken")).toBe("***");
		expect(map.get("secretPath")).toBe("***");
		expect(map.get("normal")).toBe("普通值");
		expect((map.get("long") ?? "").length).toBe(161); // 160 + 省略号
		expect(map.get("long")?.endsWith("…")).toBe(true);
		expect(map.get("nested")).toBe('{"a":1}');
	});

	it("路径折叠：库名之前的绝对路径折成 …/，Windows 盘符路径保留末段", () => {
		expect(trimPathInText("读取失败 C:\\Users\\张三\\Documents\\我的笔记库\\a\\b.md 打不开", "我的笔记库")).toContain(
			"…/我的笔记库\\a\\b.md",
		);
		expect(trimPathInText("cached C:\\Users\\张三\\AppData\\x.cache 失败", "")).toContain("…/x.cache");
		// 不含路径的原文不动
		expect(trimPathInText("普通错误：索引为空", "")).toBe("普通错误：索引为空");
	});

	it("报告包含环境/规模/设置/错误四段，且不含 base64 截图", () => {
		const md = buildDiagnosticsReport(
			base({
				errors: [
					{
						id: "e1",
						timestamp: "2026/12/7 12:00:00",
						level: "error",
						message: "构建索引失败",
						detail:
							"TypeError: x\n    at a()\n    at b()\ndata:image/png;base64,AAAABBBBCCCC\ntail",
					},
				],
			}),
		);
		expect(md).toContain("## 环境");
		expect(md).toContain("## 规模");
		expect(md).toContain("## 设置（脱敏，共 3 项）");
		expect(md).toContain("## 最近错误（1 / 1 条，新→旧）");
		expect(md).toContain("vault-changelog @ 2026.12.07");
		expect(md).toContain("Markdown 文件：1200");
		// 三位数以上取整（250.0 MB 这种"伪精度"没有意义）
		expect(md).toContain("250 MB");
		expect(md).not.toContain("data:image");
		expect(md).toContain("[截图已省略]");
	});

	it("错误详情最多 12 行，超出给省略说明；错误按新→旧", () => {
		const detail = Array.from({ length: 20 }, (_, i) => `行 ${i}`).join("\n");
		const md = buildDiagnosticsReport(
			base({
				errors: [
					{ id: "old", timestamp: "旧", level: "warn", message: "旧问题", detail },
					{ id: "new", timestamp: "新", level: "error", message: "新问题" },
				],
			}),
		);
		expect(md).toContain("…（还有 8 行）");
		// 新→旧：新问题在旧问题之前
		expect(md.indexOf("新问题")).toBeLessThan(md.indexOf("旧问题"));
		// 第 13 行不出现
		expect(md).not.toContain("行 12");
	});

	it("没有错误时给明确空态，不留空段", () => {
		const md = buildDiagnosticsReport(base());
		expect(md).toContain("（没有记录到错误）");
		expect(md).toContain("不含笔记正文");
	});

	it("体量格式化：B / KB / MB / GB 与一位小数", () => {
		expect(humanBytes(0)).toBe("0 B");
		expect(humanBytes(999)).toBe("999 B");
		expect(humanBytes(2048)).toBe("2.0 KB");
		expect(humanBytes(1024 * 1024 * 3)).toBe("3.0 MB");
		expect(humanBytes(1024 * 1024 * 1024 * 2)).toBe("2.0 GB");
	});
});
