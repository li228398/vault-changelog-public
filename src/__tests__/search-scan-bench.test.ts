/**
 * 全文扫描基准实测（持久化用例）
 * ------------------------------------------------------------------
 * 2026-09-21 结论（本用例的实测输出）：
 *   · 原生 includes 吞吐 ≈ 780 MB/s → 真实库 83.6MB **全量扫描约 0.11s**：**不需要任何索引**
 *   · 全量 bigram 倒排外推 ≈ 5 GB（5× 增长 25 GB）→ 不可行
 *   · 每篇 1024 位指纹填充率 100% → 剪枝无效（已废弃该模块）
 * ⇒ 成本不在"扫描"，而在"**把正文读进内存**"，故核心是内容 LRU + 按 mtime 增量。
 * 本用例用抽样测单位成本，再线性外推到真实库与 3×/5× 增长。
 */

jest.setTimeout(180000);

import { matchQuery, findSnippets, splitTerms, ContentCache } from "../core/search-scan";

const CHARS =
	"的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十三之进着等部度家电力里如水化高自二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此变条只没结解问意建月公无系军很情者最立代想已通并提直题党程展五果料象员革位入常文总次品式活设及管特件长求老头基资边流路级少图山统接知较将组见计别她手角期根论运农指几九区强放决西被干做必战先回则任取据处队南给色光门即保治北造百规热领七海口东导器压志世金增争济阶油思术极交受联什认六共权收证改清己美再采转更单风切打白教速花带安场身车例真务具万每目至达走积示议声报斗完类八离华名确才科张信马节话米整空元况今集温传土许步群广石记需段研界拉林律叫且究观越织装影算低持音众书布复容儿须际商非验连断深难近矿千周委素技备半办青省列习响约支般史感劳便团往酸历市克何除消构府称太准精值号率族维划选标写存候毛亲快效斯院查江型眼王按格养易置派层片始却专状育厂京识适属圆包火住调满县局照参红细引听该铁价严首底液官德随病苏失尔死讲配女黄推显谈罪神艺呢席含企望密批营项防举球英氧势告李台落木帮轮破亚师围注远字材排供河态封另施减树溶怎止案言士均武固叶鱼波视仅费紧爱左章早朝害续轻服试食充兵源判护司足某练差致板田降黑犯负击范继兴似余坚曲输修的故城夫够送笔船占右财吃富春职觉汉画功巴跟虽杂飞检吸助升阳互初创抗考投坏策古径换未跑留钢曾端责站简述钱副尽帝射草冲承独令限阿宣环双请超微让控州良轴找否纪益依优顶础载倒房突坐粉敌略客袁冷胜绝析块剂测丝协重诉念陈仍罗盐友洋错苦夜刑移频逐靠混母短皮终聚汽村云哪既距卫停烈央察烧行迅若境洲刻师括激孔搞甚室待核校散侵吧甲游久菜味旧模湖货损预阻毫普稳乙妈植息扩银语挥酒守拿序纸医缺雨吗针刘啊急唱误训愿审附获茶鲜粮斤孩脱硫肥善龙演父渐血欢械掌歌沙著刚攻谓盾讨晚粒乱燃矛乎杀药宁鲁贵钟煤读班伯香介迫句丰培握兰担弦蛋沉假穿执答乐谁顺烟缩征脸喜松脚困异免背星福买染井概慢怕磁倍祖皇促静补评翻肉践尼衣宽扬棉希伤操垂秋宜氢套笔督振架亮末宪庆编牛触映雷销诗座居抓裂胞呼娘景威绿晶厚盟衡鸡孙延危胶还屋乡临陆顾掉呀灯岁措束耐剧玉赵跳哥季课凯胡额款绍卷齐伟蒸殖永宗苗川炉岩弱零杨奏沿露杆探滑镇饭浓航怀赶库夺伊灵税途灭赛归召鼓播盘裁险康唯录菌纯借糖盖横符私努堂域枪润幅哈竟熟虫泽脑壤碳欧遍侧寨敢彻虑斜薄庭纳弹饲伸折麦湿暗荷瓦塞床筑恶户访塔奇透梁刀旋迹卡氯遇份毒泥退洗摆灰彩卖耗夏择忙铜献硬予繁圈雪函亦抽篇阵阴丁尺追堆雄迎泛爸楼避谋吨野猪旗累偏典馆索秦脂潮爷豆忽托惊塑遗愈朱替纤粗倾尚痛楚谢奋购磨君池旁碎骨监捕弟暴割贯殊释词亡壁顿宝午尘闻揭炮残冬桥妇警综招吴付浮遭徐您摇谷赞箱隔订男吹园纷唐败宋玻巨耕坦荣闭湾键凡驻锅救恩剥凝碱齿截炼麻纺禁废盛版缓净睛昌婚涉筒嘴插岸朗庄街藏姑贸腐奴啦惯乘伙恢匀纱扎辩耳彪臣亿璃抵脉秀萨俄网舞店喷纵寸汗挂洪贺闪柬爆烯津稻墙软勇像滚厘蒙芳肯坡柱荡腿仪旅尾轧贡登黎削钻勒荒疫死叙夹符";
const POOL = Array.from(new Set(Array.from(CHARS)));

