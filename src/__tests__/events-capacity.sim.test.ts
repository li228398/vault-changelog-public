import { EventsStore, buildPathEventMap, type ChangelogEvent } from "../events";

/** EventsStore 用到的 adapter 子集：exists / read / write / mkdir / stat（照 outline-capture.test.ts）。 */
function memAdapter() {
  const files = new Map<string, string>();
  return {
    files,
    exists: async (p: string) => files.has(p),
    read: async (p: string) => files.get(p) ?? "",
    write: async (p: string, d: string) => {
      files.set(p, d);
    },
    mkdir: async () => {},
    stat: async (p: string) => {
      const body = files.get(p);
      if (body === undefined) return null;
      return { mtime: body.length + 1, size: body.length, ctime: 0, type: "file" };
    },
  };
}

/**
 * 锁死「容量裁剪静默清掉已确认/手动事件」这条跨模块回归：
 * 多个生产者写 events.add，多个视图读 load()/buildPathEventMap()。一旦 add() 的容量裁剪
 * 回归（忘记排除 confirmed/manual），「确认后保留」的重组闭环会被静默裁掉、各视图徽标失真。
 * 这里断言受保护事件永不被裁、纯 pending 正常裁剪、落盘与消费方映射一致。
 */
describe("EventsStore 容量裁剪不变量（2026-10-26 跨模块回归）", () => {
  it("maxEvents 超限时只裁最旧 pending，confirmed/manual 永留", async () => {
    const adapter = memAdapter();
    const store = new EventsStore(adapter as any, ".repo-dashboard", 5);

    // 2 条受保护事件：手动标记 + 自动已确认（重组闭环 #8）
    await store.add({
      id: "c1", date: "2026-10-22", paths: ["A.md"], type: "custom",
      source: "manual", status: "confirmed", createdAt: 1,
    } as ChangelogEvent);
    await store.add({
      id: "c2", date: "2026-10-22", paths: ["B.md"], type: "reorg",
      source: "auto", status: "confirmed", createdAt: 2,
    } as ChangelogEvent);

    // 10 条自动疑似 pending（createdAt 递增，最旧先裁）
    for (let i = 0; i < 10; i++) {
      await store.add({
        id: "p" + i, date: "2026-10-22", paths: ["P" + i + ".md"], type: "edit",
        source: "auto", status: "pending", createdAt: 100 + i,
      } as ChangelogEvent);
    }

    const all = await store.load();
    // 总数裁到 maxEvents=5：2 受保护 + 3 最新 pending
    expect(all.length).toBe(5);

    // 受保护两条一条不少（闭环不被静默破坏）
    expect(all.find((e) => e.id === "c1")).toBeTruthy();
    expect(all.find((e) => e.id === "c2")).toBeTruthy();

    // 被裁掉的只有最旧 pending（p0..p6），保留最新 3 条（p7,p8,p9）
    expect(all.find((e) => e.id === "p9")).toBeTruthy();
    expect(all.find((e) => e.id === "p7")).toBeTruthy();
    expect(all.find((e) => e.id === "p0")).toBeFalsy();
    expect(all.find((e) => e.id === "p6")).toBeFalsy();

    // 落盘真实发生：文件可独立读出，且与 load() 一致（不只改内存）
    const onDisk = JSON.parse(adapter.files.get(".repo-dashboard/events.json") ?? "[]");
    expect(onDisk.length).toBe(5);
    expect(onDisk.find((e: any) => e.id === "c1")).toBeTruthy();

    // 消费方 buildPathEventMap：受保护事件路径仍映射正确类型（徽标不丢）
    const map = buildPathEventMap(all);
    expect(map.get("A.md")).toBe("custom");
    expect(map.get("B.md")).toBe("reorg");
  });

  it("无受保护事件时，纯 pending 按最旧裁剪到 maxEvents", async () => {
    const adapter = memAdapter();
    const store = new EventsStore(adapter as any, ".repo-dashboard", 3);
    for (let i = 0; i < 6; i++) {
      await store.add({
        id: "x" + i, date: "2026-10-22", paths: ["X" + i + ".md"], type: "edit",
        source: "auto", status: "pending", createdAt: i,
      } as ChangelogEvent);
    }
    const all = await store.load();
    expect(all.length).toBe(3);
    expect(all.find((e) => e.id === "x0")).toBeFalsy(); // 最旧被裁
    expect(all.find((e) => e.id === "x5")).toBeTruthy(); // 最新保留
  });
});
