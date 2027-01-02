// @vitest-environment node
import { createCipheriv, createHash } from "node:crypto";
import fs from "node:fs/promises";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SqliteDatabase as Database } from "./sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserHistoryStore } from "./browser-history-store";
import {
	BrowserProfileImportService,
	decryptLinuxChromiumCookie,
	decryptWindowsChromiumCookie,
	linuxChromiumKey,
	readLinuxChromiumPassword,
	readMacChromiumPassword,
} from "./browser-profile-import";
import { BrowserProfileStore } from "./browser-profile-store";
import { chromiumLocalStorage, liveLevelDBFiles, readLevelDB } from "./browser-local-storage";
import { BROWSER_PROFILE_MAX_COUNT } from "../shared/browser-profiles";

const temporaryDirectories: string[] = [];

// A MANIFEST as Chromium's LevelDB writes a new one (comparator, log 0, next
// file 2, last sequence 0), and VersionEdit records appended in its log format.
const CHROMIUM_MANIFEST = "lXy5xSIAAQEabGV2ZWxkYi5CeXRld2lzZUNvbXBhcmF0b3ICAAMCBAA=";
const CRC32C = Array.from({ length: 256 }, (_, n) => {
	let c = n;
	for (let k = 0; k < 8; k += 1) c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1;
	return c >>> 0;
});
function logRecord(payload: Buffer, type = 1): Buffer {
	let crc = 0xffffffff;
	for (const byte of Buffer.concat([Buffer.from([type]), payload])) crc = CRC32C[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
	crc = (crc ^ 0xffffffff) >>> 0;
	const masked = ((((crc >>> 15) | (crc << 17)) >>> 0) + 0xa282ead8) >>> 0;
	const header = Buffer.alloc(7);
	header.writeUInt32LE(masked, 0);
	header.writeUInt16LE(payload.length, 4);
	header[6] = type;
	return Buffer.concat([header, payload]);
}
const key = (text: string) => Buffer.concat([Buffer.from([text.length + 8]), Buffer.from(text), Buffer.alloc(8)]);
// logNumber 9; tables 5 and 7 added at level 0, then 5 deleted by a compaction.
const manifestEdits = logRecord(Buffer.concat([
	Buffer.from([2, 9]),
	Buffer.from([7, 0, 5, 100]), key("a"), key("m"),
	Buffer.from([7, 0, 7, 100]), key("a"), key("z"),
	Buffer.from([6, 0, 5]),
]));

describe("Chromium LevelDB live files", () => {
	it("reads the tables and logs of the MANIFEST's live version, and nothing when it cannot read it whole", () => {
		const fresh = Buffer.from(CHROMIUM_MANIFEST, "base64");
		expect(liveLevelDBFiles(fresh)).toEqual({ tables: new Set(), minLog: 0 });
		expect(liveLevelDBFiles(Buffer.concat([fresh, manifestEdits]))).toEqual({ tables: new Set([7]), minLog: 9 });
		const damaged = Buffer.concat([fresh, manifestEdits]);
		damaged[damaged.length - 1]! ^= 0xff;
		expect(liveLevelDBFiles(damaged)).toBeNull();
		expect(liveLevelDBFiles(Buffer.alloc(0))).toBeNull();
	});

	it("treats a record cut off at the end as not yet written, and a stray fragment or unknown record as damage", () => {
		const fresh = Buffer.from(CHROMIUM_MANIFEST, "base64");
		const written = Buffer.concat([fresh, manifestEdits]);
		const nextEdit = logRecord(Buffer.from([2, 11]));
		expect(liveLevelDBFiles(Buffer.concat([written, nextEdit.subarray(0, nextEdit.length - 1)]))).toEqual({ tables: new Set([7]), minLog: 9 });
		expect(liveLevelDBFiles(Buffer.concat([written, logRecord(Buffer.from([2, 11]), 2)]))).toEqual({ tables: new Set([7]), minLog: 9 });
		expect(liveLevelDBFiles(Buffer.concat([written, logRecord(Buffer.from([2, 11]), 4)]))).toBeNull();
		expect(liveLevelDBFiles(Buffer.concat([written, logRecord(Buffer.from([2, 11]), 9)]))).toBeNull();
		const overlong = logRecord(Buffer.from([2, 11]));
		overlong.writeUInt16LE(40_000, 4);
		expect(liveLevelDBFiles(Buffer.concat([written, overlong, Buffer.alloc(40_000)]))).toBeNull();
	});
});

describe("Chromium localStorage logs", () => {
	it("keeps the records before a damaged one and reports the read as incomplete", () => {
		const clean = readLevelDB([{ name: "000003.log", bytes: Buffer.from(CHROMIUM_LOCAL_STORAGE_LOG, "base64") }]);
		expect(clean.unreadable).toBe(0);
		const damaged = Buffer.from(CHROMIUM_LOCAL_STORAGE_LOG, "base64");
		damaged[damaged.length - 2]! ^= 0xff;
		const read = readLevelDB([{ name: "000003.log", bytes: damaged }]);
		expect(read.unreadable).toBe(1);
		expect(chromiumLocalStorage(read.entries).origins[0]?.items.find((item) => item.key === "token")?.value).toBe("abc123");
	});
});

// chmod cannot deny reads on Windows or to root.
const CAN_DENY_READS = process.platform !== "win32" && process.getuid?.() !== 0;

describe("Linux Chromium cookies", () => {
	const encrypt = (prefix: string, password: string, plaintext: Buffer) => {
		const cipher = createCipheriv("aes-128-cbc", linuxChromiumKey(password), Buffer.alloc(16, 0x20));
		return Buffer.concat([Buffer.from(prefix), cipher.update(plaintext), cipher.final()]);
	};

	it("decrypts v10 with the built-in key and v11 with the keyring's, or an empty one", () => {
		const host = ".example.com";
		const digest = createHash("sha256").update(host).digest();
		const keys = { v10: linuxChromiumKey("peanuts"), v11: [linuxChromiumKey("from-keyring"), linuxChromiumKey("")] };
		expect(decryptLinuxChromiumCookie(encrypt("v10", "peanuts", Buffer.concat([digest, Buffer.from("plain")])), keys, host)).toBe("plain");
		expect(decryptLinuxChromiumCookie(encrypt("v11", "from-keyring", Buffer.from("keyring")), keys, host)).toBe("keyring");
		expect(decryptLinuxChromiumCookie(encrypt("v11", "", Buffer.from("empty")), keys, host)).toBe("empty");
		expect(decryptLinuxChromiumCookie(encrypt("v11", "other", Buffer.from("nope")), keys, host)).toBeNull();
	});

	it("uses Chromium's own Linux v10 key, checked against its known value", () => {
		// PBKDF2-SHA1("peanuts", "saltysalt", 1 iteration, 16 bytes), as Chromium's os_crypt derives it.
		const chromiumV10Key = Buffer.from("fd621fe5a2b402539dfa147ca9272778", "hex");
		expect(linuxChromiumKey("peanuts").equals(chromiumV10Key)).toBe(true);
		const host = ".example.com";
		const cipher = createCipheriv("aes-128-cbc", chromiumV10Key, Buffer.alloc(16, 0x20));
		const encrypted = Buffer.concat([Buffer.from("v10"), cipher.update(Buffer.concat([createHash("sha256").update(host).digest(), Buffer.from("known")])), cipher.final()]);
		expect(decryptLinuxChromiumCookie(encrypted, { v10: linuxChromiumKey("peanuts"), v11: [] }, host)).toBe("known");
	});

	it("keeps an encrypted cookie whose value is empty and skips one that does not decrypt", async () => {
		const root = await fixtureRoot();
		const profileRoot = path.join(root, ".config", "google-chrome", "Default");
		await mkdir(path.join(profileRoot, "Network"), { recursive: true });
		const host = ".example.com";
		const digest = createHash("sha256").update(host).digest();
		const future = chromiumMicros("2030-01-01T00:00:00.000Z");
		const cookies = new Database(path.join(profileRoot, "Network", "Cookies"));
		cookies.exec("CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, last_access_utc INTEGER, creation_utc INTEGER)");
		const insert = cookies.prepare("INSERT INTO cookies VALUES (?, ?, '', ?, '/', ?, 1, 1, 1, ?, ?)");
		insert.run(host, "blank", encrypt("v10", "peanuts", digest), future, future, future);
		insert.run(host, "filled", encrypt("v10", "peanuts", Buffer.concat([digest, Buffer.from("x")])), future, future - 1, future - 1);
		insert.run(host, "foreign", encrypt("v10", "other", Buffer.from("nope-nope-nope")), future, future - 2, future - 2);
		cookies.close();
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "linux",
			homeDir: root,
			env: {},
			fromPartition: () => ({ cookies: { set: vi.fn() }, clearStorageData: async () => undefined, clearCache: async () => undefined }),
		});
		const source = (await service.discover()).sources.find((candidate) => candidate.name === "Google Chrome")!;

		const read = await service.readSignins(source.id, [source.profiles[0]!.id], new AbortController().signal);

		expect(read.cookies.map((cookie) => [cookie.name, cookie.value])).toEqual([["blank", ""], ["filled", "x"]]);
	});

	it("asks the keyring for each name in turn and gives up quietly without secret-tool", async () => {
		const signal = new AbortController().signal;
		const run = vi.fn().mockRejectedValueOnce({ code: 1 }).mockResolvedValueOnce({ stdout: "secret\n" });
		await expect(readLinuxChromiumPassword(["brave", "chromium"], signal, run as never)).resolves.toBe("secret");
		expect(run.mock.calls.map((call) => call[1])).toEqual([["lookup", "application", "brave"], ["lookup", "application", "chromium"]]);
		const missing = vi.fn().mockRejectedValue({ code: "ENOENT" });
		await expect(readLinuxChromiumPassword(["chrome", "chromium"], signal, missing as never)).resolves.toBeNull();
		expect(missing).toHaveBeenCalledTimes(1);
	});
});

describe("macOS import credentials", () => {
	it("allows time for the prompt and only falls back for a missing item", async () => {
		const run = vi.fn().mockRejectedValueOnce({ code: 44 }).mockResolvedValueOnce({ stdout: "secret\n" });
		const signal = new AbortController().signal;
		expect(await readMacChromiumPassword(["Chrome", "Google Chrome"], signal, run)).toEqual(Buffer.from("secret"));
		expect(run).toHaveBeenCalledTimes(2);
		expect(run).toHaveBeenLastCalledWith("security", ["find-generic-password", "-w", "-s", "Google Chrome Safe Storage"], expect.objectContaining({ timeout: 120_000, signal }));
	});

	it.each([{ code: 51 }, { killed: true, signal: "SIGTERM" }])("stops after denied or timed-out access: %j", async (failure) => {
		const run = vi.fn().mockRejectedValue(failure);
		await expect(readMacChromiumPassword(["Chrome", "Google Chrome"], new AbortController().signal, run)).rejects.toThrow("turn off cookies");
		expect(run).toHaveBeenCalledOnce();
	});

	it("does not prompt again when the credential response is empty", async () => {
		const run = vi.fn().mockResolvedValue({ stdout: "\n" });
		await expect(readMacChromiumPassword(["Chrome", "Google Chrome"], new AbortController().signal, run)).rejects.toThrow("turn off cookies");
		expect(run).toHaveBeenCalledOnce();
	});
});

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function fixtureRoot(): Promise<string> {
	const directory = await mkdtemp(path.join(os.tmpdir(), "ao-browser-import-"));
	temporaryDirectories.push(directory);
	return directory;
}

