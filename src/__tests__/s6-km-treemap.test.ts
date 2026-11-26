/**
 * S6 · 知识地图矩形树图护栏（2026-10-29，BH-40）
 *
 * 三个曾真实发生的病：
 *  ① `squarifyItems` 两处算错分母 → 8 个领域只铺满到 right 80.6% / bottom 84.4%、
 *     实际覆盖面积仅 81%，右下角一整片看不见的空白（用户观感：「矩形树图没铺满」）。
 *  ② 补上分母后仍有空洞：行**沿短边铺满**，铺排方向不能再乘一次 rowPct。
 *  ③ 两层嵌套 + 手机 240px 时最末一层方块只有二十几像素见方，硬塞两行文字 →
 *     竖排单字 / 半截字。改由 `kmTileDensity()` 按实测像素降档（只留色块 / 只名称）。
 */
import * as fs from "fs";
import * as path from "path";
import { squarifyItems } from "../ui/treemap";
import { kmTileDensity } from "../ui/km-treemap";

const CSS = fs.readFileSync(path.join(__dirname, "../styles.css"), "utf8");
const KM_SRC = fs.readFileSync(path.join(__dirname, "../ui/km-treemap.ts"), "utf8");

interface N {
	n: number;
}

const cases: Array<[string, number[]]> = [
	["8 个领域（真库形状）", [46, 38, 27, 18, 12, 8, 5, 6]],
	["6 个关键词", [18, 14, 11, 8, 3, 2]],
	["4 个关键词", [12, 9, 4, 2]],
	["2 个节点", [3, 2]],
	["1 个节点", [7]],
];

const layout = (sizes: number[]) =>
	squarifyItems(
		sizes.map((n) => ({ n })),
		{ x: 0, y: 0, w: 100, h: 100 },
		(x: N) => x.n,
	);

describe("squarifyItems：必须铺满且不重叠", () => {
	for (const [name, sizes] of cases) {
		it(`${name} 铺满到 100×100`, () => {
			const out = layout(sizes);
			const right = Math.max(...out.map((o) => o.rect.x + o.rect.w));
			const bottom = Math.max(...out.map((o) => o.rect.y + o.rect.h));
			expect(right).toBeCloseTo(100, 1);
			expect(bottom).toBeCloseTo(100, 1);
		});

		it(`${name} 覆盖面积 = 10000（无空洞、无重叠）`, () => {
			const out = layout(sizes);
			const area = out.reduce((s, o) => s + o.rect.w * o.rect.h, 0);
			expect(area).toBeCloseTo(10000, 0);
		});

		it(`${name} 面积仍与权重成正比`, () => {
			const out = layout(sizes);
			const total = sizes.reduce((s, n) => s + n, 0);
			for (const o of out) {
				const expectPct = (o.node.n / total) * 10000;
				expect(Math.abs(o.rect.w * o.rect.h - expectPct)).toBeLessThan(1);
			}
		});
	}

	it("每块都不落进别人的矩形里（逐对检查）", () => {
		const out = layout([46, 38, 27, 18, 12, 8, 5, 6]);
		for (let i = 0; i < out.length; i++) {
			for (let j = i + 1; j < out.length; j++) {
				const a = out[i].rect;
				const b = out[j].rect;
				const overlapW = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
				const overlapH = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
				expect(overlapW > 0.01 && overlapH > 0.01).toBe(false);
			}
		}
	});

	it("空数组 / 全零权重不炸", () => {
		expect(layout([])).toEqual([]);
		const zeros = squarifyItems(
			[{ n: 0 }, { n: 0 }],
			{ x: 0, y: 0, w: 100, h: 100 },
			(x: N) => x.n,
		);
		expect(zeros.length).toBe(2);
	});
});

describe("kmTileDensity：按像素尺寸降档", () => {
	it("关键词块：极小 → 0（只留色块）", () => {
		expect(kmTileDensity("kw", 24, 14)).toBe(0);
		expect(kmTileDensity("kw", 60, 12)).toBe(0);
	});

	it("关键词块：只放得下一行 → 1（只名称）", () => {
		expect(kmTileDensity("kw", 60, 20)).toBe(1);
		expect(kmTileDensity("kw", 40, 60)).toBe(1);
	});

	it("关键词块：够大 → 2（名称 + 数值）", () => {
		expect(kmTileDensity("kw", 80, 44)).toBe(2);
	});

	it("领域块阈值比关键词块宽松（它只有一行头）", () => {
		expect(kmTileDensity("domain", 40, 18)).toBe(0);
		expect(kmTileDensity("domain", 50, 22)).toBe(1);
		expect(kmTileDensity("domain", 120, 60)).toBe(2);
	});

	it("量不到尺寸（0）时按完整信息处理，不误删文字", () => {
		expect(kmTileDensity("kw", 0, 0)).toBe(2);
		expect(kmTileDensity("domain", 0, 40)).toBe(2);
	});
});

describe("样式护栏：降档规则与高度", () => {
	it("三档隐藏规则都在 CSS 里（不能靠 TS 内联，内联会压过 class）", () => {
		expect(CSS).toContain(".vc-km-tm-kw.is-d1 .vc-km-tm-kw-n");
		expect(CSS).toContain(".vc-km-tm-kw.is-d0 .vc-km-tm-kw-name");
		expect(CSS).toContain(".vc-km-tm-domain.is-d1 .vc-km-tm-domain-n");
		expect(CSS).toContain(".vc-km-tm-domain.is-d0 .vc-km-tm-domain-head");
	});

	it("关键词名称/数值的内距已从 TS 内联搬到 CSS", () => {
		expect(KM_SRC).not.toMatch(/\.style\.margin/);
		expect(CSS).toMatch(/\.vc-km-tm-kw-name \{[^}]*margin:/);
	});

	it("树图高度：桌面 360 / 手机 300（320/240 时最末一层放不下文字）", () => {
		expect(CSS).toMatch(/\.vc-km-tm-body \{[^}]*height: 360px/);
		expect(CSS).toMatch(/@media \(max-width: 640px\) \{\s*\.vc-km-tm-body \{[^}]*height: 300px/);
	});

	it("合并块（其他 N 个）有形状区分，不只是降透明度", () => {
		expect(CSS).toMatch(/\.vc-km-tm-kw\.is-merged \{[^}]*box-shadow: inset/);
	});
});