function makeRand(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
		return s / 4294967296;
	};
}

function randText(rand: () => number, chars: number): string {
	const out: string[] = [];
	for (let i = 0; i < chars; i++) {
		out.push(POOL[Math.floor(rand() * POOL.length)]);
		if (i % 200 === 199) out.push("\n");
	}
	return out.join("");
}

const DOC_CHARS = 30000; // 真实库中位数 30KB
const N = 100;
const REAL_DOCS = 1559;
const REAL_BYTES = 87691361; // 83.6 MB（实测真实库）

let corpus: string[] = [];
let query = "";

beforeAll(() => {
	const rand = makeRand(20260921);
	corpus = Array.from({ length: N }, () => randText(rand, DOC_CHARS));
	query = corpus[0].slice(15000, 15008);
});

describe("全文扫描基准实测", () => {
	it("① 全量扫描吞吐（含各匹配模式）", () => {
		const terms = splitTerms(query);
		const totalBytes = DOC_CHARS * N * 3;

		const time = (mode: "any" | "all" | "block" | "line") => {
			const t0 = Date.now();
			let hit = 0;
			for (const c of corpus) if (matchQuery(c, terms, mode)) hit++;
			return { ms: Math.max(1, Date.now() - t0), hit };
		};

		const rAny = time("any"),
			rAll = time("all"),
			rBlock = time("block"),
			rLine = time("line");
		const mbPerSec = totalBytes / 1024 / 1024 / (rAll.ms / 1000);
		const realMs = REAL_BYTES / 1024 / 1024 / mbPerSec * 1000;

		console.log(
			`[扫描吞吐] ${N} 篇/${DOC_CHARS}字（≈${(totalBytes / 1024 / 1024).toFixed(1)}MB）` +
				`\n  · any   ${rAny.ms}ms (${rAny.hit})` +
				`\n  · all   ${rAll.ms}ms (${rAll.hit}) → ${mbPerSec.toFixed(0)} MB/s` +
				`\n  · block ${rBlock.ms}ms (${rBlock.hit})  同段` +
				`\n  · line  ${rLine.ms}ms (${rLine.hit})  同行` +
				`\n  · 外推真实库(83.6MB)：${(realMs / 1000).toFixed(2)} s` +
				`\n  · 外推 5× 增长(418MB)：${((realMs * 5) / 1000).toFixed(2)} s` +
				`\n  · 结论：${realMs < 1500 ? "✅ 全量扫描可行，无需倒排/指纹" : "⚠️ 需剪枝"}`,
		);

		expect(mbPerSec).toBeGreaterThan(20);
		// 同段/同行是"作用域限定"，命中数不应多于 all
		expect(rBlock.hit).toBeLessThanOrEqual(rAll.hit);
		expect(rLine.hit).toBeLessThanOrEqual(rBlock.hit);
	});

	it("② 片段抽取（高亮用）成本", () => {
		const terms = splitTerms(query);
		const t0 = Date.now();
		let snip = 0;
		for (const c of corpus) snip += findSnippets(c, terms).length;
		const ms = Math.max(1, Date.now() - t0);
		console.log(`[片段抽取] ${N} 篇耗时 ${ms}ms，共 ${snip} 条片段 → 外推真实库 ${((ms * REAL_DOCS) / N / 1000).toFixed(2)} s`);
		expect(ms).toBeLessThan(5000);
	});

	it("③ 内容缓存：命中 vs 未命中，以及内存占用", () => {
		const cache = new ContentCache(120_000_000);
		for (let i = 0; i < N; i++) cache.set(`d${i}.md`, 1, corpus[i]);

		const t0 = Date.now();
		let got = 0;
		for (let i = 0; i < N; i++) if (cache.get(`d${i}.md`, 1)) got++;
		const hitMs = Math.max(1, Date.now() - t0);

		// mtime 变化应视为失效（增量重读的依据）
		expect(cache.get("d0.md", 2)).toBeNull();

		const realChars = DOC_CHARS * REAL_DOCS;
		console.log(
			`[内容缓存] 命中 ${got}/${N}，取用耗时 ${hitMs}ms` +
				`\n  · 当前缓存字符 ${(cache.cachedChars / 1e6).toFixed(1)}M（上限 120M）` +
				`\n  · 真实库若全缓存：${(realChars / 1e6).toFixed(1)}M 字符 ≈ UTF-16 ${((realChars * 2) / 1024 / 1024).toFixed(0)} MB` +
				`\n  · 5× 增长：≈ ${((realChars * 5 * 2) / 1024 / 1024 / 1024).toFixed(2)} GB → **必须靠 LRU 上限，不能全缓存**`,
		);

		expect(got).toBe(N);
		expect(cache.cachedChars).toBeGreaterThan(0);
	});

	it("④ 稳定性护栏：超大文件不得爆栈（diff.ts tokenize 的 RangeError 教训）", () => {
		const huge = randText(makeRand(7), 1700000); // 1.7MB，对齐真实库最大文件
		expect(() => matchQuery(huge, ["测试"], "all")).not.toThrow();
		expect(() => matchQuery(huge, [huge.slice(0, 6)], "block")).not.toThrow();
		expect(() => findSnippets(huge, [huge.slice(1000, 1006)])).not.toThrow();
	});
});
