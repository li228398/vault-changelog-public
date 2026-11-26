/**
 * @jest-environment jsdom
 */

/**
 * 批量操作撤销栈契约
 * 背景：原先只存一条记录、撤销后即清空 → 一次删多个标签只能救回最后一批。
 * 现在改为栈：**连按撤销**可逐批往回退，且 lastBulkRecord 始终指向栈顶（旧调用点不受影响）。
 */

import { polyfillDom } from "./_sim-dom";
import VaultChangelog from "../main";
import type { BulkUndoRecord } from "../commands/bulk-props";

polyfillDom();

const rec = (id: number): BulkUndoRecord => ({
	id,
	label: `L${id}`,
	at: 0,
	snapshots: [],
	fileCount: 0,
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const req = (id: number): any => ({ files: [], kind: "tag", tag: `t${id}` });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makePlugin(depth: unknown): any {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const p = Object.create(VaultChangelog.prototype) as any;
	p.settings = { bulkUndoDepth: depth };
	p.bulkUndoStack = [];
	p.lastBulkRecord = null;
	p.lastBulkReq = null;
	return p;
}

describe("批量操作撤销栈", () => {
	it("连续 3 次操作后可连续撤销 3 次（先近后远）", () => {
		const p = makePlugin(5);
		p.pushBulkUndo(rec(1), req(1));
		p.pushBulkUndo(rec(2), req(2));
		p.pushBulkUndo(rec(3), req(3));
		expect(p.bulkUndoStack.length).toBe(3);
		expect(p.popBulkUndo().record.id).toBe(3);
		expect(p.popBulkUndo().record.id).toBe(2);
		expect(p.popBulkUndo().record.id).toBe(1);
		expect(p.popBulkUndo()).toBeNull();
	});

	it("超过栈深时挤掉最旧的一批（depth=3，压 4 批后剩 2/3/4）", () => {
		const p = makePlugin(3);
		for (let i = 1; i <= 4; i++) p.pushBulkUndo(rec(i), req(i));
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		expect(p.bulkUndoStack.map((e: any) => e.record.id)).toEqual([2, 3, 4]);
	});

	it("lastBulkRecord 始终指向栈顶；出栈后同步（旧调用点不受影响）", () => {
		const p = makePlugin(5);
		p.pushBulkUndo(rec(1), req(1));
		p.pushBulkUndo(rec(2), req(2));
		expect(p.lastBulkRecord.id).toBe(2);
		p.popBulkUndo();
		expect(p.lastBulkRecord.id).toBe(1);
		p.popBulkUndo();
		expect(p.lastBulkRecord).toBeNull();
	});

	it("栈深非法值收敛到 1–10（缺省 5）", () => {
		expect(makePlugin(0).bulkUndoDepth()).toBe(1);
		expect(makePlugin(999).bulkUndoDepth()).toBe(10);
		expect(makePlugin(undefined).bulkUndoDepth()).toBe(5);
		expect(makePlugin(5).bulkUndoDepth()).toBe(5);
	});
});
