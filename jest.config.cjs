// Jest 配置：仅对 src 下的纯函数跑单测（不依赖 Obsidian 运行环境）。
// 用 ts-jest 风格的 babel-free 方案：因为项目已装 ts 与 jest，这里用
// "ts-jest" 需要额外依赖；为避免引入新依赖，采用 jest 的默认 transform
// 需要能解析 TS —— 因此改用 esbuild-register 式方案（见 transform 注释）。
//
// 本项目未装 ts-jest/babel，故使用 jest 的 `transform` 走 esbuild：
// 借助 esbuild 的 transform API 写一个极简 transformer（见 jest.transform.cjs）。
// 纯函数不触及 Obsidian，testEnvironment 用 node 即可。

module.exports = {
	testEnvironment: "node",
	roots: ["<rootDir>/src"],
	testMatch: ["**/__tests__/**/*.test.ts"],
	moduleFileExtensions: ["ts", "js", "json"],
	transform: {
		"^.+\\.ts$": "<rootDir>/jest.transform.cjs",
	},
	// Obsidian 是外部大包，纯函数单测不需要，直接置空避免加载其类型副作用。
	moduleNameMapper: {
		"^obsidian$": "<rootDir>/src/__tests__/obsidian-shim.cjs",
	},
	clearMocks: true,
};
