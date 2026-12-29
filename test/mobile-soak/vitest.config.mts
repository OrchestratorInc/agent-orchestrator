export default {
	resolve: {
		dedupe: ["react", "react-test-renderer", "vitest", "expo", "expo-secure-store", "@react-native-async-storage/async-storage"],
	},
	test: {
		include: ["../../test/mobile-soak/soak.test.ts"],
		pool: "forks",
		execArgv: ["--expose-gc"],
		testTimeout: 45_000,
	},
};