async function createChromeFixture(root: string): Promise<{ localAppData: string; profileRoot: string }> {
	const localAppData = path.join(root, "local");
	const userData = path.join(localAppData, "Google", "Chrome", "User Data");
	const profileRoot = path.join(userData, "Default");
	await mkdir(path.join(profileRoot, "Network"), { recursive: true });
	await writeFile(path.join(userData, "Local State"), JSON.stringify({ profile: { info_cache: { Default: { name: "Personal" } } } }));

	const cookies = new Database(path.join(profileRoot, "Network", "Cookies"));
	cookies.exec(`
		CREATE TABLE cookies (
			host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT,
			expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER,
			top_frame_site_key TEXT, last_access_utc INTEGER, creation_utc INTEGER
		)
	`);
	const future = chromiumMicros("2030-01-01T00:00:00.000Z");
	const past = chromiumMicros("2020-01-01T00:00:00.000Z");
	const insertCookie = cookies.prepare("INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
	insertCookie.run(".github.com", "session", "usable", Buffer.alloc(0), "/", future, 1, 1, 1, "", future, future);
	insertCookie.run(".github.com", "empty", "", Buffer.alloc(0), "/", future, 1, 0, 1, "", future - 1, future - 1);
	insertCookie.run(".github.com", "app-bound", "", Buffer.from("v20-unavailable"), "/", future, 1, 1, 1, "", future - 2, future - 2);
	insertCookie.run(".github.com", "expired", "old", Buffer.alloc(0), "/", past, 1, 0, 1, "", past, past);
	insertCookie.run(".example.com", "filtered", "nope", Buffer.alloc(0), "/", future, 1, 0, 1, "", future - 3, future - 3);
	insertCookie.run(".isolated.example", "partitioned", "private", Buffer.alloc(0), "/", future, 1, 1, 1, "https://top.example", future + 1, future + 1);
	cookies.close();

	const history = new Database(path.join(profileRoot, "History"));
	history.exec("CREATE TABLE urls (url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER)");
	const insertHistory = history.prepare("INSERT INTO urls VALUES (?, ?, ?, ?)");
	insertHistory.run("https://github.com/openai", "OpenAI", 4, chromiumMicros("2026-01-01T00:00:00.000Z"));
	insertHistory.run("https://example.com/private", "Filtered", 1, chromiumMicros("2026-01-02T00:00:00.000Z"));
	history.close();
	return { localAppData, profileRoot };
}

async function addChromeProfile(
	localAppData: string,
	directory: string,
	name: string,
	cookieValue = "secondary",
	historyTitle = "Secondary",
): Promise<void> {
	const userData = path.join(localAppData, "Google", "Chrome", "User Data");
	const profileRoot = path.join(userData, directory);
	await mkdir(path.join(profileRoot, "Network"), { recursive: true });
	await writeFile(path.join(userData, "Local State"), JSON.stringify({
		profile: { info_cache: { Default: { name: "Personal" }, [directory]: { name } } },
	}));
	const future = chromiumMicros("2030-01-01T00:00:00.000Z");
	const cookies = new Database(path.join(profileRoot, "Network", "Cookies"));
	cookies.exec(`
		CREATE TABLE cookies (
			host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT,
			expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER,
			top_frame_site_key TEXT, last_access_utc INTEGER, creation_utc INTEGER
		)
	`);
	cookies.prepare("INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
		".github.com", "session", cookieValue, Buffer.alloc(0), "/", future, 1, 1, 1, "", future, future,
	);
	cookies.close();
	const history = new Database(path.join(profileRoot, "History"));
	history.exec("CREATE TABLE urls (url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER)");
	history.prepare("INSERT INTO urls VALUES (?, ?, ?, ?)").run(
		"https://github.com/openai",
		historyTitle,
		7,
		chromiumMicros("2026-02-01T00:00:00.000Z"),
	);
	history.close();
}

async function createLiveFirefoxFixture(root: string): Promise<{
	appData: string;
	close: () => void;
}> {
	const appData = path.join(root, "roaming");
	const profileRoot = path.join(appData, "Mozilla", "Firefox", "Profiles", "fixture.default-release");
	await mkdir(profileRoot, { recursive: true });

	const cookies = new Database(path.join(profileRoot, "cookies.sqlite"));
	cookies.pragma("journal_mode = WAL");
	cookies.pragma("wal_autocheckpoint = 0");
	cookies.exec(`
		CREATE TABLE moz_cookies (
			host TEXT, name TEXT, value TEXT, path TEXT, expiry INTEGER,
			isSecure INTEGER, isHttpOnly INTEGER, sameSite INTEGER,
			originAttributes TEXT, lastAccessed INTEGER, creationTime INTEGER
		);
		INSERT INTO moz_cookies VALUES ('.example.com', 'session', 'firefox', '/', 1893456000, 1, 1, 1, '', 2, 1);
		INSERT INTO moz_cookies VALUES ('.container.example', 'container', 'private', '/', 1893456000, 1, 1, 1, '^userContextId=2', 3, 2);
	`);

	const history = new Database(path.join(profileRoot, "places.sqlite"));
	history.pragma("journal_mode = WAL");
	history.pragma("wal_autocheckpoint = 0");
	history.exec(`
		CREATE TABLE moz_places (url TEXT, title TEXT, visit_count INTEGER, last_visit_date INTEGER);
		INSERT INTO moz_places VALUES ('https://example.com/from-firefox', 'Firefox fixture', 3, 1767225600000000);
	`);

	return {
		appData,
		close: () => {
			cookies.close();
			history.close();
		},
	};
}

const CHROMIUM_LOCAL_STORAGE_LOG = "mhvcNRcAAQEAAAAAAAAAAQAAAAEHVkVSU0lPTgExD7RLPC8BAQIAAAAAAAAABgAAAAEYX2h0dHA6Ly9hcHAuZXhhbXBsZQABcGFkUQFhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYgEaX2h0dHA6Ly9hcHAuZXhhbXBsZQABdG9rZW4HAWFiYzEyMwEYX2h0dHA6Ly9hcHAuZXhhbXBsZQABdW5pDwBoAOkAbABsAG8AIAATJwAZX2h0dHA6Ly9hcHAuZXhhbXBsZQABZ29uZQEdTUVUQUFDQ0VTUzpodHRwOi8vYXBwLmV4YW1wbGUJCKS+7YunovAXARdNRVRBOmh0dHA6Ly9hcHAuZXhhbXBsZQsIpL7ti6ei8BcQda79OgV+AAEIAAAAAAAAAAMAAAABGl9odHRwOi8vYXBwLmV4YW1wbGUAAXRva2VuBwFhYmM0NTYBHU1FVEFBQ0NFU1M6aHR0cDovL2FwcC5leGFtcGxlCQidnfiOp6LwFwEXTUVUQTpodHRwOi8vYXBwLmV4YW1wbGULCJ2d+I6novAXEHU=";

function chromiumMicros(iso: string): number {
	return Math.round((Date.parse(iso) / 1_000 + 11_644_473_600) * 1_000_000);
}

function safariSeconds(iso: string): number {
	return Date.parse(iso) / 1_000 - 978_307_200;
}

function safariBinaryCookies(cookies: Array<{
	domain: string;
	name: string;
	value: string;
	path?: string;
	expires: string;
	flags?: number;
}>): Buffer {
	const records = cookies.map((cookie) => {
		const strings = [cookie.domain, cookie.name, cookie.path ?? "/", cookie.value]
			.map((value) => Buffer.from(`${value}\0`, "utf8"));
		const offsets: number[] = [];
		let size = 56;
		for (const value of strings) {
			offsets.push(size);
			size += value.length;
		}
		const record = Buffer.alloc(size);
		record.writeUInt32LE(size, 0);
		record.writeUInt32LE(cookie.flags ?? 0, 8);
		offsets.forEach((offset, index) => record.writeUInt32LE(offset, 16 + index * 4));
		record.writeDoubleLE(safariSeconds(cookie.expires), 40);
		record.writeDoubleLE(safariSeconds("2025-01-01T00:00:00.000Z"), 48);
		strings.forEach((value, index) => value.copy(record, offsets[index]));
		return record;
	});
	const headerSize = 12 + records.length * 4;
	const page = Buffer.alloc(headerSize + records.reduce((total, record) => total + record.length, 0));
	page.writeUInt32BE(0x100, 0);
	page.writeUInt32LE(records.length, 4);
	let recordOffset = headerSize;
	records.forEach((record, index) => {
		page.writeUInt32LE(recordOffset, 8 + index * 4);
		record.copy(page, recordOffset);
		recordOffset += record.length;
	});
	const file = Buffer.alloc(12 + page.length + 8);
	file.write("cook", 0, "ascii");
	file.writeUInt32BE(1, 4);
	file.writeUInt32BE(page.length, 8);
	page.copy(file, 12);
	return file;
}

async function createSafariFixture(root: string): Promise<{ library: string; namedProfileId: string }> {
	const library = path.join(root, "Library");
	const container = path.join(library, "Containers", "com.apple.Safari", "Data", "Library");
	const namedProfileId = "5604E6F5-02ED-4E40-8249-63DE7BC986C8";
	const safariData = path.join(container, "Safari");
	await mkdir(path.join(library, "Safari"), { recursive: true });
	await mkdir(path.join(container, "Cookies"), { recursive: true });
	await mkdir(path.join(safariData, "Profiles", namedProfileId), { recursive: true });
	await mkdir(path.join(
		container,
		"WebKit",
		"WebsiteDataStore",
		namedProfileId.toLowerCase(),
		"Cookies",
	), { recursive: true });

	const tabs = new Database(path.join(safariData, "SafariTabs.db"));
	tabs.exec("CREATE TABLE bookmarks (subtype INTEGER, external_uuid TEXT, title TEXT)");
	tabs.prepare("INSERT INTO bookmarks VALUES (?, ?, ?)").run(2, "DefaultProfile", "Personal browsing");
	tabs.prepare("INSERT INTO bookmarks VALUES (?, ?, ?)").run(2, namedProfileId.toLowerCase(), "Work");
	tabs.close();

	const writeHistory = (file: string, url: string, title: string, visits: number, visitedAt: string) => {
		const database = new Database(file);
		database.exec(`
			CREATE TABLE history_items (id INTEGER PRIMARY KEY, url TEXT, visit_count INTEGER);
			CREATE TABLE history_visits (id INTEGER PRIMARY KEY, history_item INTEGER, visit_time REAL, title TEXT);
		`);
		database.prepare("INSERT INTO history_items VALUES (1, ?, ?)").run(url, visits);
		database.prepare("INSERT INTO history_visits VALUES (1, 1, ?, ?)").run(safariSeconds(visitedAt), title);
		database.close();
	};
	writeHistory(path.join(library, "Safari", "History.db"), "https://webkit.org/from-safari", "Safari history", 4, "2026-03-01T00:00:00.000Z");
	writeHistory(path.join(safariData, "Profiles", namedProfileId, "History.db"), "https://example.com/work", "Work history", 2, "2026-03-02T00:00:00.000Z");

	await writeFile(path.join(container, "Cookies", "Cookies.binarycookies"), safariBinaryCookies([
		{ domain: ".webkit.org", name: "session", value: "safari", expires: "2030-01-01T00:00:00.000Z", flags: 0x25 },
		{ domain: "github.com", name: "__Host-user_session_same_site", value: "safari", expires: "2030-01-01T00:00:00.000Z", flags: 0x3d },
		{ domain: ".webkit.org", name: "expired", value: "old", expires: "2020-01-01T00:00:00.000Z" },
	]));
	await writeFile(path.join(
		container,
		"WebKit",
		"WebsiteDataStore",
		namedProfileId.toLowerCase(),
		"Cookies",
		"Cookies.binarycookies",
	), safariBinaryCookies([
		{ domain: ".example.com", name: "work", value: "named", expires: "2030-01-01T00:00:00.000Z", flags: 0x2c },
	]));
	return { library, namedProfileId };
}

describe("BrowserProfileImportService", () => {
	it.each(["linux", "darwin", "win32"] as const)("uses registered Firefox names and defaults on %s without changing source files", async (platform) => {
		const root = await fixtureRoot();
		const browserRoot = platform === "linux" ? path.join(root, ".mozilla", "firefox")
			: platform === "darwin" ? path.join(root, "Library", "Application Support", "Firefox")
				: path.join(root, "Mozilla", "Firefox");
		const directory = platform === "linux" ? "abc123.Work" : "Profiles/abc123.Work";
		const absolute = path.join(browserRoot, "nested", "xyz.default-release");
		for (const profile of [path.join(browserRoot, directory), absolute]) {
			await mkdir(profile, { recursive: true });
			const db = new Database(path.join(profile, "places.sqlite"));
			db.exec("CREATE TABLE moz_places (url TEXT)");
			db.close();
		}
		const registry = `; Firefox registry\r\n[General]\r\nStartWithLastProfile=1\r\n[Profile0]\r\nName=Client Research\r\nIsRelative=1\r\nPath=${directory}\r\nDefault=1\r\n[Profile1]\r\nName=Personal=Archive\r\nIsRelative=0\r\nPath=${absolute}\r\n`;
		await writeFile(path.join(browserRoot, "profiles.ini"), registry);
		const before = await Promise.all([directory, path.relative(browserRoot, absolute)].map((dir) => readFile(path.join(browserRoot, dir, "places.sqlite"))));
		const stateDir = path.join(root, "ao-state");
		const service = new BrowserProfileImportService({
			stateDir, profileStore: new BrowserProfileStore({ stateDir }), historyStore: new BrowserHistoryStore({ stateDir }),
			platform, homeDir: root, env: { APPDATA: root }, fromPartition: vi.fn(),
		});
		const discovery = await service.discover();
		expect(discovery.sources.find((source) => source.name === "Firefox")?.profiles).toEqual([
			{ id: expect.stringMatching(/^[a-f0-9]{32}$/), name: "Client Research", default: true },
			{ id: expect.stringMatching(/^[a-f0-9]{32}$/), name: "Personal=Archive", default: false },
		]);
		expect(JSON.stringify(discovery)).not.toContain(root);
		expect(await readFile(path.join(browserRoot, "profiles.ini"), "utf8")).toBe(registry);
		expect(await Promise.all([directory, path.relative(browserRoot, absolute)].map((dir) => readFile(path.join(browserRoot, dir, "places.sqlite"))))).toEqual(before);
	});

	it.each(["relative", "absolute", "escape", "symlink"])("validates %s Firefox install defaults and deduplicates registered aliases", async (kind) => {
		const root = await fixtureRoot();
		const browserRoot = path.join(root, ".mozilla", "firefox");
		const profileRoot = path.join(browserRoot, "Profiles", "abc.default-release");
		await mkdir(profileRoot, { recursive: true });
		const db = new Database(path.join(profileRoot, "places.sqlite"));
		db.exec("CREATE TABLE moz_places (url TEXT)");
		db.close();
		await symlink(profileRoot, path.join(browserRoot, "linked"));
		await symlink(profileRoot, path.join(root, "outside"));
		const selected = kind === "relative" ? "Profiles/abc.default-release" : kind === "absolute" ? profileRoot
			: kind === "escape" ? "../../outside" : "linked";
		await writeFile(path.join(browserRoot, "profiles.ini"), `[InstallABC123]\nDefault=${selected}\nLocked=1\n[Profile0]\nName=Client Research\nIsRelative=1\nPath=Profiles/abc.default-release\n[Profile1]\nName=Client Research\nIsRelative=0\nPath=${profileRoot}\n[Profile2]\nName=Client Research\nIsRelative=1\nPath=./Profiles/abc.default-release\n`);
		const stateDir = path.join(root, "ao-state");
		const service = new BrowserProfileImportService({
			stateDir, profileStore: new BrowserProfileStore({ stateDir }), historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "linux", homeDir: root, env: {}, fromPartition: vi.fn(),
		});
		expect((await service.discover()).sources[0]?.profiles).toEqual([
			{ id: expect.stringMatching(/^[a-f0-9]{32}$/), name: "Client Research", default: kind === "relative" || kind === "absolute" },
		]);
	});

	it("accepts absolute Firefox registry paths through a canonical parent alias without changing source files", async () => {
		const root = await fixtureRoot();
		const canonicalHome = path.join(root, "canonical-home");
		const aliasHome = path.join(root, "alias-home");
		const browserRoot = path.join(canonicalHome, ".mozilla", "firefox");
		const profileRoot = path.join(browserRoot, "Profiles", "abc.Work");
		await mkdir(profileRoot, { recursive: true });
		await symlink(canonicalHome, aliasHome);
		const databaseFile = path.join(profileRoot, "places.sqlite");
		const db = new Database(databaseFile);
		db.exec("CREATE TABLE moz_places (url TEXT)");
		db.close();
		const aliasedProfile = path.join(aliasHome, ".mozilla", "firefox", "Profiles", "abc.Work");
		const registryFile = path.join(browserRoot, "profiles.ini");
		await writeFile(registryFile, `[InstallABC123]\nDefault=${aliasedProfile}\nLocked=1\n[Profile0]\nName=Client Research\nIsRelative=0\nPath=${aliasedProfile}\n`);
		const before = await Promise.all([registryFile, databaseFile].map(async (file) => {
			const bytes = await readFile(file);
			return { bytes, hash: createHash("sha256").update(bytes).digest("hex") };
		}));
		const stateDir = path.join(root, "ao-state");
		const service = new BrowserProfileImportService({
			stateDir, profileStore: new BrowserProfileStore({ stateDir }), historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "linux", homeDir: aliasHome, env: {}, fromPartition: vi.fn(),
		});
		const discovery = await service.discover();
		expect(discovery.sources.find((source) => source.name === "Firefox")?.profiles).toEqual([
			{ id: expect.stringMatching(/^[a-f0-9]{32}$/), name: "Client Research", default: true },
		]);
		expect(JSON.stringify(discovery)).not.toContain(root);
		const after = await Promise.all([registryFile, databaseFile].map(async (file) => {
			const bytes = await readFile(file);
			return { bytes, hash: createHash("sha256").update(bytes).digest("hex") };
		}));
		expect(after).toEqual(before);
	});

	it("treats valid Firefox install defaults as authoritative for every discovered profile", async () => {
		const root = await fixtureRoot();
		const browserRoot = path.join(root, ".mozilla", "firefox");
		for (const directory of ["legacy.Legacy", "work.Work", "orphan.default-release"]) {
			const profileRoot = path.join(browserRoot, "Profiles", directory);
			await mkdir(profileRoot, { recursive: true });
			const db = new Database(path.join(profileRoot, "places.sqlite"));
			db.exec("CREATE TABLE moz_places (url TEXT)");
			db.close();
		}
		await writeFile(path.join(browserRoot, "profiles.ini"), "[InstallABC123]\nDefault=Profiles/work.Work\n[InstallDEF456]\nDefault=Profiles/work.Work\n[Profile0]\nName=Legacy\nIsRelative=1\nPath=Profiles/legacy.Legacy\nDefault=1\n[Profile1]\nName=Work\nIsRelative=1\nPath=Profiles/work.Work\n");
		const stateDir = path.join(root, "ao-state");
		const service = new BrowserProfileImportService({
			stateDir, profileStore: new BrowserProfileStore({ stateDir }), historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "linux", homeDir: root, env: {}, fromPartition: vi.fn(),
		});
		const discovery = await service.discover();
		expect(discovery.sources[0]?.profiles).toEqual([
			{ id: expect.stringMatching(/^[a-f0-9]{32}$/), name: "Work", default: true },
			{ id: expect.stringMatching(/^[a-f0-9]{32}$/), name: "default-release", default: false },
			{ id: expect.stringMatching(/^[a-f0-9]{32}$/), name: "Legacy", default: false },
		]);
		expect(JSON.stringify(discovery)).not.toContain(root);
	});

	it.each(["outside", "symlink"])("retains Firefox legacy defaults when the install default is %s", async (kind) => {
		const root = await fixtureRoot();
		const browserRoot = path.join(root, ".mozilla", "firefox");
		for (const directory of ["legacy.Legacy", "work.Work", "orphan.default-release"]) {
			const profileRoot = path.join(browserRoot, "Profiles", directory);
			await mkdir(profileRoot, { recursive: true });
			const db = new Database(path.join(profileRoot, "places.sqlite"));
			db.exec("CREATE TABLE moz_places (url TEXT)");
			db.close();
		}
		const selected = kind === "outside" ? path.join(root, "outside") : path.join(browserRoot, "linked");
		if (kind === "outside") await mkdir(selected);
		else await symlink(path.join(browserRoot, "Profiles", "work.Work"), selected);
		await writeFile(path.join(browserRoot, "profiles.ini"), `[InstallABC123]\nDefault=${selected}\n[Profile0]\nName=Legacy\nIsRelative=1\nPath=Profiles/legacy.Legacy\nDefault=1\n[Profile1]\nName=Work\nIsRelative=1\nPath=Profiles/work.Work\n`);
		const stateDir = path.join(root, "ao-state");
		const service = new BrowserProfileImportService({
			stateDir, profileStore: new BrowserProfileStore({ stateDir }), historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "linux", homeDir: root, env: {}, fromPartition: vi.fn(),
		});
		const discovery = await service.discover();
		expect(discovery.sources[0]?.profiles).toEqual([
			{ id: expect.stringMatching(/^[a-f0-9]{32}$/), name: "default-release", default: true },
			{ id: expect.stringMatching(/^[a-f0-9]{32}$/), name: "Legacy", default: true },
			{ id: expect.stringMatching(/^[a-f0-9]{32}$/), name: "Work", default: false },
		]);
		expect(JSON.stringify(discovery)).not.toContain(root);
	});

	it.each(["missing", "malformed", "oversized", "symlink", "escape", "profile-symlink"])("safely falls back from a %s Firefox registry", async (kind) => {
		const root = await fixtureRoot();
		const browserRoot = path.join(root, ".mozilla", "firefox");
		for (const profile of [path.join(browserRoot, "abc.Work"), path.join(root, "outside")]) {
			await mkdir(profile, { recursive: true });
			const db = new Database(path.join(profile, "places.sqlite"));
			db.exec("CREATE TABLE moz_places (url TEXT)");
			db.close();
		}
		const file = path.join(browserRoot, "profiles.ini");
		if (kind === "malformed") await writeFile(file, "[Profile0\nName=Wrong\nIsRelative=1\nPath=abc.Work\nDefault=1");
		if (kind === "oversized") await writeFile(file, "x".repeat(5 * 1024 * 1024));
		if (kind === "symlink") {
			await writeFile(path.join(root, "registry"), "[Profile0]\nName=Wrong\nIsRelative=1\nPath=abc.Work\nDefault=1");
			await symlink(path.join(root, "registry"), file);
		}
		if (kind === "escape") await writeFile(file, `[Profile0]\nName=Outside\nIsRelative=1\nPath=../../outside\n[Profile1]\nName=Outside absolute\nIsRelative=0\nPath=${path.join(root, "outside")}\n`);
		if (kind === "profile-symlink") {
			await symlink(path.join(root, "outside"), path.join(browserRoot, "linked"));
			await writeFile(file, "[Profile0]\nName=Outside\nIsRelative=1\nPath=linked\n");
		}
		const stateDir = path.join(root, "ao-state");
		const service = new BrowserProfileImportService({
			stateDir, profileStore: new BrowserProfileStore({ stateDir }), historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "linux", homeDir: root, env: {}, fromPartition: vi.fn(),
		});
		expect((await service.discover()).sources[0]?.profiles).toEqual([
			{ id: expect.stringMatching(/^[a-f0-9]{32}$/), name: "Work", default: false },
		]);
	});

	it("does not probe Safari protected data during general discovery or another browser import", async () => {
		const root = await fixtureRoot();
		await createSafariFixture(root);
		const firefox = path.join(root, "Library", "Application Support", "Firefox", "Profiles", "test.default");
		await mkdir(firefox, { recursive: true });
		const db = new Database(path.join(firefox, "places.sqlite"));
		db.exec("CREATE TABLE moz_places (url TEXT, title TEXT, visit_count INTEGER, last_visit_date INTEGER); INSERT INTO moz_places VALUES ('https://example.com', 'Firefox', 1, 1767225600000000)");
		db.close();
		const original = fs.lstat;
		const sourceLstatCalls: string[] = [];
		const sourceLstat = ((file: Parameters<typeof fs.lstat>[0], options: never) => {
			sourceLstatCalls.push(String(file));
			if (String(file).includes("com.apple.Safari")) return Promise.reject(Object.assign(new Error("blocked"), { code: "EPERM" }));
			return original(file, options);
		}) as typeof fs.lstat;
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const service = new BrowserProfileImportService({ stateDir, profileStore, sourceLstat,
			historyStore: new BrowserHistoryStore({ stateDir }), platform: "darwin", homeDir: root, env: {},
			fromPartition: () => ({ cookies: { set: async () => undefined }, clearStorageData: async () => undefined, clearCache: async () => undefined }),
		});
		const discovery = await service.discover();
		expect(discovery.warnings).toBeUndefined();
		expect(discovery.sources).toEqual(expect.arrayContaining([
			expect.objectContaining({ name: "Safari", profilesDeferred: true, profiles: [] }),
			expect.objectContaining({ name: "Firefox" }),
		]));
		expect(sourceLstatCalls).toEqual([]);

		const firefoxSource = discovery.sources.find((source) => source.name === "Firefox")!;
		await expect(service.import({ requestId: "18181818-1818-4818-8818-181818181818", sourceId: firefoxSource.id,
			profileIds: [firefoxSource.profiles[0]!.id], includeCookies: false, includeHistory: true,
			destination: { mode: "merge", name: "Firefox despite Safari" },
		}, vi.fn())).resolves.toMatchObject({ entries: [{ importedHistoryEntries: 1 }] });
		expect(sourceLstatCalls).toEqual([]);

		const safariSource = discovery.sources.find((source) => source.name === "Safari")!;
		await expect(service.discover({ sourceId: safariSource.id })).resolves.toMatchObject({
			sources: [],
			warnings: ["safari-access-denied"],
		});
	});

	it("bounds Safari metadata snapshots and removes discovery staging", async () => {
		const root = await fixtureRoot();
		const { library } = await createSafariFixture(root);
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const service = new BrowserProfileImportService({ stateDir, profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }), platform: "darwin", homeDir: root, env: {},
			fromPartition: () => ({ cookies: { set: async () => undefined }, clearStorageData: async () => undefined, clearCache: async () => undefined }),
		});
		const backup = vi.spyOn(Database.prototype, "backup");
		const shallow = await service.discover();
		await service.discover({ sourceId: shallow.sources[0]!.id });
		expect(backup).toHaveBeenCalledWith(expect.stringContaining(path.join(stateDir, "browser-import-staging")));
		expect(await readdir(path.join(stateDir, "browser-import-staging"))).toEqual([]);
		backup.mockClear();
		await truncate(path.join(library, "Containers", "com.apple.Safari", "Data", "Library", "Safari", "SafariTabs.db"), 256 * 1024 * 1024 + 1);
		const discovery = await service.discover({ sourceId: shallow.sources[0]!.id });
		expect(backup).not.toHaveBeenCalled();
		expect(discovery.sources[0]!.profiles[0]!.name).toBe("Personal");
		expect(await readdir(path.join(stateDir, "browser-import-staging"))).toEqual([]);
	});

	it("discovers Safari profiles only on macOS and keeps their paths private", async () => {
		const root = await fixtureRoot();
		await createSafariFixture(root);
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const createService = (platform: NodeJS.Platform) => new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			platform,
			homeDir: root,
			env: {},
			fromPartition: () => ({ cookies: { set: async () => undefined }, clearStorageData: async () => undefined, clearCache: async () => undefined }),
		});

		expect((await createService("win32").discover()).sources).toEqual([]);
		const darservice = createService("darwin");
		const shallow = await darservice.discover();
		expect(shallow.sources).toEqual([expect.objectContaining({ name: "Safari", profilesDeferred: true, profiles: [] })]);
		const discovery = await darservice.discover({ sourceId: shallow.sources[0]!.id });
		expect(discovery.sources).toEqual([expect.objectContaining({
			name: "Safari",
			family: "safari",
			cookieSupport: "supported",
			profiles: [
				expect.objectContaining({ name: "Personal browsing", default: true }),
				expect.objectContaining({ name: "Work", default: false }),
			],
		})]);
		expect(JSON.stringify(discovery)).not.toContain(root);
	});

	it("imports Safari BinaryCookies and Core Data history into a new profile", async () => {
		const root = await fixtureRoot();
		await createSafariFixture(root);
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const historyStore = new BrowserHistoryStore({ stateDir });
		const importedCookies: Array<{ name?: string; value?: string; domain?: string; sameSite?: string; secure?: boolean; httpOnly?: boolean }> = [];
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore,
			platform: "darwin",
			homeDir: root,
			env: {},
			now: () => new Date("2026-01-01T00:00:00.000Z"),
			fromPartition: () => ({
				cookies: { set: async (cookie) => { importedCookies.push(cookie); } },
				clearStorageData: async () => undefined,
				clearCache: async () => undefined,
			}),
		});
		const shallow = await service.discover();
		const source = (await service.discover({ sourceId: shallow.sources[0]!.id })).sources[0]!;
		const result = await service.import({
			requestId: "15151515-1515-4515-8515-151515151515",
			sourceId: source.id,
			profileIds: [source.profiles[0]!.id],
			includeCookies: true,
			includeHistory: true,
			destination: { mode: "merge", name: "Imported Safari" },
		}, vi.fn());

		expect(importedCookies).toContainEqual(expect.objectContaining({
			name: "session",
			value: "safari",
			domain: ".webkit.org",
			secure: true,
			httpOnly: true,
			sameSite: "no_restriction",
		}));
		expect(importedCookies).toContainEqual(expect.objectContaining({
			name: "__Host-user_session_same_site",
			secure: true,
			httpOnly: true,
			sameSite: "strict",
		}));
		expect(importedCookies.find((cookie) => cookie.name === "__Host-user_session_same_site")).not.toHaveProperty("domain");
		expect(result.entries[0]).toMatchObject({ importedCookies: 2, skippedCookies: 1, importedHistoryEntries: 1 });
		expect(result.entries[0]!.warnings).toContainEqual({ code: "expired-cookies-skipped", count: 1 });
		const profileId = result.entries[0]!.destinationProfile.id;
		expect(await historyStore.suggest(profileId, "webkit")).toEqual([
			{ url: "https://webkit.org/from-safari", title: "Safari history" },
		]);
		expect(await readdir(path.join(stateDir, "browser-import-staging"))).toEqual([]);
	});

	it("imports a named Safari profile from its profile-specific stores", async () => {
		const root = await fixtureRoot();
		await createSafariFixture(root);
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const historyStore = new BrowserHistoryStore({ stateDir });
		const importedCookies: Array<{ name?: string; value?: string; sameSite?: string; secure?: boolean; httpOnly?: boolean }> = [];
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore,
			platform: "darwin",
			homeDir: root,
			env: {},
			now: () => new Date("2026-01-01T00:00:00.000Z"),
			fromPartition: () => ({
				cookies: { set: async (cookie) => { importedCookies.push(cookie); } },
				clearStorageData: async () => undefined,
				clearCache: async () => undefined,
			}),
		});
		const shallow = await service.discover();
		const source = (await service.discover({ sourceId: shallow.sources[0]!.id })).sources[0]!;
		const work = source.profiles.find((profile) => profile.name === "Work")!;
		const result = await service.import({
			requestId: "16161616-1616-4616-8616-161616161616",
			sourceId: source.id,
			profileIds: [work.id],
			includeCookies: true,
			includeHistory: true,
			destination: { mode: "merge", name: "Safari Work" },
		}, vi.fn());

		expect(importedCookies).toEqual([expect.objectContaining({ name: "work", value: "named", sameSite: "lax" })]);
		expect(result.entries[0]).toMatchObject({ importedCookies: 1, importedHistoryEntries: 1 });
		expect(await historyStore.suggest(result.entries[0]!.destinationProfile.id, "work")).toEqual([
			{ url: "https://example.com/work", title: "Work history" },
		]);
	});

	it("rejects malformed Safari cookie files before creating a destination", async () => {
		const root = await fixtureRoot();
		const { library } = await createSafariFixture(root);
		await writeFile(path.join(
			library,
			"Containers",
			"com.apple.Safari",
			"Data",
			"Library",
			"Cookies",
			"Cookies.binarycookies",
		), Buffer.from("cook\0\0\0\x01broken", "binary"));
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "darwin",
			homeDir: root,
			env: {},
			fromPartition: () => ({ cookies: { set: async () => undefined }, clearStorageData: async () => undefined, clearCache: async () => undefined }),
		});
		const shallow = await service.discover();
		const source = (await service.discover({ sourceId: shallow.sources[0]!.id })).sources[0]!;

		await expect(service.import({
			requestId: "17171717-1717-4717-8717-171717171717",
			sourceId: source.id,
			profileIds: [source.profiles[0]!.id],
			includeCookies: true,
			includeHistory: false,
			destination: { mode: "merge", name: "Broken Safari" },
		}, vi.fn())).rejects.toThrow("supported cookie data");
		expect(profileStore.profiles).toEqual([]);
		expect(await readdir(path.join(stateDir, "browser-import-staging"))).toEqual([]);
	});

	it("reads cookies, partitioned cookies and localStorage for Cloud sign-ins without creating a profile or leaving staging files", async () => {
		const root = await fixtureRoot();
		const { localAppData, profileRoot } = await createChromeFixture(root);
		await mkdir(path.join(profileRoot, "Local Storage", "leveldb"), { recursive: true });
		await writeFile(path.join(profileRoot, "Local Storage", "leveldb", "000003.log"), Buffer.from(CHROMIUM_LOCAL_STORAGE_LOG, "base64"));
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const set = vi.fn();
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "win32",
			homeDir: root,
			env: { LOCALAPPDATA: localAppData },
			fromPartition: () => ({ cookies: { set }, clearStorageData: async () => undefined, clearCache: async () => undefined }),
		});
		const source = (await service.discover()).sources[0]!;

		const { cookies, storage } = await service.readSignins(source.id, [source.profiles[0]!.id], new AbortController().signal);

		expect(cookies.map((cookie) => cookie.name)).toContain("session");
		expect(cookies.map((cookie) => cookie.name)).not.toContain("expired");
		expect(cookies.find((cookie) => cookie.name === "partitioned")).toMatchObject({ partitionKey: { topLevelSite: "https://top.example", hasCrossSiteAncestor: true } });
		expect(cookies.find((cookie) => cookie.name === "session")).not.toHaveProperty("partitionKey");
		expect(cookies.every((cookie) => !("dedupeKey" in cookie))).toBe(true);
		expect(storage).toEqual([{ origin: "http://app.example", items: [{ key: "pad", value: "ab".repeat(40) }, { key: "token", value: "abc456" }, { key: "uni", value: "héllo ✓" }] }]);
		expect(set).not.toHaveBeenCalled();
		expect(profileStore.profiles).toEqual([]);
		expect(await readdir(path.join(stateDir, "browser-import-staging"))).toEqual([]);
		await expect(service.readSignins(source.id, ["missing"], new AbortController().signal)).rejects.toThrow("Selected browser profiles are invalid.");
		const cancelled = new AbortController();
		cancelled.abort();
		await expect(service.readSignins(source.id, [source.profiles[0]!.id], cancelled.signal)).rejects.toThrow();
		expect(await readdir(path.join(stateDir, "browser-import-staging"))).toEqual([]);
	});

	it("reads Cloud site data only from the tables and logs the LevelDB MANIFEST lists", async () => {
		const root = await fixtureRoot();
		const { localAppData, profileRoot } = await createChromeFixture(root);
		const leveldb = path.join(profileRoot, "Local Storage", "leveldb");
		await mkdir(leveldb, { recursive: true });
		await writeFile(path.join(leveldb, "000003.log"), Buffer.from(CHROMIUM_LOCAL_STORAGE_LOG, "base64"));
		await writeFile(path.join(leveldb, "000002.ldb"), Buffer.from("a table a compaction replaced"));
		await writeFile(path.join(leveldb, "CURRENT"), "MANIFEST-000004\n");
		await writeFile(path.join(leveldb, "MANIFEST-000004"), Buffer.concat([Buffer.from(CHROMIUM_MANIFEST, "base64"), logRecord(Buffer.from([2, 3]))]));
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "win32",
			homeDir: root,
			env: { LOCALAPPDATA: localAppData },
			fromPartition: () => ({ cookies: { set: vi.fn() }, clearStorageData: async () => undefined, clearCache: async () => undefined }),
		});
		const source = (await service.discover()).sources[0]!;

		const { storage, warnings } = await service.readSignins(source.id, [source.profiles[0]!.id], new AbortController().signal);

		expect(storage.map((origin) => origin.origin)).toEqual(["http://app.example"]);
		expect(warnings.map((warning) => warning.code)).not.toContain("local-storage-skipped");

		const level0Table = (number: number) => Buffer.concat([Buffer.from([7, 0, number, 0]), key("a"), key("z")]);
		await writeFile(path.join(leveldb, "MANIFEST-000004"), Buffer.concat([Buffer.from(CHROMIUM_MANIFEST, "base64"), logRecord(Buffer.concat([Buffer.from([2, 3]), level0Table(7)]))]));
		const tableMissing = await service.readSignins(source.id, [source.profiles[0]!.id], new AbortController().signal);
		expect(tableMissing.storage).toEqual([]);
		expect(tableMissing.warnings).toContainEqual({ code: "local-storage-skipped" });

		await writeFile(path.join(leveldb, "CURRENT"), "MANIFEST-000009\n");
		const listedGone = await service.readSignins(source.id, [source.profiles[0]!.id], new AbortController().signal);
		expect(listedGone.warnings).toContainEqual({ code: "local-storage-skipped", count: 1 });
	});

	it.each(["no cookie database", "an empty cookie database", "only plain cookies"] as const)("reads Cloud site data from a macOS Chrome profile with %s without asking for the Safe Storage key", async (cookieState) => {
		const root = await fixtureRoot();
		const userData = path.join(root, "Library", "Application Support", "Google", "Chrome");
		const profileRoot = path.join(userData, "Default");
		await mkdir(path.join(profileRoot, "Local Storage", "leveldb"), { recursive: true });
		await mkdir(path.join(profileRoot, "Network"), { recursive: true });
		if (cookieState !== "no cookie database") {
			const cookies = new Database(path.join(profileRoot, "Network", "Cookies"));
			cookies.exec("CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, last_access_utc INTEGER, creation_utc INTEGER)");
			const future = chromiumMicros("2030-01-01T00:00:00.000Z");
			if (cookieState === "only plain cookies") {
				cookies.prepare("INSERT INTO cookies VALUES ('.example.com', 'plain', 'v', x'', '/', ?, 1, 1, 1, ?, ?)").run(future, future, future);
			}
			cookies.close();
		}
		await writeFile(path.join(userData, "Local State"), JSON.stringify({ profile: { info_cache: { Default: { name: "Personal" } } } }));
		const history = new Database(path.join(profileRoot, "History"));
		history.exec("CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER)");
		history.close();
		await writeFile(path.join(profileRoot, "Local Storage", "leveldb", "000003.log"), Buffer.from(CHROMIUM_LOCAL_STORAGE_LOG, "base64"));
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "darwin",
			homeDir: root,
			env: {},
			fromPartition: () => ({ cookies: { set: vi.fn() }, clearStorageData: async () => undefined, clearCache: async () => undefined }),
		});
		const source = (await service.discover()).sources.find((candidate) => candidate.name === "Google Chrome")!;

		const read = await service.readSignins(source.id, [source.profiles[0]!.id], new AbortController().signal);

		expect(read.cookies.map((cookie) => cookie.name)).toEqual(cookieState === "only plain cookies" ? ["plain"] : []);
		expect(read.storage.map((origin) => origin.origin)).toEqual(["http://app.example"]);
	});

	it.skipIf(!CAN_DENY_READS)("keeps Cloud sign-in cookies when the profile's site data cannot be opened", async () => {
		const root = await fixtureRoot();
		const { localAppData, profileRoot } = await createChromeFixture(root);
		const leveldb = path.join(profileRoot, "Local Storage", "leveldb");
		await mkdir(leveldb, { recursive: true });
		await writeFile(path.join(leveldb, "000003.log"), Buffer.from(CHROMIUM_LOCAL_STORAGE_LOG, "base64"));
		await chmod(leveldb, 0o000);
		try {
			const stateDir = path.join(root, "ao-state");
			const profileStore = new BrowserProfileStore({ stateDir });
			await profileStore.load();
			const service = new BrowserProfileImportService({
				stateDir,
				profileStore,
				historyStore: new BrowserHistoryStore({ stateDir }),
				platform: "win32",
				homeDir: root,
				env: { LOCALAPPDATA: localAppData },
				fromPartition: () => ({ cookies: { set: vi.fn() }, clearStorageData: async () => undefined, clearCache: async () => undefined }),
			});
			const source = (await service.discover()).sources[0]!;

			const read = await service.readSignins(source.id, [source.profiles[0]!.id], new AbortController().signal);

			expect(read.cookies.map((cookie) => cookie.name)).toContain("session");
			expect(read.storage).toEqual([]);
			expect(read.warnings).toContainEqual({ code: "local-storage-skipped" });
		} finally {
			await chmod(leveldb, 0o700);
		}
	});

	it("reads Firefox partitioned cookies and localStorage for Cloud sign-ins, but no container data", async () => {
		const root = await fixtureRoot();
		const fixture = await createLiveFirefoxFixture(root);
		try {
			const profileRoot = path.join(fixture.appData, "Mozilla", "Firefox", "Profiles", "fixture.default-release");
			const cookies = new Database(path.join(profileRoot, "cookies.sqlite"));
			cookies.exec(`INSERT INTO moz_cookies VALUES ('embed.example', 'chip', 'p', '/', 1893456000, 1, 0, 0, '^partitionKey=%28https%2Ctop.example%29', 4, 3)`);
			cookies.exec(`INSERT INTO moz_cookies VALUES ('sub.top.example', 'ported', 'p', '/', 1893456000, 1, 0, 0, '^partitionKey=%28https%2Ctop.example%2C8443%29', 5, 4)`);
			cookies.exec(`INSERT INTO moz_cookies VALUES ('10.0.0.2', 'ip', 'p', '/', 1893456000, 1, 0, 0, '^partitionKey=%28https%2C10.0.0.1%29', 6, 5)`);
			cookies.close();
			const writeStorage = async (directory: string, rows: Array<[string, Buffer, number, number]>) => {
				await mkdir(path.join(profileRoot, "storage", "default", directory, "ls"), { recursive: true });
				const data = new Database(path.join(profileRoot, "storage", "default", directory, "ls", "data.sqlite"));
				data.exec("CREATE TABLE data (key TEXT PRIMARY KEY, utf16_length INTEGER, conversion_type INTEGER, compression_type INTEGER, last_access_time INTEGER, value BLOB)");
				const insert = data.prepare("INSERT INTO data VALUES (?, 0, ?, ?, 0, ?)");
				for (const [key, value, conversion, compression] of rows) insert.run(key, conversion, compression, value);
				data.close();
			};
			await writeStorage("https+++app.example.com", [
				["token", Buffer.from("tok-✓"), 1, 0],
				["packed", Buffer.from([10, 0x00, 0x61, 0x15, 0x01]), 1, 1],
				["lone", Buffer.from([0x01, 0xd8]), 0, 0],
				["future", Buffer.from("zstd?"), 1, 2],
			]);
			await writeStorage("https+++app.example.com^userContextId=2", [["token", Buffer.from("container"), 1, 0]]);
			await writeStorage("moz-extension+++abc", [["x", Buffer.from("y"), 1, 0]]);
			await writeStorage("https+++denied.example", [["x", Buffer.from("y"), 1, 0]]);
			const deniedDirectory = path.join(profileRoot, "storage", "default", "https+++denied.example", "ls");
			const denied = CAN_DENY_READS;
			if (denied) await chmod(deniedDirectory, 0o000);
			const stateDir = path.join(root, "ao-state");
			const profileStore = new BrowserProfileStore({ stateDir });
			await profileStore.load();
			const service = new BrowserProfileImportService({
				stateDir,
				profileStore,
				historyStore: new BrowserHistoryStore({ stateDir }),
				platform: "win32",
				homeDir: root,
				env: { APPDATA: fixture.appData },
				now: () => new Date("2026-01-01T00:00:00.000Z"),
				fromPartition: () => ({ cookies: { set: vi.fn() }, clearStorageData: async () => undefined, clearCache: async () => undefined }),
			});
			const source = (await service.discover()).sources[0]!;

			const read = await service.readSignins(source.id, [source.profiles[0]!.id], new AbortController().signal).finally(() => chmod(deniedDirectory, 0o700));

			if (denied) expect(read.warnings).toContainEqual({ code: "local-storage-skipped", count: 1 });
			expect(read.cookies.map((cookie) => cookie.name).sort()).toEqual(["chip", "ip", "ported", "session"]);
			expect(read.cookies.find((cookie) => cookie.name === "chip")?.partitionKey).toEqual({ topLevelSite: "https://top.example", hasCrossSiteAncestor: true });
			expect(read.cookies.find((cookie) => cookie.name === "ported")?.partitionKey).toEqual({ topLevelSite: "https://top.example", hasCrossSiteAncestor: false });
			expect(read.cookies.find((cookie) => cookie.name === "ip")?.partitionKey).toEqual({ topLevelSite: "https://10.0.0.1", hasCrossSiteAncestor: true });
			expect(read.warnings).toContainEqual({ code: "isolated-cookies-skipped", count: 1 });
			expect(read.storage.find((origin) => origin.origin === "https://app.example.com")).toEqual({ origin: "https://app.example.com", items: [{ key: "lone", value: "\ud801" }, { key: "packed", value: "aaaaaaaaaa" }, { key: "token", value: "tok-✓" }] });
			expect(read.storage.map((origin) => origin.origin)).toEqual(denied ? ["https://app.example.com"] : ["https://app.example.com", "https://denied.example"]);
		} finally {
			fixture.close();
		}
	});

	it("retries when a Chromium SQLite backup resolves without creating its snapshot", async () => {
		const root = await fixtureRoot();
		const { localAppData } = await createChromeFixture(root);
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const backup = vi.spyOn(Database.prototype, "backup");
		backup.mockImplementationOnce(async () => 0);
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "win32",
			homeDir: root,
			env: { LOCALAPPDATA: localAppData },
			fromPartition: () => ({ cookies: { set: async () => undefined }, clearStorageData: async () => undefined, clearCache: async () => undefined }),
		});
		const source = (await service.discover()).sources[0]!;

		const result = await service.import({
			requestId: "19191919-1919-4919-8919-191919191919",
			sourceId: source.id,
			profileIds: [source.profiles[0]!.id],
			includeCookies: false,
			includeHistory: true,
			destination: { mode: "merge", name: "Retried Chrome" },
		}, vi.fn());

		expect(backup).toHaveBeenCalledTimes(2);
		expect(result.entries[0]).toMatchObject({ importedHistoryEntries: 2 });
		expect(await readdir(path.join(stateDir, "browser-import-staging"))).toEqual([]);
	});

	it("falls back to copying the database files when a Chromium SQLite backup rejects", async () => {
		const root = await fixtureRoot();
		const { localAppData } = await createChromeFixture(root);
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const backup = vi.spyOn(Database.prototype, "backup");
		backup.mockRejectedValueOnce(new Error("SQLITE_BUSY: database is locked"));
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "win32",
			homeDir: root,
			env: { LOCALAPPDATA: localAppData },
			fromPartition: () => ({ cookies: { set: async () => undefined }, clearStorageData: async () => undefined, clearCache: async () => undefined }),
		});
		const source = (await service.discover()).sources[0]!;

		const result = await service.import({
			requestId: "21212121-2121-4121-8121-212121212121",
			sourceId: source.id,
			profileIds: [source.profiles[0]!.id],
			includeCookies: false,
			includeHistory: true,
			destination: { mode: "merge", name: "Retried Busy Chrome" },
		}, vi.fn());

		expect(backup).toHaveBeenCalledTimes(2);
		expect(result.entries[0]).toMatchObject({ importedHistoryEntries: 2 });
		expect(await readdir(path.join(stateDir, "browser-import-staging"))).toEqual([]);
	});

	it("returns an actionable Chromium snapshot error when retry cannot create the temporary database copy", async () => {
		const root = await fixtureRoot();
		const { localAppData } = await createChromeFixture(root);
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		vi.spyOn(Database.prototype, "backup").mockResolvedValue(0);
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "win32",
			homeDir: root,
			env: { LOCALAPPDATA: localAppData },
			fromPartition: () => ({ cookies: { set: async () => undefined }, clearStorageData: async () => undefined, clearCache: async () => undefined }),
		});
		const source = (await service.discover()).sources[0]!;

		await expect(service.import({
			requestId: "20202020-2020-4020-8020-202020202020",
			sourceId: source.id,
			profileIds: [source.profiles[0]!.id],
			includeCookies: false,
			includeHistory: true,
			destination: { mode: "merge", name: "Broken Chrome Snapshot" },
		}, vi.fn())).rejects.toThrow("Orchestrator couldn't create a temporary copy of Google Chrome's profile database");
		expect(profileStore.profiles).toEqual([]);
		expect(await readdir(path.join(stateDir, "browser-import-staging"))).toEqual([]);
	});

	it("returns an actionable Chromium snapshot error when backup rejects after retry", async () => {
		const root = await fixtureRoot();
		const { localAppData } = await createChromeFixture(root);
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const backup = vi.spyOn(Database.prototype, "backup").mockRejectedValue(new Error("SQLITE_BUSY: database is locked"));
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "win32",
			homeDir: root,
			env: { LOCALAPPDATA: localAppData },
			fromPartition: () => ({ cookies: { set: async () => undefined }, clearStorageData: async () => undefined, clearCache: async () => undefined }),
		});
		const source = (await service.discover()).sources[0]!;

		await expect(service.import({
			requestId: "22222222-2222-4222-8222-222222222222",
			sourceId: source.id,
			profileIds: [source.profiles[0]!.id],
			includeCookies: false,
			includeHistory: true,
			destination: { mode: "merge", name: "Busy Chrome Snapshot" },
		}, vi.fn())).rejects.toThrow("Orchestrator couldn't create a temporary copy of Google Chrome's profile database");
		// One live backup, then one per file-copy attempt.
		expect(backup).toHaveBeenCalledTimes(4);
		expect(profileStore.profiles).toEqual([]);
		expect(await readdir(path.join(stateDir, "browser-import-staging"))).toEqual([]);
	});

	it("imports from a running Chromium browser that holds its databases in exclusive locking mode", async () => {
		const root = await fixtureRoot();
		const { localAppData, profileRoot } = await createChromeFixture(root);
		// Chromium opens History and Cookies with locking_mode=EXCLUSIVE, so no
		// other SQLite connection can read them until the browser exits.
		const locks = ["History", path.join("Network", "Cookies")].map((relative) => {
			const database = new Database(path.join(profileRoot, relative));
			database.pragma("locking_mode = EXCLUSIVE");
			database.exec("BEGIN IMMEDIATE; COMMIT;");
			return database;
		});
		try {
			const probe = new Database(path.join(profileRoot, "History"), { readonly: true, timeout: 0 });
			expect(() => probe.prepare("SELECT COUNT(*) FROM urls").get()).toThrow(/locked/);
			probe.close();

			const stateDir = path.join(root, "ao-state");
			const profileStore = new BrowserProfileStore({ stateDir });
			await profileStore.load();
			const cookies = vi.fn(async () => undefined);
			const service = new BrowserProfileImportService({
				stateDir,
				profileStore,
				historyStore: new BrowserHistoryStore({ stateDir }),
				platform: "win32",
				homeDir: root,
				env: { LOCALAPPDATA: localAppData },
				now: () => new Date("2026-01-01T00:00:00.000Z"),
				fromPartition: () => ({ cookies: { set: cookies }, clearStorageData: async () => undefined, clearCache: async () => undefined }),
			});
			const source = (await service.discover()).sources[0]!;

			const result = await service.import({
				requestId: "23232323-2323-4323-8323-232323232323",
				sourceId: source.id,
				profileIds: [source.profiles[0]!.id],
				includeCookies: true,
				includeHistory: true,
				destination: { mode: "merge", name: "Running Chrome" },
			}, vi.fn());

			expect(result.entries[0]).toMatchObject({ importedHistoryEntries: 2 });
			expect(result.entries[0]!.importedCookies).toBeGreaterThan(0);
			expect(cookies).toHaveBeenCalledWith(expect.objectContaining({ name: "session", value: "usable" }));
			expect(await readdir(path.join(stateDir, "browser-import-staging"))).toEqual([]);
		} finally {
			for (const lock of locks) lock.close();
		}
	});

	it("removes Chromium v24's domain hash from decrypted Windows cookie values", () => {
		const host = ".example.com";
		const key = Buffer.alloc(32, 0x11);
		const nonce = Buffer.alloc(12, 0x22);
		const cipher = createCipheriv("aes-256-gcm", key, nonce);
		const plaintext = Buffer.concat([
			createHash("sha256").update(host).digest(),
			Buffer.from("usable-cookie-value"),
		]);
		const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
		const encrypted = Buffer.concat([Buffer.from("v10"), nonce, ciphertext, cipher.getAuthTag()]);

		expect(decryptWindowsChromiumCookie(encrypted, key, host)).toBe("usable-cookie-value");
		expect(decryptWindowsChromiumCookie(encrypted, key, ".wrong.example")).not.toBe("usable-cookie-value");
	});

	it("imports a transaction-consistent Firefox snapshot while the source databases are open", async () => {
		const root = await fixtureRoot();
		const fixture = await createLiveFirefoxFixture(root);
		try {
			const stateDir = path.join(root, "ao-state");
			const profileStore = new BrowserProfileStore({ stateDir });
			await profileStore.load();
			const historyStore = new BrowserHistoryStore({ stateDir });
			const cookies = vi.fn(async () => undefined);
			const service = new BrowserProfileImportService({
				stateDir,
				profileStore,
				historyStore,
				platform: "win32",
				homeDir: root,
				env: { APPDATA: fixture.appData },
				now: () => new Date("2026-01-01T00:00:00.000Z"),
				fromPartition: () => ({
					cookies: { set: cookies },
					clearStorageData: async () => undefined,
					clearCache: async () => undefined,
				}),
			});
			const source = (await service.discover()).sources[0]!;
			expect(source).toMatchObject({ name: "Firefox", family: "firefox" });

			const result = await service.import({
				requestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
				sourceId: source.id,
				profileIds: [source.profiles[0]!.id],
				includeCookies: true,
				includeHistory: true,
				destination: { mode: "merge", name: "Imported Firefox" },
			}, vi.fn());

			expect(result.entries[0]).toMatchObject({
				importedCookies: 1,
				importedHistoryEntries: 1,
				skippedCookies: 1,
			});
			expect(result.entries[0]!.warnings).toContainEqual({ code: "isolated-cookies-skipped", count: 1 });
			expect(cookies).toHaveBeenCalledWith(expect.objectContaining({
				name: "session",
				value: "firefox",
			}));
		} finally {
			fixture.close();
		}
	});

	it("imports legacy Firefox cookies without creating WAL sidecars in the closed profile", async () => {
		const root = await fixtureRoot();
		const appData = path.join(root, "roaming");
		const profileRoot = path.join(appData, "Mozilla", "Firefox", "Profiles", "legacy.default-release");
		await mkdir(profileRoot, { recursive: true });
		const database = new Database(path.join(profileRoot, "cookies.sqlite"));
		database.pragma("journal_mode = WAL");
		database.exec(`
			CREATE TABLE moz_cookies (
				host TEXT, name TEXT, value TEXT, path TEXT, expiry INTEGER,
				isSecure INTEGER, isHttpOnly INTEGER, originAttributes TEXT,
				lastAccessed INTEGER, creationTime INTEGER
			);
			INSERT INTO moz_cookies VALUES ('.example.com', 'legacy', 'value', '/', 1893456000, 1, 1, '', 2, 1);
		`);
		database.close();
		expect(await readdir(profileRoot)).toEqual(["cookies.sqlite"]);
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const setCookie = vi.fn(async () => undefined);
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "win32",
			homeDir: root,
			env: { APPDATA: appData },
			now: () => new Date("2026-01-01T00:00:00.000Z"),
			fromPartition: () => ({
				cookies: { set: setCookie },
				clearStorageData: async () => undefined,
				clearCache: async () => undefined,
			}),
		});
		const source = (await service.discover()).sources[0]!;
		const result = await service.import({
			requestId: "abababab-abab-4bab-8bab-abababababab",
			sourceId: source.id,
			profileIds: [source.profiles[0]!.id],
			includeCookies: true,
			includeHistory: false,
			destination: { mode: "merge", name: "Legacy Firefox" },
		}, vi.fn());

		expect(await readdir(profileRoot)).toEqual(["cookies.sqlite"]);
		expect(setCookie).toHaveBeenCalledWith(expect.objectContaining({ name: "legacy", sameSite: "unspecified" }));
		expect(result.entries[0]!.warnings).toContainEqual({ code: "cookie-attributes-defaulted", count: 1 });
	});

	it.each([
		{
			schema: 16,
			rows: [
				"('.example.com', 'live', 'keep', '/', 1893456000000, 1, 1, 1, '', 3, 1)",
				"('.example.com', 'far', 'keep', '/', 9223372036854775, 1, 1, 1, '', 2, 1)",
				"('.example.com', 'session', 'keep', '/', 0, 1, 1, 1, '', 1, 1)",
				"('.example.com', 'expired', 'drop', '/', 1735689600000, 1, 1, 1, '', 0, 1)",
			],
			expected: [["far", 9223372036854.775], ["live", 1893456000], ["session", undefined]],
		},
		{
			schema: 15,
			rows: [
				"('.example.com', 'live', 'keep', '/', 1893456000, 1, 1, 1, '', 2, 1)",
				"('.example.com', 'session', 'keep', '/', 0, 1, 1, 1, '', 1, 1)",
				"('.example.com', 'expired', 'drop', '/', 1735689600, 1, 1, 1, '', 0, 1)",
			],
			expected: [["live", 1893456000], ["session", undefined]],
		},
	])("reads Firefox schema $schema cookie expiry in that schema's unit", async ({ schema, rows, expected }) => {
		const root = await fixtureRoot();
		const appData = path.join(root, "roaming");
		const profileRoot = path.join(appData, "Mozilla", "Firefox", "Profiles", "current.default-release");
		await mkdir(profileRoot, { recursive: true });
		const database = new Database(path.join(profileRoot, "cookies.sqlite"));
		database.exec(`
			CREATE TABLE moz_cookies (
				host TEXT, name TEXT, value TEXT, path TEXT, expiry INTEGER,
				isSecure INTEGER, isHttpOnly INTEGER, sameSite INTEGER, originAttributes TEXT,
				lastAccessed INTEGER, creationTime INTEGER
			);
			INSERT INTO moz_cookies VALUES ${rows.join(", ")};
			PRAGMA user_version = ${schema};
		`);
		database.close();
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const setCookie = vi.fn(async (_details: Electron.CookiesSetDetails) => undefined);
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "win32",
			homeDir: root,
			env: { APPDATA: appData },
			now: () => new Date("2026-01-01T00:00:00.000Z"),
			fromPartition: () => ({
				cookies: { set: setCookie },
				clearStorageData: async () => undefined,
				clearCache: async () => undefined,
			}),
		});
		const source = (await service.discover()).sources[0]!;
		const result = await service.import({
			requestId: "efefefef-efef-4fef-8fef-efefefefefef",
			sourceId: source.id,
			profileIds: [source.profiles[0]!.id],
			includeCookies: true,
			includeHistory: false,
			destination: { mode: "merge", name: "Current Firefox" },
		}, vi.fn());

		expect(setCookie.mock.calls.map(([details]) => [details.name, details.expirationDate]).sort()).toEqual(expected);
		expect(result.entries[0]!.warnings).toContainEqual({ code: "expired-cookies-skipped", count: 1 });
	});

	it("leaves anti-bot cookies behind, since they only work in the browser that earned them", async () => {
		const root = await fixtureRoot();
		const appData = path.join(root, "roaming");
		const profileRoot = path.join(appData, "Mozilla", "Firefox", "Profiles", "legacy.default-release");
		await mkdir(profileRoot, { recursive: true });
		const database = new Database(path.join(profileRoot, "cookies.sqlite"));
		database.exec(`
			CREATE TABLE moz_cookies (
				host TEXT, name TEXT, value TEXT, path TEXT, expiry INTEGER,
				isSecure INTEGER, isHttpOnly INTEGER, originAttributes TEXT,
				lastAccessed INTEGER, creationTime INTEGER
			);
			INSERT INTO moz_cookies VALUES ('.example.com', 'session', 'keep', '/', 1893456000, 1, 1, '', 2, 1);
			INSERT INTO moz_cookies VALUES ('.example.com', 'cf_clearance', 'drop', '/', 1893456000, 1, 1, '', 2, 1);
			INSERT INTO moz_cookies VALUES ('.example.com', '__cf_bm', 'drop', '/', 1893456000, 1, 1, '', 2, 1);
			INSERT INTO moz_cookies VALUES ('.example.com', 'datadome', 'drop', '/', 1893456000, 1, 1, '', 2, 1);
			INSERT INTO moz_cookies VALUES ('.example.com', '_abck', 'drop', '/', 1893456000, 1, 1, '', 2, 1);
		`);
		database.close();
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const setCookie = vi.fn(async (_details: Electron.CookiesSetDetails) => undefined);
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "win32",
			homeDir: root,
			env: { APPDATA: appData },
			now: () => new Date("2026-01-01T00:00:00.000Z"),
			fromPartition: () => ({
				cookies: { set: setCookie },
				clearStorageData: async () => undefined,
				clearCache: async () => undefined,
			}),
		});
		const source = (await service.discover()).sources[0]!;
		await service.import({
			requestId: "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd",
			sourceId: source.id,
			profileIds: [source.profiles[0]!.id],
			includeCookies: true,
			includeHistory: false,
			destination: { mode: "merge", name: "Anti-bot" },
		}, vi.fn());

		expect(setCookie.mock.calls.map(([details]) => details.name)).toEqual(["session"]);
	});

	it.each([0, 2, 5_000, 5_002])("imports only visited Firefox places and counts truncation with %i visited URLs", async (visitedCount) => {
		const root = await fixtureRoot();
		const profileRoot = path.join(root, ".mozilla", "firefox", "fixture.default-release");
		await mkdir(profileRoot, { recursive: true });
		const historyFile = path.join(profileRoot, "places.sqlite");
		const database = new Database(historyFile);
		try {
			database.exec(`
				CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_date INTEGER);
				CREATE TABLE moz_bookmarks (id INTEGER PRIMARY KEY, fk INTEGER);
				INSERT INTO moz_places VALUES (1, 'https://never-visited.example/', 'Never visited', 0, NULL);
				INSERT INTO moz_places VALUES (2, 'https://cleared.example/', 'Cleared history', 4, 1767225600000000);
				INSERT INTO moz_bookmarks VALUES (1, 1), (2, 2);
				UPDATE moz_places SET visit_count = 0, last_visit_date = NULL WHERE id = 2;
				INSERT INTO moz_places VALUES (3, 'about:config', 'Internal page', 1, 1767225600000000);
			`);
			const insert = database.prepare("INSERT INTO moz_places (url, title, visit_count, last_visit_date) VALUES (?, ?, ?, ?)");
			database.exec("BEGIN");
			for (let index = 0; index < visitedCount; index += 1) {
				insert.run(`https://visited.example/${index}`, `Visited ${index}`, 3, 1767225600000000 + index * 1_000_000);
			}
			if (visitedCount > 0) database.prepare("INSERT INTO moz_bookmarks (fk) VALUES (?)").run(visitedCount + 3);
			database.exec("COMMIT");
		} finally {
			database.close();
		}
		const original = await readFile(historyFile);
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const historyStore = new BrowserHistoryStore({ stateDir });
		const setCookie = vi.fn(async () => undefined);
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore,
			platform: "linux",
			homeDir: root,
			env: {},
			fromPartition: () => ({ cookies: { set: setCookie }, clearStorageData: async () => undefined, clearCache: async () => undefined }),
		});
		const source = (await service.discover()).sources.find((source) => source.family === "firefox")!;
		const result = await service.import({
			requestId: "abababab-abab-4bab-8bab-abababababab",
			sourceId: source.id,
			profileIds: [source.profiles[0]!.id],
			includeCookies: false,
			includeHistory: true,
			destination: { mode: "merge", name: "Visited Firefox history" },
		}, vi.fn());

		expect(result.entries[0]).toMatchObject({
			importedCookies: 0,
			importedHistoryEntries: Math.min(visitedCount, 5_000),
			warnings: visitedCount > 5_000 ? [{ code: "history-limit-truncated", count: visitedCount - 5_000 }] : [],
		});
		const profileId = profileStore.profiles[0]!.id;
		for (const store of [historyStore, new BrowserHistoryStore({ stateDir })]) {
			expect(await store.suggest(profileId, "never-visited.example")).toEqual([]);
			expect(await store.suggest(profileId, "cleared.example")).toEqual([]);
			if (visitedCount > 0) {
				expect(await store.suggest(profileId, `https://visited.example/${visitedCount - 1}`)).toEqual([
					expect.objectContaining({ url: `https://visited.example/${visitedCount - 1}`, title: `Visited ${visitedCount - 1}` }),
				]);
			}
		}
		expect(setCookie).not.toHaveBeenCalled();
		expect(await readFile(historyFile)).toEqual(original);
	});

	it.each([1, 4_999, 5_000, 5_001])("preserves %i reload-only Firefox places across the history limit", async (reloadCount) => {
		const root = await fixtureRoot();
		const profileRoot = path.join(root, ".mozilla", "firefox", "fixture.default-release");
		await mkdir(profileRoot, { recursive: true });
		const historyFile = path.join(profileRoot, "places.sqlite");
		const database = new Database(historyFile);
		try {
			database.exec(`
				CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_date INTEGER);
				CREATE TABLE moz_bookmarks (id INTEGER PRIMARY KEY, fk INTEGER);
				INSERT INTO moz_places VALUES (1, 'https://never-visited.example/', 'Never visited', 0, NULL);
				INSERT INTO moz_places VALUES (2, 'https://cleared.example/', 'Cleared history', 0, NULL);
				INSERT INTO moz_places VALUES (3, 'https://visited.example/', 'Normal visit', 3, 1767225599000000);
				INSERT INTO moz_bookmarks VALUES (1, 1), (2, 2), (3, 3);
			`);
			const insert = database.prepare("INSERT INTO moz_places (url, title, visit_count, last_visit_date) VALUES (?, ?, 0, ?)");
			database.exec("BEGIN");
			for (let index = 0; index < reloadCount; index += 1) {
				insert.run(`https://reload.example/${index}`, `Reload ${index}`, 1767225600000000 + index * 1_000_000);
			}
			database.prepare("INSERT INTO moz_bookmarks (fk) VALUES (?)").run(reloadCount + 3);
			database.exec("COMMIT");
		} finally {
			database.close();
		}
		const original = await readFile(historyFile);
		const sourceFiles = await readdir(profileRoot);
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const historyStore = new BrowserHistoryStore({ stateDir });
		const setCookie = vi.fn(async () => undefined);
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore,
			platform: "linux",
			homeDir: root,
			env: {},
			fromPartition: () => ({ cookies: { set: setCookie }, clearStorageData: async () => undefined, clearCache: async () => undefined }),
		});
		const source = (await service.discover()).sources.find((source) => source.family === "firefox")!;
		const result = await service.import({
			requestId: "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd",
			sourceId: source.id,
			profileIds: [source.profiles[0]!.id],
			includeCookies: false,
			includeHistory: true,
			destination: { mode: "merge", name: "Reload-only Firefox history" },
		}, vi.fn());

		expect(result.entries[0]).toMatchObject({
			importedHistoryEntries: Math.min(reloadCount + 1, 5_000),
			warnings: reloadCount + 1 > 5_000 ? [{ code: "history-limit-truncated", count: reloadCount + 1 - 5_000 }] : [],
		});
		const profileId = profileStore.profiles[0]!.id;
		const expected = Array.from({ length: Math.min(reloadCount, 5_000) }, (_, offset) => {
			const index = reloadCount - 1 - offset;
			return {
				url: `https://reload.example/${index}`,
				title: `Reload ${index}`,
				visitCount: 1,
				lastVisited: new Date(1767225600000 + index * 1_000).toISOString(),
			};
		});
		if (reloadCount < 5_000) expected.push({ url: "https://visited.example/", title: "Normal visit", visitCount: 3, lastVisited: "2025-12-31T23:59:59.000Z" });
		expect(JSON.parse(await readFile(path.join(stateDir, "browser-history", `${profileId}.json`), "utf8")).entries).toEqual(expected);
		for (const store of [historyStore, new BrowserHistoryStore({ stateDir })]) {
			expect(await store.suggest(profileId, "reload.example")).toHaveLength(Math.min(reloadCount, 8));
			expect(await store.suggest(profileId, "never-visited.example")).toEqual([]);
			expect(await store.suggest(profileId, "cleared.example")).toEqual([]);
		}
		expect(setCookie).not.toHaveBeenCalled();
		expect(await readFile(historyFile)).toEqual(original);
		expect(await readdir(profileRoot)).toEqual(sourceFiles);
	});

	it("imports Firefox history when a detected profile has an empty cookie database", async () => {
		const root = await fixtureRoot();
		const appData = path.join(root, "roaming");
		const profileRoot = path.join(appData, "Mozilla", "Firefox", "Profiles", "fixture.default-release");
		await mkdir(profileRoot, { recursive: true });
		new Database(path.join(profileRoot, "cookies.sqlite")).close();
		const history = new Database(path.join(profileRoot, "places.sqlite"));
		history.exec(`
			CREATE TABLE moz_places (url TEXT, title TEXT, visit_count INTEGER, last_visit_date INTEGER);
			INSERT INTO moz_places VALUES ('https://example.com/from-firefox', 'Firefox fixture', 3, 1767225600000000);
		`);
		history.close();

		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const setCookie = vi.fn(async () => undefined);
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "win32",
			homeDir: root,
			env: { APPDATA: appData },
			fromPartition: () => ({
				cookies: { set: setCookie },
				clearStorageData: async () => undefined,
				clearCache: async () => undefined,
			}),
		});
		const source = (await service.discover()).sources[0]!;
		const result = await service.import({
			requestId: "abababab-abab-4bab-8bab-abababababab",
			sourceId: source.id,
			profileIds: [source.profiles[0]!.id],
			includeCookies: true,
			includeHistory: true,
			destination: { mode: "merge", name: "History-only Firefox" },
		}, vi.fn());

		expect(result.entries[0]).toMatchObject({
			importedCookies: 0,
			importedHistoryEntries: 1,
			warnings: [expect.objectContaining({ code: "cookie-database-missing" })],
		});
		expect(setCookie).not.toHaveBeenCalled();
	});

	it("discovers path-hidden profiles and atomically imports supported cookies and history", async () => {
		const root = await fixtureRoot();
		const { localAppData } = await createChromeFixture(root);
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const historyStore = new BrowserHistoryStore({ stateDir });
		const cookiesByPartition = new Map<string, unknown[]>();
		const cleared: string[] = [];
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore,
			platform: "win32",
			homeDir: root,
			env: { LOCALAPPDATA: localAppData },
			now: () => new Date("2026-01-01T00:00:00.000Z"),
			fromPartition: (partition) => ({
				cookies: { set: async (cookie) => { cookiesByPartition.set(partition, [...(cookiesByPartition.get(partition) ?? []), cookie]); } },
				clearStorageData: async () => { cleared.push(partition); },
				clearCache: async () => undefined,
			}),
		});
		const discovery = await service.discover();
		expect(discovery.sources).toHaveLength(1);
		expect(JSON.stringify(discovery)).not.toContain(root);
		const source = discovery.sources[0]!;
		const sourceProfile = source.profiles[0]!;
		const progress = vi.fn();
		const result = await service.import({
			requestId: "22222222-2222-4222-8222-222222222222",
			sourceId: source.id,
			profileIds: [sourceProfile.id],
			includeCookies: true,
			includeHistory: true,
			destination: { mode: "merge", name: "Imported Chrome" },
		}, progress);

		expect(result.entries[0]).toMatchObject({ importedCookies: 3, skippedCookies: 3, importedHistoryEntries: 2 });
		expect(result.entries[0]!.warnings).toEqual(expect.arrayContaining([
			expect.objectContaining({ code: "encrypted-cookies-skipped", count: 1 }),
			expect.objectContaining({ code: "expired-cookies-skipped", count: 1 }),
			expect.objectContaining({ code: "isolated-cookies-skipped", count: 1 }),
		]));
		expect([...cookiesByPartition.values()][0]).toHaveLength(3);
		expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "importing", completed: 1, total: 1 }));
		const importedProfile = result.entries[0]!.destinationProfile;
		expect(await new BrowserHistoryStore({ stateDir }).suggest(importedProfile.id, "openai")).toEqual([
			{ url: "https://github.com/openai", title: "OpenAI" },
		]);
		expect((await new BrowserProfileStore({ stateDir }).load()).profiles).toHaveLength(1);

		await expect(service.import({
			requestId: "33333333-3333-4333-8333-333333333333",
			sourceId: source.id,
			profileIds: [sourceProfile.id],
			includeCookies: true,
			includeHistory: false,
			destination: { mode: "merge", name: "Imported Chrome" },
		}, vi.fn())).rejects.toThrow("already exists");
		expect(cleared).toEqual([]);
	});

	it("uses selected-profile order for cookie conflicts and newest metadata for merged history", async () => {
		const root = await fixtureRoot();
		const { localAppData } = await createChromeFixture(root);
		await addChromeProfile(localAppData, "Profile 1", "Work", "secondary", "Newer title");
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const importedCookies: Array<{ name?: string; value?: string }> = [];
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "win32",
			homeDir: root,
			env: { LOCALAPPDATA: localAppData },
			now: () => new Date("2026-01-01T00:00:00.000Z"),
			fromPartition: () => ({
				cookies: { set: async (cookie) => { importedCookies.push(cookie); } },
				clearStorageData: async () => undefined,
				clearCache: async () => undefined,
			}),
		});
		const source = (await service.discover()).sources[0]!;
		const result = await service.import({
			requestId: "93939393-9393-4393-8393-939393939393",
			sourceId: source.id,
			profileIds: source.profiles.map((profile) => profile.id),
			includeCookies: true,
			includeHistory: true,
			destination: { mode: "merge", name: "Merged" },
		}, vi.fn());

		expect(importedCookies.find((cookie) => cookie.name === "session")?.value).toBe("usable");
		const profileId = result.entries[0]!.destinationProfile.id;
		const persisted = JSON.parse(await readFile(
			path.join(stateDir, "browser-history", `${profileId}.json`),
			"utf8",
		)) as { entries: Array<{ url: string; title?: string; visitCount: number }> };
		expect(persisted.entries.find((entry) => entry.url === "https://github.com/openai")).toMatchObject({
			title: "Newer title",
			visitCount: 11,
		});
	});

	it("rolls back a failed destination and allows a clean retry", async () => {
		const root = await fixtureRoot();
		const { localAppData } = await createChromeFixture(root);
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const historyStore = new BrowserHistoryStore({ stateDir });
		vi.spyOn(historyStore, "mergeImportedEntries").mockImplementationOnce(async () => {
			expect(profileStore.getDefaultProfileId()).toBeNull();
			throw new Error("disk full");
		});
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore,
			platform: "win32",
			homeDir: root,
			env: { LOCALAPPDATA: localAppData },
			fromPartition: () => ({ cookies: { set: async () => undefined }, clearStorageData: async () => undefined, clearCache: async () => undefined }),
		});
		const source = (await service.discover()).sources[0]!;
		const request = {
			requestId: "44444444-4444-4444-8444-444444444444",
			sourceId: source.id,
			profileIds: [source.profiles[0]!.id],
			includeCookies: false,
			includeHistory: true,
			destination: { mode: "merge" as const, name: "Retryable" },
		};
		await expect(service.import(request, vi.fn())).rejects.toThrow("disk full");
		expect(profileStore.profiles).toEqual([]);
		expect(profileStore.getDefaultProfileId()).toBeNull();
		const reloaded = new BrowserProfileStore({ stateDir });
		await reloaded.load();
		expect(reloaded.getDefaultProfileId()).toBeNull();
		const result = await service.import({ ...request, requestId: "55555555-5555-4555-8555-555555555555" }, vi.fn());
		expect(result).toMatchObject({ entries: [expect.objectContaining({ importedHistoryEntries: 2 })] });
		expect(profileStore.getDefaultProfileId()).toBe(result.entries[0]!.destinationProfile.id);
	});

	it("makes a first import the default only after it commits", async () => {
		const root = await fixtureRoot();
		const { localAppData } = await createChromeFixture(root);
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const defaultsDuringImport: Array<string | null> = [];
		let releaseCookie!: () => void;
		const cookieBlocked = new Promise<void>((resolve) => {
			releaseCookie = resolve;
		});
		const setCookie = vi.fn(async () => {
			defaultsDuringImport.push(profileStore.getDefaultProfileId());
			await cookieBlocked;
		});
		const options = {
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "win32" as const,
			homeDir: root,
			env: { LOCALAPPDATA: localAppData },
			fromPartition: () => ({
				cookies: { set: setCookie },
				clearStorageData: async () => undefined,
				clearCache: async () => undefined,
			}),
		};
		const interrupted = new BrowserProfileImportService(options);
		const source = (await interrupted.discover()).sources[0]!;
		const request = {
			sourceId: source.id,
			profileIds: [source.profiles[0]!.id],
			includeCookies: true,
			includeHistory: false,
			destination: { mode: "merge" as const, name: "Imported Chrome" },
		};
		const importing = interrupted.import({ ...request, requestId: "96969696-9696-4696-8696-969696969696" }, vi.fn());
		await vi.waitFor(() => expect(setCookie).toHaveBeenCalled());
		const disposing = interrupted.dispose();
		releaseCookie();
		await expect(importing).rejects.toThrow("app is closing");
		await disposing;
		expect(profileStore.profiles).toEqual([]);
		expect(profileStore.getDefaultProfileId()).toBeNull();

		const result = await new BrowserProfileImportService(options).import(
			{ ...request, requestId: "97979797-9797-4797-8797-979797979797" },
			vi.fn(),
		);
		expect(defaultsDuringImport.length).toBeGreaterThan(1);
		expect(defaultsDuringImport.every((id) => id === null)).toBe(true);
		expect(profileStore.getDefaultProfileId()).toBe(result.entries[0]!.destinationProfile.id);
	});

	it("rejects a separate import before reading when destination capacity is insufficient", async () => {
		const root = await fixtureRoot();
		const { localAppData } = await createChromeFixture(root);
		await addChromeProfile(localAppData, "Profile 1", "Work");
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		for (let index = 0; index < BROWSER_PROFILE_MAX_COUNT - 1; index += 1) {
			await profileStore.createProfile(`Existing ${index + 1}`);
		}
		const fromPartition = vi.fn(() => ({
			cookies: { set: async () => undefined },
			clearStorageData: async () => undefined,
			clearCache: async () => undefined,
		}));
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "win32",
			homeDir: root,
			env: { LOCALAPPDATA: localAppData },
			fromPartition,
		});
		const shallow = await service.discover();
		const source = (await service.discover({ sourceId: shallow.sources[0]!.id })).sources[0]!;

		await expect(service.import({
			requestId: "91919191-9191-4191-8191-919191919191",
			sourceId: source.id,
			profileIds: source.profiles.map((profile) => profile.id),
			includeCookies: true,
			includeHistory: true,
			destination: {
				mode: "separate",
				names: Object.fromEntries(source.profiles.map((profile, index) => [profile.id, `Imported ${index + 1}`])),
			},
		}, vi.fn())).rejects.toThrow("Not enough browser profile slots");
		expect(profileStore.profiles).toHaveLength(BROWSER_PROFILE_MAX_COUNT - 1);
		expect(fromPartition).not.toHaveBeenCalled();
		await expect(stat(path.join(stateDir, "browser-import-staging"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("cancels and rolls back an active import before disposal completes", async () => {
		const root = await fixtureRoot();
		const { localAppData } = await createChromeFixture(root);
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		let releaseCookie!: () => void;
		const cookieBlocked = new Promise<void>((resolve) => {
			releaseCookie = resolve;
		});
		const setCookie = vi.fn(() => cookieBlocked);
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "win32",
			homeDir: root,
			env: { LOCALAPPDATA: localAppData },
			fromPartition: () => ({
				cookies: { set: setCookie },
				clearStorageData: async () => undefined,
				clearCache: async () => undefined,
			}),
		});
		const source = (await service.discover()).sources[0]!;
		const importing = service.import({
			requestId: "92929292-9292-4292-8292-929292929292",
			sourceId: source.id,
			profileIds: [source.profiles[0]!.id],
			includeCookies: true,
			includeHistory: false,
			destination: { mode: "merge", name: "Interrupted" },
		}, vi.fn());
		await vi.waitFor(() => expect(setCookie).toHaveBeenCalled());

		let disposed = false;
		const disposing = service.dispose().then(() => {
			disposed = true;
		});
		await Promise.resolve();
		expect(disposed).toBe(false);
		releaseCookie();

		await expect(importing).rejects.toThrow("app is closing");
		await disposing;
		expect(profileStore.profiles).toEqual([]);
		await expect(stat(path.join(stateDir, "browser-import-staging"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("removes stale import staging during initialization", async () => {
		const root = await fixtureRoot();
		const stateDir = path.join(root, "ao-state");
		const stale = path.join(stateDir, "browser-import-staging", "stale", "snapshot.sqlite");
		const active = path.join(stateDir, "browser-import-staging", "active", "snapshot.sqlite");
		await mkdir(path.dirname(stale), { recursive: true });
		await writeFile(stale, "partial");
		await fs.utimes(path.dirname(stale), new Date("2020-01-01"), new Date("2020-01-01"));
		await mkdir(path.dirname(active), { recursive: true });
		await writeFile(active, "in use");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			fromPartition: () => ({
				cookies: { set: async () => undefined },
				clearStorageData: async () => undefined,
				clearCache: async () => undefined,
			}),
		});

		await service.initialize();
		await expect(stat(path.dirname(stale))).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(active, "utf8")).toBe("in use");
		await service.dispose();
		expect(await readFile(active, "utf8")).toBe("in use");
	});

	it("retains a visible destination when Electron session cleanup cannot start", async () => {
		const root = await fixtureRoot();
		const { localAppData } = await createChromeFixture(root);
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		let sessionAvailable = false;
		const fromPartition = () => {
			if (!sessionAvailable) throw new Error("session unavailable");
			return { cookies: { set: async () => undefined }, clearStorageData: async () => undefined, clearCache: async () => undefined };
		};
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "win32",
			homeDir: root,
			env: { LOCALAPPDATA: localAppData },
			fromPartition,
		});
		const source = (await service.discover()).sources[0]!;
		const request = {
			requestId: "88888888-8888-4888-8888-888888888888",
			sourceId: source.id,
			profileIds: [source.profiles[0]!.id],
			includeCookies: true,
			includeHistory: false,
			destination: { mode: "merge" as const, name: "Retry Session" },
		};

		await expect(service.import(request, vi.fn())).rejects.toThrow("remain in Browser settings");
		expect(profileStore.profiles).toEqual([expect.objectContaining({ name: "Retry Session" })]);
		sessionAvailable = true;
		const retained = profileStore.profiles[0]!;
		const session = fromPartition();
		await session.clearStorageData();
		await session.clearCache();
		await profileStore.deleteProfile(retained.id);
		expect(profileStore.profiles).toEqual([]);
	});

	it("keeps a failed destination registered when rollback cannot remove all imported data", async () => {
		const root = await fixtureRoot();
		const { localAppData } = await createChromeFixture(root);
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const historyStore = new BrowserHistoryStore({ stateDir });
		vi.spyOn(historyStore, "mergeImportedEntries").mockRejectedValueOnce(new Error("disk full"));
		vi.spyOn(historyStore, "clear").mockRejectedValueOnce(new Error("cleanup failed"));
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore,
			platform: "win32",
			homeDir: root,
			env: { LOCALAPPDATA: localAppData },
			fromPartition: () => ({
				cookies: { set: async () => undefined },
				clearStorageData: async () => undefined,
				clearCache: async () => undefined,
			}),
		});
		const shallow = await service.discover();
		const source = (await service.discover({ sourceId: shallow.sources[0]!.id })).sources[0]!;

		await expect(service.import({
			requestId: "12121212-1212-4212-8212-121212121212",
			sourceId: source.id,
			profileIds: [source.profiles[0]!.id],
			includeCookies: false,
			includeHistory: true,
			destination: { mode: "merge", name: "Cleanup retry" },
		}, vi.fn())).rejects.toThrow("remain in Browser settings");
		expect(profileStore.profiles).toEqual([expect.objectContaining({ name: "Cleanup retry" })]);
	});

	it("reports the exact deterministic history truncation count", async () => {
		const root = await fixtureRoot();
		const { localAppData, profileRoot } = await createChromeFixture(root);
		const history = new Database(path.join(profileRoot, "History"));
		const insert = history.prepare("INSERT INTO urls VALUES (?, ?, ?, ?)");
		history.exec("BEGIN");
		for (let index = 0; index < 5_000; index += 1) {
			insert.run(
				`https://limit.example/${index}`,
				`Limit ${index}`,
				1,
				chromiumMicros(new Date(Date.UTC(2027, 0, 1, 0, 0, index)).toISOString()),
			);
		}
		history.exec("COMMIT");
		history.close();

		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "win32",
			homeDir: root,
			env: { LOCALAPPDATA: localAppData },
			fromPartition: () => ({ cookies: { set: async () => undefined }, clearStorageData: async () => undefined, clearCache: async () => undefined }),
		});
		const source = (await service.discover()).sources[0]!;
		const result = await service.import({
			requestId: "13131313-1313-4313-8313-131313131313",
			sourceId: source.id,
			profileIds: [source.profiles[0]!.id],
			includeCookies: false,
			includeHistory: true,
			destination: { mode: "merge", name: "History limit" },
		}, vi.fn());

		expect(result.entries[0]).toMatchObject({ importedHistoryEntries: 5_000 });
		expect(result.entries[0]!.warnings).toContainEqual({ code: "history-limit-truncated", count: 2 });
	});

	it("reports the exact cookie truncation count without importing partitioned cookies", async () => {
		const root = await fixtureRoot();
		const { localAppData, profileRoot } = await createChromeFixture(root);
		const database = new Database(path.join(profileRoot, "Network", "Cookies"));
		const future = chromiumMicros("2030-01-01T00:00:00.000Z");
		const insert = database.prepare("INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
		database.exec("BEGIN");
		for (let index = 0; index < 20_000; index += 1) {
			insert.run(
				".limit.example",
				`cookie-${index}`,
				`value-${index}`,
				Buffer.alloc(0),
				"/",
				future,
				1,
				1,
				1,
				"",
				future + 100 + index,
				future + 100 + index,
			);
		}
		database.exec("COMMIT");
		database.close();

		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		let importedCookies = 0;
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "win32",
			homeDir: root,
			env: { LOCALAPPDATA: localAppData },
			fromPartition: () => ({
				cookies: { set: async () => { importedCookies += 1; } },
				clearStorageData: async () => undefined,
				clearCache: async () => undefined,
			}),
		});
		const source = (await service.discover()).sources[0]!;
		const result = await service.import({
			requestId: "14141414-1414-4414-8414-141414141414",
			sourceId: source.id,
			profileIds: [source.profiles[0]!.id],
			includeCookies: true,
			includeHistory: false,
			destination: { mode: "merge", name: "Cookie limit" },
		}, vi.fn());

		expect(importedCookies).toBe(20_000);
		expect(result.entries[0]).toMatchObject({ importedCookies: 20_000, skippedCookies: 6 });
		expect(result.entries[0]!.warnings).toEqual(expect.arrayContaining([
			{ code: "isolated-cookies-skipped", count: 1 },
			{ code: "cookie-limit-truncated", count: 5 },
		]));
	});

	it("rejects an oversized database before reading it", async () => {
		const root = await fixtureRoot();
		const localAppData = path.join(root, "local");
		const profileRoot = path.join(localAppData, "Google", "Chrome", "User Data", "Default");
		await mkdir(profileRoot, { recursive: true });
		await writeFile(path.join(localAppData, "Google", "Chrome", "User Data", "Local State"), "{}");
		const historyFile = path.join(profileRoot, "History");
		await writeFile(historyFile, "");
		await truncate(historyFile, 256 * 1024 * 1024 + 1);
		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "win32",
			homeDir: root,
			env: { LOCALAPPDATA: localAppData },
			fromPartition: () => ({ cookies: { set: async () => undefined }, clearStorageData: async () => undefined, clearCache: async () => undefined }),
		});
		const source = (await service.discover()).sources[0]!;
		await expect(service.import({
			requestId: "66666666-6666-4666-8666-666666666666",
			sourceId: source.id,
			profileIds: [source.profiles[0]!.id],
			includeCookies: false,
			includeHistory: true,
			destination: { mode: "merge", name: "Too Large" },
		}, vi.fn())).rejects.toThrow("size limit");
		expect(profileStore.profiles).toEqual([]);
	});

	it("does not follow a source database symlink outside the browser profile", async () => {
		const root = await fixtureRoot();
		const localAppData = path.join(root, "local");
		const userData = path.join(localAppData, "Google", "Chrome", "User Data");
		const profileRoot = path.join(userData, "Default");
		await mkdir(path.join(profileRoot, "Network"), { recursive: true });
		await writeFile(path.join(userData, "Local State"), "{}");
		await writeFile(path.join(profileRoot, "Network", "Cookies"), "");
		const outside = path.join(root, "outside-history.sqlite");
		await writeFile(outside, "not a browser database");
		try {
			await symlink(outside, path.join(profileRoot, "History"), "file");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EPERM") return;
			throw error;
		}

		const stateDir = path.join(root, "ao-state");
		const profileStore = new BrowserProfileStore({ stateDir });
		await profileStore.load();
		const service = new BrowserProfileImportService({
			stateDir,
			profileStore,
			historyStore: new BrowserHistoryStore({ stateDir }),
			platform: "win32",
			homeDir: root,
			env: { LOCALAPPDATA: localAppData },
			fromPartition: () => ({ cookies: { set: async () => undefined }, clearStorageData: async () => undefined, clearCache: async () => undefined }),
		});
		const source = (await service.discover()).sources[0]!;
		const result = await service.import({
			requestId: "77777777-7777-4777-8777-777777777777",
			sourceId: source.id,
			profileIds: [source.profiles[0]!.id],
			includeCookies: false,
			includeHistory: true,
			destination: { mode: "merge", name: "Contained" },
		}, vi.fn());

		expect(result.entries[0]).toMatchObject({
			importedHistoryEntries: 0,
			warnings: [expect.objectContaining({ code: "history-database-missing" })],
		});
	});
});
