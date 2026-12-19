// @vitest-environment node
import { describe, expect, it } from "vitest";
import { APP_LOCALES, coerceLocale, DEFAULT_LOCALE } from "./locales";
import { createAppI18n as createBaseAppI18n, createLazyAppI18n, loadLocaleCatalog, type TranslationCatalogs } from "./instance";
import { createFullAppI18n as createAppI18n } from "./all-messages";
import {
	deMessages,
	enMessages,
	esMessages,
	frMessages,
	jaMessages,
	koMessages,
	ptBRMessages,
	ruMessages,
	trMessages,
	zhCNMessages,
} from "./all-messages";

const allCatalogs = {
	en: enMessages,
	"zh-CN": zhCNMessages,
	ja: jaMessages,
	ko: koMessages,
	es: esMessages,
	fr: frMessages,
	de: deMessages,
	"pt-BR": ptBRMessages,
	ru: ruMessages,
	tr: trMessages,
} as const;

function emptyCatalogs(): TranslationCatalogs {
	return Object.fromEntries(APP_LOCALES.map((locale) => [locale, {}])) as TranslationCatalogs;
}

describe("coerceLocale", () => {
	it("accepts all supported locales", () => {
		expect(coerceLocale("en")).toBe("en");
		expect(coerceLocale("zh-CN")).toBe("zh-CN");
		expect(coerceLocale("ja")).toBe("ja");
		expect(coerceLocale("ko")).toBe("ko");
		expect(coerceLocale("es")).toBe("es");
		expect(coerceLocale("fr")).toBe("fr");
		expect(coerceLocale("de")).toBe("de");
		expect(coerceLocale("pt-BR")).toBe("pt-BR");
		expect(coerceLocale("ru")).toBe("ru");
		expect(coerceLocale("tr")).toBe("tr");
	});

	it("defaults unknown values to en", () => {
		expect(coerceLocale(undefined)).toBe(DEFAULT_LOCALE);
		expect(coerceLocale(null)).toBe("en");
		expect(coerceLocale("pt")).toBe("en");
		expect(coerceLocale({ locale: "zh-CN" })).toBe("en");
	});
});

