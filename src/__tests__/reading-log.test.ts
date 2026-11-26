import {
	MIN_LOG_SECS,
	DEFAULT_TIMER_IDLE_MS,
	DEFAULT_TIMER_MAX_MS,
	newTimerState,
	elapsedSecs,
	formatClock,
	formatEntryDuration,
	formatEntryDate,
	startTimer,
	pauseTimer,
	resumeTimer,
	noteActivity,
	stopTimer,
	autoPauseCheck,
	parseReadingLog,
	appendReadingLog,
	type ReadingTimerState,
} from "../core/reading-log";

describe("阅读明细计时器 · 状态机", () => {
	it("开始后 running，累计时长随 now 增长", () => {
		let st = newTimerState();
		expect(st.status).toBe("idle");
		st = startTimer(st, "a.md", 1000);
		expect(st.status).toBe("running");
		expect(st.path).toBe("a.md");
		expect(elapsedSecs(st, 8000)).toBe(7);
	});

	it("暂停结算当前段，继续开新段，累计不丢", () => {
		let st = startTimer(newTimerState(), "a.md", 1000);
		st = pauseTimer(st, 6000); // +5s
		expect(st.status).toBe("paused");
		expect(st.accumSecs).toBe(5);
		expect(elapsedSecs(st, 60000)).toBe(5); // 暂停后不再增长
		st = resumeTimer(st, 60000);
		st = pauseTimer(st, 63000); // +3s
		expect(st.accumSecs).toBe(8);
	});

	it("空闲自动暂停时把段尾截到最后操作时刻，空闲段不计", () => {
		let st = startTimer(newTimerState(), "a.md", 0);
		st = noteActivity(st, 20000); // 读到第 20 秒有操作
		// now=200 秒，但最后操作在 20 秒 → 只计 20 秒
		st = pauseTimer(st, 200000, true);
		expect(st.accumSecs).toBe(20);
	});

	it("手动暂停截到当前时刻（不截最后操作）", () => {
		let st = startTimer(newTimerState(), "a.md", 0);
		st = noteActivity(st, 20000);
		st = pauseTimer(st, 25000, false);
		expect(st.accumSecs).toBe(25);
	});

	it("停止返回结算结果并重置为空闲；path/startMs 在 reset 前可取", () => {
		let st = startTimer(newTimerState(), "b.md", 5000);
		st = pauseTimer(st, 12000); // 7s
		const r = stopTimer(st, 12000);
		expect(r.secs).toBe(7);
		expect(r.path).toBe("b.md");
		expect(r.startMs).toBe(5000);
		expect(r.state.status).toBe("idle");
		expect(r.state.accumSecs).toBe(0);
	});

	it("低于阈值不记录的判定值可用（secs < MIN_LOG_SECS）", () => {
		const st = pauseTimer(startTimer(newTimerState(), "a.md", 0), 4000);
		expect(st.accumSecs).toBeLessThan(MIN_LOG_SECS);
	});
});

describe("阅读明细计时器 · 防呆自动暂停", () => {
	const base = () => startTimer(newTimerState(), "a.md", 0);

	it("未运行不触发", () => {
		expect(autoPauseCheck(newTimerState(), 999999)).toBeNull();
		expect(autoPauseCheck(pauseTimer(base(), 1000), 999999)).toBeNull();
	});

	it("空闲超阈值触发，且要求截到最后操作", () => {
		let st = base();
		st = noteActivity(st, 1000);
		const v = autoPauseCheck(st, 1000 + DEFAULT_TIMER_IDLE_MS);
		expect(v?.pause).toBe(true);
		expect(v?.capAtLastActivity).toBe(true);
	});

	it("单次封顶触发，截到当前时刻", () => {
		const st = base();
		const v = autoPauseCheck(st, DEFAULT_TIMER_MAX_MS + 10, { idleCapMs: 10 * 60 * 60 * 1000 });
		expect(v?.pause).toBe(true);
		expect(v?.capAtLastActivity).toBe(false);
		expect(v?.reason).toContain("2 小时");
	});

	it("阈值内不触发；有持续操作时刷新空闲锚点", () => {
		let st = base();
		st = noteActivity(st, DEFAULT_TIMER_IDLE_MS - 1000);
		expect(autoPauseCheck(st, DEFAULT_TIMER_IDLE_MS + 100)).toBeNull();
	});
});

describe("阅读明细计时器 · 格式化", () => {
	it("时钟 HH:MM:SS", () => {
		expect(formatClock(0)).toBe("00:00:00");
		expect(formatClock(65)).toBe("00:01:05");
		expect(formatClock(3725)).toBe("01:02:05");
	});

	it("明细时长与日期", () => {
		expect(formatEntryDuration(9)).toBe("9 秒");
		expect(formatEntryDuration(65)).toBe("1 分 05 秒");
		expect(formatEntryDate(new Date(2026, 10, 18, 9, 5).getTime())).toBe("2026-11-18 09:05");
	});
});

describe("阅读明细计时器 · frontmatter 明细解析", () => {
	it("坏字段逐条丢，进度夹到 0–100", () => {
		const raw = [
			{ 日期: "2026-11-18 09:05", 进度: 45, 时长秒: 1500 },
			{ 日期: "bad", 进度: 10, 时长秒: 100 }, // 缺合法日期
			{ 日期: "2026-11-17 10:00", 进度: 150, 时长秒: 0 }, // 时长 0
			{ 日期: "2026-11-16 08:00", 进度: -5, 时长秒: 300 },
			null,
			"x",
		];
		const out = parseReadingLog(raw);
		expect(out).toHaveLength(2);
		expect(out[0]).toEqual({ 日期: "2026-11-18 09:05", 进度: 45, 时长秒: 1500 });
		expect(out[1].进度).toBe(0); // -5 夹到 0
	});

	it("非数组返回空", () => {
		expect(parseReadingLog(null)).toEqual([]);
		expect(parseReadingLog({ 日期: "x" })).toEqual([]);
	});

	it("追加并按上限丢最旧", () => {
		const entries = [
			{ 日期: "1", 进度: 0, 时长秒: 1 },
			{ 日期: "2", 进度: 10, 时长秒: 2 },
		];
		const next = appendReadingLog(entries, { 日期: "3", 进度: 20, 时长秒: 3 }, 2);
		expect(next).toHaveLength(2);
		expect(next.map((e) => e.日期)).toEqual(["2", "3"]);
	});
});
