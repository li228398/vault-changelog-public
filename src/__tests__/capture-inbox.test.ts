// 捕获箱内核单测：覆盖日期命名、年份目录、同日多文件「绝不覆盖」、标题清洗与设置兜底。
import {
	captureNameStem,
	captureYearFolder,
	pickCaptureName,
	sanitizeSuffix,
	normCaptureRoot,
	isUnderCaptureRoot,
	ensureCaptureSettings,
	DEFAULT_CAPTURE_SETTINGS,
} from "../capture-inbox";

describe("捕获箱 · 日期命名与年份目录", () => {
	const d = new Date(2026, 8, 26); // 2026-09-26

	it("YYMMDD → 260926", () => {
		expect(captureNameStem(d, "YYMMDD")).toBe("260926");
	});

	it("YYYYMMDD → 20260926", () => {
		expect(captureNameStem(d, "YYYYMMDD")).toBe("20260926");
	});

	it("月份与日期补零（1 月 5 日 → 260105）", () => {
		expect(captureNameStem(new Date(2026, 0, 5), "YYMMDD")).toBe("260105");
	});

	it("年份目录 = 收件箱/2026", () => {
		expect(captureYearFolder("收件箱", d)).toBe("收件箱/2026");
	});

	it("根目录去首尾斜杠，空值回落默认值", () => {
		expect(normCaptureRoot("/收件箱/")).toBe("收件箱");
		expect(normCaptureRoot("   ")).toBe(DEFAULT_CAPTURE_SETTINGS.root);
	});
});

describe("捕获箱 · pickCaptureName", () => {
	it("无冲突时直接用日期名", () => {
		expect(
			pickCaptureName({
				stem: "260926",
				policy: "seq",
				hhmm: "1430",
				existing: new Set(),
			}),
		).toBe("260926.md");
	});

	it("seq：冲突顺延 -2 / -3，不覆盖已有", () => {
		expect(
			pickCaptureName({
				stem: "260926",
				policy: "seq",
				hhmm: "1430",
				existing: new Set(["260926.md"]),
			}),
		).toBe("260926-2.md");
		expect(
			pickCaptureName({
				stem: "260926",
				policy: "seq",
				hhmm: "1430",
				existing: new Set(["260926.md", "260926-2.md"]),
			}),
		).toBe("260926-3.md");
	});

	it("带标题后缀：260926-会议纪要.md", () => {
		expect(
			pickCaptureName({
				stem: "260926",
				suffix: "会议纪要",
				policy: "seq",
				hhmm: "1430",
				existing: new Set(),
			}),
		).toBe("260926-会议纪要.md");
	});

	it("time 策略：冲突时落到时分，而非覆盖", () => {
		expect(
			pickCaptureName({
				stem: "260926",
				policy: "time",
				hhmm: "1430",
				existing: new Set(["260926.md"]),
			}),
		).toBe("260926-1430.md");
	});

	it("time 策略：时分也冲突则退回序号", () => {
		expect(
			pickCaptureName({
				stem: "260926",
				policy: "time",
				hhmm: "1430",
				existing: new Set(["260926.md", "260926-1430.md"]),
			}),
		).toBe("260926-2.md");
	});
});

describe("捕获箱 · 标题清洗", () => {
	it("去掉 Windows / Obsidian 非法字符", () => {
		expect(sanitizeSuffix('周报/复盘:Q3?"<>|#^[]')).toBe("周报复盘Q3");
	});
	it("空 / 纯符号后缀返回空串（退化成纯日期名）", () => {
		expect(sanitizeSuffix("  ")).toBe("");
		expect(sanitizeSuffix(undefined as unknown as string)).toBe("");
	});
});

describe("捕获箱 · 路径归属", () => {
	it("识别根目录之下的任意深度", () => {
		expect(isUnderCaptureRoot("收件箱/2026/260926.md", "收件箱")).toBe(true);
		expect(isUnderCaptureRoot("收件箱/260926.md", "收件箱")).toBe(true);
	});
	it("不误伤同名前缀与箱外路径", () => {
		expect(isUnderCaptureRoot("收件箱备份/260926.md", "收件箱")).toBe(false);
		expect(isUnderCaptureRoot("归档/260926.md", "收件箱")).toBe(false);
	});
});

describe("捕获箱 · 设置兜底", () => {
	it("老 data.json 缺 capture 字段时补齐默认值", () => {
		const s: { capture?: unknown } = {};
		const c = ensureCaptureSettings(s as never);
		expect(c.root).toBe("收件箱");
		expect(c.dateStyle).toBe("YYMMDD");
		expect(c.sameDayPolicy).toBe("seq");
		expect(c.dismissed).toEqual([]);
	});
	it("残缺字段回落默认，合法值保留", () => {
		const s = { capture: { root: "", dateStyle: "nope", dismissed: null } };
		const c = ensureCaptureSettings(s as never);
		expect(c.root).toBe("收件箱");
		expect(c.dateStyle).toBe("YYMMDD");
		expect(c.dismissed).toEqual([]);

		const ok = ensureCaptureSettings({
			capture: { root: "Inbox", dateStyle: "YYYYMMDD", sameDayPolicy: "time" },
		} as never);
		expect(ok.root).toBe("Inbox");
		expect(ok.dateStyle).toBe("YYYYMMDD");
		expect(ok.sameDayPolicy).toBe("time");
	});
});