describe("app i18next instance", () => {
	it.each(APP_LOCALES)("names Orchestrator in update preparation failures for %s", (locale) => {
		const message = allCatalogs[locale]["update.restart.prepareFailed"];
		expect(message).toContain("Orchestrator");
		expect(message).not.toMatch(/\bAO\b/);
	});

	it("provides a brief side-chat description in every locale", () => {
		for (const locale of APP_LOCALES) {
			const catalog = allCatalogs[locale] as unknown as Record<string, string>;
			expect(catalog["sideChat.emptyDescription"], locale).toBeTruthy();
		}
		expect(createAppI18n("en").t("sideChat.emptyDescription"))
			.toBe("Explore a quick question without interrupting the main chat.");
	});

	it("provides agent management and readiness labels for every supported locale", () => {
		for (const locale of APP_LOCALES) {
			const catalog = allCatalogs[locale] as unknown as Record<string, string>;
			for (const key of ["agentSelector.manage", "agentSelector.noneReady", "agentSelector.needsSetup"]) {
				expect(catalog[key], `${locale} is missing ${key}`).toBeTruthy();
			}
		}
	});

	it("names Settings agent setup and account management by user task in every locale", () => {
		const agentLabels = {
			en: "Agents",
			"zh-CN": "智能体",
			ja: "エージェント",
			ko: "에이전트",
			es: "Agentes",
			fr: "Agents",
			de: "Agenten",
			"pt-BR": "Agentes",
			ru: "Агенты",
			tr: "Ajanlar",
		} as const;
		for (const locale of APP_LOCALES) {
			const catalog = allCatalogs[locale] as unknown as Record<string, string>;
			expect(catalog["settings.harness"], locale).toBe(agentLabels[locale]);
			expect(catalog["settings.agents"], locale).toBe(catalog["settings.codexAccounts.title"]);
			expect(catalog["settings.cloudAgents.connect"], locale).not.toContain("Harness");
			expect(catalog["settings.cloudAgents.description"], locale).not.toContain("Harness");
			for (const key of ["settings.harness.viewLabel", "agentSelector.manageCloud"]) {
				expect(catalog[key], `${locale}: ${key}`).not.toMatch(/harness|ハーネス|하네스/i);
			}
		}
		expect(enMessages["settings.agents"]).toBe("Accounts");
		expect(enMessages["settings.harness.viewLabel"]).toBe("Agent logins");
		expect(enMessages["agentSelector.manageCloud"]).toBe("Manage agent connections…");
		expect(enMessages["newTask.openHarnessSettings"]).toBe("Open Agents settings");
		expect(enMessages["createProject.openHarnessSettings"]).toBe("Go to Agents settings");
		const turkish = allCatalogs.tr as unknown as Record<string, string>;
		const chinese = allCatalogs["zh-CN"] as unknown as Record<string, string>;
		for (const key of ["settings.harness.viewLabel", "agentSelector.manage", "agentSelector.manageCloud", "newTask.openHarnessSettings", "createProject.openHarnessSettings", "usage.limits.emptyBody", "usage.limits.openSettings", "artifacts.noAgent.action", "inspector.resumeAuthRequired", "newTask.agentNotInstalled"]) {
			expect(turkish[key], `tr: ${key}`).toMatch(/ajan/i);
			expect(chinese[key], `zh-CN: ${key}`).toContain("智能体");
		}
	});

	it("uses English by default and Chinese when selected", () => {
		expect(createAppI18n().t("settings.general")).toBe("General");
		expect(createAppI18n("zh-CN").t("settings.general")).toBe("通用");
		expect(createAppI18n("zh-CN").t("settings.language.zhCN")).toBe("简体中文");
	});

	it("resolves native language labels for every supported locale", () => {
		const labels = {
			en: "settings.language.en",
			"zh-CN": "settings.language.zhCN",
			ja: "settings.language.ja",
			ko: "settings.language.ko",
			es: "settings.language.es",
			fr: "settings.language.fr",
			de: "settings.language.de",
			"pt-BR": "settings.language.ptBR",
			ru: "settings.language.ru",
			tr: "settings.language.tr",
		} as const;
		const expected = {
			en: "English",
			"zh-CN": "简体中文",
			ja: "日本語",
			ko: "한국어",
			es: "Español",
			fr: "Français",
			de: "Deutsch",
			"pt-BR": "Português (Brasil)",
			ru: "Русский",
			tr: "Türkçe",
		} as const;
		for (const locale of APP_LOCALES) {
			expect(createAppI18n(locale).t(labels[locale])).toBe(expected[locale]);
		}
	});

	it("falls back from Chinese to English and then to the key", () => {
		const catalogs = emptyCatalogs();
		catalogs.en = { "proof.onlyEn": "English only", "settings.general": "General" };
		catalogs["zh-CN"] = { "settings.general": "通用" };
		const instance = createAppI18n("zh-CN", catalogs);
		expect(instance.t("proof.onlyEn", { defaultValue: "proof.onlyEn" })).toBe("English only");
		expect(instance.t("settings.general")).toBe("通用");
		expect(instance.t("totally.missing", { defaultValue: "totally.missing" })).toBe("totally.missing");
	});

	it("uses standard interpolation and locale-aware plural forms", () => {
		const catalogs = emptyCatalogs();
		catalogs.en = {
			"proof.hello": "Hello, {{name}}!",
			"proof.item_one": "{{count}} item",
			"proof.item_other": "{{count}} items",
		};
		catalogs["zh-CN"] = {
			"proof.hello": "你好，{{name}}！",
			"proof.item_other": "{{count}} 项",
		};
		const english = createAppI18n("en", catalogs);
		const chinese = createAppI18n("zh-CN", catalogs);
		expect(english.t("proof.hello", { name: "AO", defaultValue: "proof.hello" })).toBe("Hello, AO!");
		expect(chinese.t("proof.hello", { name: "AO", defaultValue: "proof.hello" })).toBe("你好，AO！");
		expect(english.t("proof.item", { count: 1, defaultValue: "proof.item" })).toBe("1 item");
		expect(english.t("proof.item", { count: 2, defaultValue: "proof.item" })).toBe("2 items");
		expect(chinese.t("proof.item", { count: 2, defaultValue: "proof.item" })).toBe("2 项");
	});

	it.each([
		["es", ["1 abierta", "1 borrador", "1 cerrada"], ["2 abiertas", "2 borradores", "2 cerradas"]],
		["fr", ["1 ouverte", "1 brouillon", "1 fermée"], ["2 ouvertes", "2 brouillons", "2 fermées"]],
		["pt-BR", ["1 aberta", "1 rascunho", "1 fechada"], ["2 abertas", "2 rascunhos", "2 fechadas"]],
	] as const)("renders singular and plural PR progress suffixes in %s", (locale, singular, plural) => {
		const instance = createAppI18n(locale);
		const keys = ["pr.progress.open", "pr.progress.draft", "pr.progress.closed"] as const;
		expect(keys.map((key) => instance.t(key, { count: 1 }))).toEqual(singular);
		expect(keys.map((key) => instance.t(key, { count: 2 }))).toEqual(plural);
	});

	it("renders the Russian one, few, and many plural forms", () => {
		const instance = createAppI18n("ru");
		expect([1, 2, 5, 21, 22, 25].map((count) => instance.t("pr.progress.draft", { count }))).toEqual([
			"1 черновик",
			"2 черновика",
			"5 черновиков",
			"21 черновик",
			"22 черновика",
			"25 черновиков",
		]);
	});

	it("localizes Cloud project setup and settings copy that only had inline English defaults", () => {
		const german = createAppI18n("de");
		// The call sites pass an English defaultValue, which must not win over the catalog.
		expect(german.t("settings.cloudProject.agentStartsIn", { defaultValue: "Agent starts in" })).toBe("Agent startet in");
		expect(german.t("cloudRepos.problemLimit", { defaultValue: "A project can have at most {{count}} additional repositories.", count: 5 }))
			.toBe("Ein Projekt kann höchstens 5 zusätzliche Repositorys haben.");
		const japanese = createAppI18n("ja");
		expect(japanese.t("coder.template.label", { defaultValue: "Template" })).toBe("テンプレート");
		expect(japanese.t("cloudRepos.remove", { defaultValue: "Remove {{name}}", name: "acme/web" })).toBe("acme/web を削除");
		const russian = createAppI18n("ru");
		expect(russian.t("cloudRepos.problemLimit", { count: 21 })).toBe("У проекта может быть не больше 21 дополнительных репозиториев.");
	});

	it("provides Chinese copy for the remaining audited shell surfaces", () => {
		const chinese = createAppI18n("zh-CN");
		expect(chinese.t("terminal.loadingOutput")).toBe("正在加载最新输出…");
		expect(chinese.t("terminal.startingSession")).toBe("正在启动会话");
		expect(chinese.t("inspector.open")).toBe("打开");
		expect(chinese.t("inspector.openTerminal")).toBe("打开终端");
		expect(chinese.t("createProject.gitSetupNotice")).toBe(
			"如果此文件夹需要设置 Git，Orchestrator 会先初始化仓库并创建首次提交，然后再启动。",
		);
		expect(chinese.t("settings.updates.currentVersion", { version: "v1.2.3" })).toBe("当前版本 - v1.2.3");
		expect(chinese.t("settings.updates.updateTo", { version: "v1.2.3" })).toBe("更新至 v1.2.3");
		expect(chinese.t("settings.updates.updateToLatest")).toBe("更新至最新版本");
		expect(chinese.t("settings.updates.restartInstall")).toBe("重启并安装");
		expect(chinese.t("settings.updates.noFeatureReleases")).toBe("暂无可用的功能版本。");
		expect(chinese.t("settings.language.saveFailed")).toBe("无法保存语言偏好设置。");
	});

	it("provides complete Chinese copy for residual actions and pluralized review comments", () => {
		const chinese = createAppI18n("zh-CN");
		expect(chinese.t("shortcut.customize")).toBe("自定义");
		expect(chinese.t("notify.earlierLoadFailed")).toBe("无法加载更早的通知。");
		expect(chinese.t("notify.loadingEarlier")).toBe("正在加载更早的通知…");
		expect(chinese.t("notify.retry")).toBe("重试");
		expect(chinese.t("report.github")).toBe("GitHub");
		expect(chinese.t("shell.openProjectDashboard", { name: "AO" })).toBe("打开 AO 看板");
		expect(chinese.t("shell.renameSession", { title: "任务" })).toBe("重命名任务");
		expect(chinese.t("shell.versionReady", { version: "9.9.9" })).toBe("v9.9.9 已就绪");
		expect(chinese.t("pr.unresolvedComments", { count: 2, name: "小明" })).toBe("小明有 2 条未解决的评论");
	});

	it("keeps unresolved placeholders visible", () => {
		const catalogs = emptyCatalogs();
		catalogs.en = { "proof.x": "keep {{missing}}" };
		expect(createAppI18n("en", catalogs).t("proof.x", { defaultValue: "proof.x" })).toBe("keep {{missing}}");
	});

	it("keeps locale catalogs covering every English key with non-empty values", () => {
		const enKeys = Object.keys(enMessages).sort();
		for (const locale of APP_LOCALES) {
			const catalog = allCatalogs[locale];
			for (const key of enKeys) {
				expect(key in catalog, `${locale} is missing ${key}`).toBe(true);
				expect(String(catalog[key as keyof typeof catalog] ?? "").length, `${locale}.${key} empty`).toBeGreaterThan(
					0,
				);
			}
		}
	});

	it("provides 15 distinct, full-stop-free chat and orchestrator welcome headings and the audit chip in every locale", () => {
		const chatKeys = ["chat.welcome.heading", ...Array.from({ length: 14 }, (_, i) => `chat.welcome.heading.${i + 2}`)];
		const orchestratorKeys = [
			"chat.welcome.orchestratorHeading",
			...Array.from({ length: 14 }, (_, i) => `chat.welcome.orchestratorHeading.${i + 2}`),
		];
		const enCatalog = allCatalogs.en as unknown as Record<string, string>;
		const enChatSet = new Set(chatKeys.map((key) => enCatalog[key]));
		const enOrchestratorSet = new Set(orchestratorKeys.map((key) => enCatalog[key]));
		for (const locale of APP_LOCALES) {
			const catalog = allCatalogs[locale] as unknown as Record<string, string>;
			const chatHeadings = chatKeys.map((key) => catalog[key]);
			const orchestratorHeadings = orchestratorKeys.map((key) => catalog[key]);
			expect(new Set(chatHeadings).size, `${locale} duplicate chat welcome headings`).toBe(15);
			expect(new Set(orchestratorHeadings).size, `${locale} duplicate orchestrator welcome headings`).toBe(15);
			for (const heading of [...chatHeadings, ...orchestratorHeadings]) {
				expect(heading, `${locale} empty heading`).toBeTruthy();
				expect(heading, `${locale} trailing full stop: ${heading}`).not.toMatch(/[.。]$/);
			}
			for (const heading of orchestratorHeadings) {
				expect(chatHeadings, `${locale} overlapping chat/orchestrator heading: ${heading}`).not.toContain(heading);
			}
			if (locale !== "en") {
				for (const heading of chatHeadings) {
					expect(enChatSet.has(heading), `${locale} untranslated chat heading: ${heading}`).toBe(false);
				}
				for (const heading of orchestratorHeadings) {
					expect(enOrchestratorSet.has(heading), `${locale} untranslated orchestrator heading: ${heading}`).toBe(false);
				}
				expect(catalog["chat.welcome.chip.audit"], `${locale} audit chip`).not.toBe(enCatalog["chat.welcome.chip.audit"]);
				expect(catalog["chat.welcome.orchestratorPrompt.audit"], `${locale} audit prompt`).not.toBe(
					enCatalog["chat.welcome.orchestratorPrompt.audit"],
				);
			}
		}
	});

	it("keeps interpolation variables aligned between locales", () => {
		const variables = (message: string | string[]) => {
			const msgs = Array.isArray(message) ? message : [message];
			return msgs.flatMap((msg) => [...msg.matchAll(/{{\s*([\w.-]+)\s*}}/g)].map((match) => match[1])).sort();
		};
		for (const locale of APP_LOCALES) {
			if (locale === "en") continue;
			const catalog = allCatalogs[locale] as unknown as Record<keyof typeof enMessages, string | string[]>;
			for (const key of Object.keys(enMessages) as (keyof typeof enMessages)[]) {
				const english = variables(enMessages[key]);
				// i18next always passes count to plural keys, so a locale may add it where English
				// hardcodes "1" (Russian uses the one form for 21, 31, ...). It may never drop it.
				const mayAddCount = /_(zero|one|two|few|many|other)$/.test(key) && !english.includes("count");
				const actual = variables(catalog[key]).filter((name) => !(mayAddCount && name === "count"));
				expect(actual, `${locale} placeholder mismatch for ${key}`).toEqual(english);
			}
		}
	});

	it("provides every CLDR plural form required by each supported locale", () => {
		const pluralSuffix = /_(zero|one|two|few|many|other)$/;
		const pluralBases = new Set(
			Object.keys(enMessages)
				.filter((key) => pluralSuffix.test(key))
				.map((key) => key.replace(pluralSuffix, "")),
		);
		for (const locale of APP_LOCALES) {
			const requiredCategories = new Intl.PluralRules(locale).resolvedOptions().pluralCategories;
			for (const base of pluralBases) {
				for (const category of requiredCategories) {
					expect(
						`${base}_${category}` in allCatalogs[locale],
						`${locale} is missing ${base}_${category}`,
					).toBe(true);
				}
			}
		}
	});

	it("resolves AO action counts with the Spanish, French, and Brazilian Portuguese many forms", () => {
		const count = 1_000_000;
		const bases = Object.keys(enMessages)
			.filter((key) => key.startsWith("chat.action.") && key.endsWith("_one"))
			.map((key) => key.slice(0, -"_one".length));
		for (const locale of ["es", "fr", "pt-BR"] as const) {
			const catalog = allCatalogs[locale] as unknown as Record<string, string | string[]>;
			const instance = createAppI18n(locale);
			expect(new Intl.PluralRules(locale).select(count)).toBe("many");
			for (const base of bases) {
				const template = catalog[`${base}_many`];
				expect(instance.t(base, base, { count }), `${locale} ${base}`).toBe(
					String(template).replace("{{count}}", String(count)),
				);
			}
		}
	});
});

