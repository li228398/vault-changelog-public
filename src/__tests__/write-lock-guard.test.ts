/**
 * 写锁护栏（2026-11-16）
 *
 * 规则：凡是改用户正文的 `vault.process(...)`，都必须在 `withFileWriteLock(file.path, …)` 里。
 *
 * 为什么：`vault.process` 只保证"读和写之间不被 Obsidian 插队"，它**不能**解决本插件内部
 * 两个入口同时改同一篇（勾选待办连点、跨文档引用化、合并重复块、同步基准等）造成的交错覆盖。
 * 这类 bug 极难复现，只能靠规矩 + 断言拦住。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { withFileWriteLock, __lockQueueSize } from "../core/fileLock";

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

describe("写锁：改正文必须串行", () => {
	it("全仓每个 vault.process 都在 withFileWriteLock 内", () => {
		const offenders: string[] = [];
		for (const abs of walk(SRC)) {
			const src = fs.readFileSync(abs, "utf8");
			const re = /vault\.process\s*\(/g;
			let m: RegExpExecArray | null;
			while ((m = re.exec(src)) !== null) {
				const before = src.slice(Math.max(0, m.index - 300), m.index);
				if (!before.includes("withFileWriteLock")) {
					offenders.push(`${path.relative(SRC, abs)}:${src.slice(0, m.index).split("\n").length}`);
				}
			}
		}
		expect(offenders).toEqual([]);
	});

	it("同一路径严格串行，不同路径可并行", async () => {
		const order: string[] = [];
		const job = (tag: string, wait: number) => () =>
			withFileWriteLock("/tmp/a.md", async () => {
				order.push(`${tag}:in`);
				await new Promise((r) => setTimeout(r, wait));
				order.push(`${tag}:out`);
			});
		await Promise.all([job("A", 25)(), job("B", 1)()]);
		expect(order).toEqual(["A:in", "A:out", "B:in", "B:out"]);

		const parallel: string[] = [];
		await Promise.all([
			withFileWriteLock("/tmp/x.md", async () => {
				await new Promise((r) => setTimeout(r, 15));
				parallel.push("x");
			}),
			withFileWriteLock("/tmp/y.md", async () => {
				parallel.push("y");
			}),
		]);
		expect(parallel).toEqual(["y", "x"]);
	});

	it("队列不会无限累积：跑完即回收", async () => {
		await withFileWriteLock("/tmp/cleanup.md", async () => {
			/* 空跑 */
		});
		await new Promise((r) => setTimeout(r, 0));
		expect(__lockQueueSize()).toBe(0);
	});

	it("前一个任务抛错不会卡死队列", async () => {
		const err = withFileWriteLock("/tmp/err.md", async () => {
			throw new Error("boom");
		});
		await expect(err).rejects.toThrow("boom");
		const ok = await withFileWriteLock("/tmp/err.md", async () => "next");
		expect(ok).toBe("next");
	});
});
