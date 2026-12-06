import * as fs from "fs";
import * as path from "path";
import {
	HUB_CACHE_WARN_MB,
	buildHealthRows,
	buildQuickActions,
	buildTrendRows,
	trendDelta,
} from "../core/hub-stats";

const viewSrc = fs.readFileSync(path.join(__dirname, "..", "ui", "hub-overview.ts"), "utf8");
const css = fs.readFileSync(path.join(__dirname, "..", "..", "styles.css"), "utf8");

describe("VC-R2-B 插件健康条", () => {
	it("三插件恒出三行；未安装显示未安装且不抛错，数字为空", () => {
		const rows = buildHealthRows({
			vault: { lastScan: "2026-11-26 14:00", cacheBytes: 1024 * 1024 },
			outline: { installed: false, lastScan: "—" },
			highlight: { installed: false, lastScan: "—" },
		});
		expect(rows).toHaveLength(3);
		expect(rows.map((r) => r.id)).toEqual(["vault", "outline", "highlight"]);
		expect(rows[1].installed).toBe(false);
		expect(rows[1].lastScan).toBe("未安装");
		expect(rows[1].cacheMb).toBeNull();
		expect(rows[1].abnormal).toBe(false);
		expect(rows[2].lastScan).toBe("未安装");
	});

	it("缓存体积换算 MB 并保留 1 位；超阈值才 abnormal，取不到不算异常", () => {
		const rows = buildHealthRows({
			vault: { lastScan: "x", cacheBytes: 81.8 * 1024 * 1024 },
			outline: { installed: true, lastScan: "y" },
			highlight: { installed: true, lastScan: "z" },
		});
		expect(rows[0].cacheMb).toBe(81.8);
		expect(rows[0].abnormal).toBe(true);
		expect(HUB_CACHE_WARN_MB).toBe(50);
		const normal = buildHealthRows({
			vault: { lastScan: "x", cacheBytes: 2 * 1024 * 1024 },
			outline: { installed: true, lastScan: "y" },
			highlight: { installed: true, lastScan: "z" },
		});
		expect(normal[0].abnormal).toBe(false);
		const unknown = buildHealthRows({
			vault: { lastScan: "x", cacheBytes: null },
			outline: { installed: true, lastScan: "y" },
			highlight: { installed: true, lastScan: "z" },
		});
		expect(unknown[0].cacheMb).toBeNull();
		expect(unknown[0].abnormal).toBe(false);
	});
});

describe("VC-R2-B 趋势对比", () => {
	it("方向 + 百分比：涨/跌/持平/上周为 0 四种形态", () => {
		expect(trendDelta(25, 20)).toEqual({ dir: "up", pct: 25, text: "+25%" });
		expect(trendDelta(9, 10)).toEqual({ dir: "down", pct: -10, text: "-10%" });
		expect(trendDelta(10, 10)).toEqual({ dir: "flat", pct: 0, text: "持平" });
		expect(trendDelta(3, 0)).toEqual({ dir: "up", pct: null, text: "上周为 0" });
		expect(trendDelta(0, 0)).toEqual({ dir: "flat", pct: 0, text: "持平" });
	});

	it("三行趋势；无数据显示 — 而不是 0；不含图表容器", () => {
		const rows = buildTrendRows({ files: [12, 8], excerpts: null, done: null });
		expect(rows).toHaveLength(3);
		expect(rows.map((r) => r.key)).toEqual(["files", "excerpts", "done"]);
		expect(rows[0].delta.text).toBe("+50%");
		expect(rows[1].thisWeek).toBeNull();
		expect(rows[1].delta.text).toBe("—");
		expect(rows[2].delta.text).toBe("—");
		expect(viewSrc).not.toContain("vc-hub-trend-chart");
		expect(css).not.toMatch(/\.vc-hub-trend-chart/);
	});
});

describe("VC-R2-B 一键动作", () => {
	it("恰好三颗，命令 id 为现成注册项（VC-R5：export 走真导出命令）", () => {
		const acts = buildQuickActions();
		expect(acts.map((a) => a.kind)).toEqual(["review", "inbox", "export"]);
		expect(acts.map((a) => a.command)).toEqual([
			"obsidian-highlight-blocks:memory-eco-open",
			"vault-changelog:open-capture-inbox",
			"vault-changelog:export-incremental-staging",
		]);
	});

	it("VC-R5：高亮块未安装时 review 标为不可用并给去安装回调", () => {
		const acts = buildQuickActions({ highlightInstalled: false });
		expect(acts[0].available).toBe(false);
		expect(acts[0].installFallback).toBe(true);
		expect(acts[1].available).toBeUndefined();
	});

	it("UI 源码：健康条未安装分支、去安装与去清缓存两颗入口齐备", () => {
		expect(viewSrc).toContain("buildHealthRows({");
		expect(viewSrc).toContain('text: "去安装"');
		expect(viewSrc).toContain('text: "去清缓存"');
		expect(viewSrc).toContain("buildTrendRows({ files: trendFiles, excerpts: null, done: null })");
		expect(viewSrc).toContain("buildQuickActions({ highlightInstalled: lane.highlight.installed })");
		expect(viewSrc).toContain("is-unavailable");
		expect(viewSrc).toContain("community-plugins");
	});

	it("CSS 护栏：异常色只上描边、卡片仍主题底，三块都有样式", () => {
		expect(css).toMatch(/\.vc-hub-health-grid\s*\{[^}]*\}/);
		expect(css).toMatch(/\.vc-hub-trend-grid\s*\{[^}]*\}/);
		expect(css).toMatch(/\.vc-hub-quick-grid\s*\{[^}]*\}/);
		const abnormal = css.match(/\.vc-hub-health-row\.is-abnormal\s*\{[^}]*\}/)?.[0] ?? "";
		expect(abnormal).toContain("border-color: var(--text-warning)");
		expect(abnormal).not.toContain("background:");
		for (const dir of ["up", "down", "flat"]) {
			expect(css).toMatch(new RegExp(`\\.vc-hub-trend-d\\.is-${dir}\\s*\\{[^}]*color:`));
		}
	});
});