describe("lazy locale catalogs", () => {
	it("loads Turkish on demand with the exact English key set and Turkish plural forms", async () => {
		expect(Object.keys(trMessages).sort()).toEqual(Object.keys(enMessages).sort());
		const instance = createLazyAppI18n();
		expect(instance.getResource("tr", "translation", "settings.general")).toBeUndefined();
		await instance.changeLanguage("tr");
		expect(instance.language).toBe("tr");
		expect(instance.t("settings.general")).toBe("Genel");
		expect(instance.t("settings.language.tr")).toBe("Türkçe");
		for (const count of [0, 1, 2, 21]) {
			expect(instance.t("firstRun.importFound", { count, agents: "Codex" }))
				.toBe(`Bu bilgisayarda Codex ile yapılmış ${count} sohbet bulundu.`);
		}
	});

	it("loads a locale's catalog when the app instance changes language", async () => {
		const instance = createLazyAppI18n();
		expect(instance.getResource("ja", "translation", "settings.general")).toBeUndefined();
		await instance.changeLanguage("ja");
		expect(instance.t("settings.general")).toBe(jaMessages["settings.general"]);
		expect(instance.language).toBe("ja");
	});

	it("can warm a catalog before switching", async () => {
		const instance = createLazyAppI18n();
		await loadLocaleCatalog("fr", instance);
		expect(instance.getResource("fr", "translation", "settings.general")).toBe(frMessages["settings.general"]);
	});

	it("loads into an instance without the lazy backend", async () => {
		const instance = createBaseAppI18n("en");
		await loadLocaleCatalog("ja", instance);
		await instance.changeLanguage("ja");
		expect(instance.t("settings.general")).toBe(jaMessages["settings.general"]);
	});
});
