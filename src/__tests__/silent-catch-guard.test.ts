/**
 * 空 catch 护栏（2026-11-16）
 *
 * 本插件原有 216 处空吞异常，日志面板里查不到任何痕迹 —— 用户报"某个视图是空的"时
 * 只能从头猜。现在统一改成 `swallow(tag, e)`（console + 日志面板，同站点 60s 限流）。
 * 这条测试防止以后再长出空 catch。
 *
 * 注释里举例写的 `catch {}` 不算违规（先算注释区间再跳过）。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { swallow, __resetSwallowThrottle } from "../core/swallow";

const SRC = path.join(__dirname, "..");

function walk(dir: string, acc: string[] = []): string[] {
	for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
		if (ent.isDirectory()) {
			if (ent.name === "node_modules" || ent.name === "__tests__") continue;
			walk(path.join(dir, ent.name), acc);
		} else if (/\.(ts|tsx)$/.test(ent.name)) {
			acc.push(path.join(dir, ent.name));
		}
	}
	return acc;
}

describe("阶段 0 加固：静默失败必须有痕", () => {
	it("全仓不再有空 catch", () => {
		const offenders: string[] = [];
		for (const abs of walk(SRC)) {
			const src = fs.readFileSync(abs, "utf8");
			const ranges: Array<[number, number]> = [];
			for (const re of [/\/\*[\s\S]*?\*\//g, /\/\/[^\n]*/g]) {
				let c: RegExpExecArray | null;
				while ((c = re.exec(src)) !== null) ranges.push([c.index, c.index + c[0].length]);
			}
			const g = /catch\s*(?:\([^)]*\))?\s*\{([^{}]*)\}/g;
			let m: RegExpExecArray | null;
			while ((m = g.exec(src)) !== null) {
				if (ranges.some(([a, b]) => m!.index >= a && m!.index < b)) continue;
				const body = m[1].replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "").trim();
				if (body === "") {
					offenders.push(`${path.relative(SRC, abs)}:${src.slice(0, m.index).split("\n").length}`);
				}
			}
		}
		expect(offenders).toEqual([]);
	});

	it("swallow 对任何形态的异常都不外抛", () => {
		__resetSwallowThrottle();
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		expect(() => swallow("test:error", new Error("boom"))).not.toThrow();
		expect(() => swallow("test:string", "plain")).not.toThrow();
		expect(() => swallow("test:undefined", undefined)).not.toThrow();
		expect(() => swallow("test:circular", circular)).not.toThrow();
	});

	it("日志服务自身不 import swallow（防自我递归）", () => {
		const log = fs.readFileSync(path.join(SRC, "core", "log.ts"), "utf8");
		expect(log.includes("from './swallow'")).toBe(false);
	});
});
