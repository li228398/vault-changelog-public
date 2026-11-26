// 极简 TS transformer：用 esbuild 的 transform 把 .ts 编译成 CJS 给 jest 用。
// 不引入 ts-jest / babel，复用项目已有的 esbuild 依赖。
const esbuild = require("esbuild");

module.exports = {
	process(sourceText, sourcePath) {
		const result = esbuild.transformSync(sourceText, {
			loader: "ts",
			target: "es2020",
			format: "cjs",
			sourcefile: sourcePath,
		});
		return { code: result.code, map: result.map };
	},
};
