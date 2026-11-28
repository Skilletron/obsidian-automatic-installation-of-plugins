import { describe, expect, it } from "vitest";
import { SetupExporter } from "../src/core/SetupExporter";
import {
	PLUGIN_ID,
	PLUGINS_LIST_FILE,
	PLUGINS_SETTINGS_FILE,
} from "../src/types";
import { createTestVault, installedPlugin } from "./helpers";
import { SettingsBackup } from "../src/core/SettingsBackup";
import { SECRET_PLACEHOLDER } from "../src/utils/secrets";

const LIST_PATH = `.obsidian/${PLUGINS_LIST_FILE}`;
const SETTINGS_PATH = `.obsidian/${PLUGINS_SETTINGS_FILE}`;

describe("SetupExporter", () => {
	it("lists installed plugins sorted by id, skipping itself", async () => {
		const vault = createTestVault({
			...installedPlugin("zeta", { id: "zeta", version: "1.0.0" }),
			...installedPlugin("alpha", { id: "alpha", version: "v2.0.0" }),
			...installedPlugin(PLUGIN_ID, { id: PLUGIN_ID, version: "1.2.1" }),
		});
		const installed = await new SetupExporter(
			vault.fileManager,
		).listInstalledPlugins();

		expect(installed).toEqual([
			{ folderName: "alpha", pluginId: "alpha", version: "2.0.0" },
			{ folderName: "zeta", pluginId: "zeta", version: "1.0.0" },
		]);
	});

	it("skips folders without manifest.json or main.js", async () => {
		const vault = createTestVault({
			".obsidian/plugins/no-main/manifest.json": '{"id":"no-main"}',
			".obsidian/plugins/no-manifest/main.js": "",
			...installedPlugin("ok", { id: "ok" }),
		});
		const installed = await new SetupExporter(
			vault.fileManager,
		).listInstalledPlugins();

		expect(installed.map((p) => p.pluginId)).toEqual(["ok"]);
	});

	it("uses the manifest id over the folder name and de-duplicates", async () => {
		const vault = createTestVault({
			...installedPlugin("folder-a", { id: "same-id", version: "1.0.0" }),
			...installedPlugin("folder-b", { id: "same-id", version: "2.0.0" }),
		});
		const installed = await new SetupExporter(
			vault.fileManager,
		).listInstalledPlugins();

		expect(installed).toHaveLength(1);
		expect(installed[0].pluginId).toBe("same-id");
	});

	it("falls back to the folder name when manifest.json is invalid", async () => {
		const vault = createTestVault({
			".obsidian/plugins/odd/manifest.json": "{not json",
			".obsidian/plugins/odd/main.js": "",
		});
		const installed = await new SetupExporter(
			vault.fileManager,
		).listInstalledPlugins();

		expect(installed).toEqual([
			{ folderName: "odd", pluginId: "odd", version: undefined },
		]);
	});

	it("lists what can go into a pack, with names and on/off state", async () => {
		const vault = createTestVault({
			...installedPlugin("dataview", {
				id: "dataview",
				name: "Dataview",
				version: "0.5.68",
			}),
			...installedPlugin("no-name", { id: "no-name" }),
			".obsidian/community-plugins.json": '["dataview"]',
		});

		expect(await new SetupExporter(vault.fileManager).listPackChoices()).toEqual([
			{ id: "dataview", name: "Dataview", version: "0.5.68", off: false },
			{ id: "no-name", name: "no-name", off: true },
		]);
	});

	it("collects only the chosen plugins, counting only their secrets", async () => {
		const vault = createTestVault({
			...installedPlugin("kept", { id: "kept" }, { apiToken: "a", size: 1 }),
			...installedPlugin("left", { id: "left" }, { apiToken: "b", password: "c" }),
		});

		const { installed, listEntries, settings, redactedCount } =
			await new SetupExporter(vault.fileManager).collect(true, new Set(["kept"]));

		expect(installed.map((p) => p.pluginId)).toEqual(["kept"]);
		expect(listEntries).toEqual([{ id: "kept" }]);
		expect(settings).toEqual({
			kept: { apiToken: SECRET_PLACEHOLDER, size: 1 },
		});
		expect(redactedCount).toBe(1);
	});

	it("writes the plugin list and settings files", async () => {
		const vault = createTestVault({
			...installedPlugin(
				"dataview",
				{ id: "dataview", version: "0.5.68" },
				{ refresh: 100 },
			),
			...installedPlugin("calendar", { id: "calendar" }),
			...installedPlugin("array-data", { id: "array-data" }, [1, 2]),
			".obsidian/plugins/bad-data/manifest.json": '{"id":"bad-data"}',
			".obsidian/plugins/bad-data/main.js": "",
			".obsidian/plugins/bad-data/data.json": "{oops",
		});

		const result = await new SetupExporter(vault.fileManager).exportSetup();

		expect(result).toMatchObject({
			pluginCount: 4,
			settingsCount: 1,
			redactedCount: 0,
		});
		expect(vault.readJson(LIST_PATH)).toEqual([
			{ id: "array-data" },
			{ id: "bad-data" },
			{ id: "calendar" },
			{ id: "dataview", version: "0.5.68" },
		]);
		expect(vault.readJson(SETTINGS_PATH)).toEqual({
			dataview: { refresh: 100 },
		});
		expect(vault.read(LIST_PATH)?.endsWith("\n")).toBe(true);
	});

	describe("existing entries for plugins that are not installed", () => {
		const files = () => ({
			...installedPlugin(
				"calendar",
				{ id: "calendar", version: "1.5.10" },
				{ weekStart: "monday" },
			),
			[LIST_PATH]: JSON.stringify([
				"obsidian-git",
				{ id: "templater-obsidian", version: "2.0.0", note: "kept" },
				{ id: "calendar", version: "1.0.0" },
				"obsidian-git",
				PLUGIN_ID,
				{ broken: true },
			]),
			[SETTINGS_PATH]: JSON.stringify({
				"obsidian-git": { autoPullInterval: 10 },
				calendar: { weekStart: "sunday" },
				[PLUGIN_ID]: { x: 1 },
			}),
		});

		it("keeps them when exporting on mobile", async () => {
			const vault = createTestVault(files());
			await new SetupExporter(vault.fileManager, () => true).exportSetup();

			expect(vault.readJson(LIST_PATH)).toEqual([
				{ id: "calendar", version: "1.5.10" },
				"obsidian-git",
				{ id: "templater-obsidian", version: "2.0.0", note: "kept" },
			]);
			expect(vault.readJson(SETTINGS_PATH)).toEqual({
				calendar: { weekStart: "monday" },
				"obsidian-git": { autoPullInterval: 10 },
			});
		});

		it("drops them when exporting on desktop", async () => {
			const vault = createTestVault(files());
			await new SetupExporter(vault.fileManager, () => false).exportSetup();

			expect(vault.readJson(LIST_PATH)).toEqual([
				{ id: "calendar", version: "1.5.10" },
			]);
			expect(vault.readJson(SETTINGS_PATH)).toEqual({
				calendar: { weekStart: "monday" },
			});
		});

		it("ignores invalid existing files on mobile", async () => {
			const vault = createTestVault({
				...installedPlugin("calendar", { id: "calendar" }),
				[LIST_PATH]: "{oops",
				[SETTINGS_PATH]: "[]",
			});
			await new SetupExporter(vault.fileManager, () => true).exportSetup();

			expect(vault.readJson(LIST_PATH)).toEqual([{ id: "calendar" }]);
			expect(vault.readJson(SETTINGS_PATH)).toEqual({});
		});
	});

	describe("secrets", () => {
		const files = () =>
			installedPlugin(
				"ai",
				{ id: "ai" },
				{ apiKey: "sk-1", licenseCode: "L-1", model: "gpt-x" },
			);

		it("leaves them out when asked, including extra names", async () => {
			const vault = createTestVault(files());
			const result = await new SetupExporter(
				vault.fileManager,
				() => false,
				() => ({ redact: true, extraKeys: ["licensecode"] }),
			).exportSetup();

			expect(result.redactedCount).toBe(2);
			expect(vault.readJson(SETTINGS_PATH)).toEqual({
				ai: {
					apiKey: SECRET_PLACEHOLDER,
					licenseCode: SECRET_PLACEHOLDER,
					model: "gpt-x",
				},
			});
		});

		it("exports them as they are when redaction is off", async () => {
			const vault = createTestVault(files());
			await new SetupExporter(
				vault.fileManager,
				() => false,
				() => ({ redact: false, extraKeys: [] }),
			).exportSetup();

			expect(vault.readJson(SETTINGS_PATH)).toEqual({
				ai: { apiKey: "sk-1", licenseCode: "L-1", model: "gpt-x" },
			});
		});
	});

	describe("enabled and devices", () => {
		const ENABLED_PATH = ".obsidian/community-plugins.json";

		it("marks turned-off and desktop-only plugins", async () => {
			const vault = createTestVault({
				...installedPlugin("calendar", { id: "calendar" }),
				...installedPlugin("git", { id: "git", isDesktopOnly: true }),
				...installedPlugin("tasks", { id: "tasks" }),
				[ENABLED_PATH]: JSON.stringify(["git", "tasks", PLUGIN_ID]),
			});
			await new SetupExporter(vault.fileManager, () => false).exportSetup();

			expect(vault.readJson(LIST_PATH)).toEqual([
				{ id: "calendar", enabled: false },
				{ id: "git", devices: ["desktop"] },
				{ id: "tasks" },
			]);
		});

		it("does not write enabled when the enabled list is missing", async () => {
			const vault = createTestVault(
				installedPlugin("calendar", { id: "calendar" }),
			);
			await new SetupExporter(vault.fileManager, () => false).exportSetup();
			expect(vault.readJson(LIST_PATH)).toEqual([{ id: "calendar" }]);
		});

		const onlyEnabled = (
			vault: ReturnType<typeof createTestVault>,
			mobile = false,
		) =>
			new SetupExporter(
				vault.fileManager,
				() => mobile,
				undefined,
				undefined,
				undefined,
				undefined,
				() => true,
			);

		it("leaves turned-off plugins out when exporting only enabled ones", async () => {
			const vault = createTestVault({
				...installedPlugin("calendar", { id: "calendar" }, { weekStart: 1 }),
				...installedPlugin("git", { id: "git" }, { token: "abc" }),
				...installedPlugin("tasks", { id: "tasks" }, { done: "x" }),
				[ENABLED_PATH]: JSON.stringify(["git", "tasks", PLUGIN_ID]),
			});
			const result = await onlyEnabled(vault).exportSetup();

			expect(vault.readJson(LIST_PATH)).toEqual([{ id: "git" }, { id: "tasks" }]);
			expect(vault.readJson(SETTINGS_PATH)).toEqual({
				git: { token: "abc" },
				tasks: { done: "x" },
			});
			expect(result.pluginCount).toBe(2);
			expect(result.message).toContain("Left out turned-off plugins: 1.");
		});

		it("says nothing about turned-off plugins when all are on", async () => {
			const vault = createTestVault({
				...installedPlugin("calendar", { id: "calendar" }),
				[ENABLED_PATH]: JSON.stringify(["calendar"]),
			});
			const result = await onlyEnabled(vault).exportSetup();
			expect(vault.readJson(LIST_PATH)).toEqual([{ id: "calendar" }]);
			expect(result.message).not.toContain("turned-off");
		});

		it("exports everything when the enabled list is missing", async () => {
			const vault = createTestVault(
				installedPlugin("calendar", { id: "calendar" }),
			);
			await onlyEnabled(vault).exportSetup();
			expect(vault.readJson(LIST_PATH)).toEqual([{ id: "calendar" }]);
		});

		it("on mobile drops old entries of turned-off plugins but keeps missing ones", async () => {
			const vault = createTestVault({
				...installedPlugin("calendar", { id: "calendar" }),
				...installedPlugin("tasks", { id: "tasks" }),
				[ENABLED_PATH]: JSON.stringify(["tasks"]),
				[LIST_PATH]: JSON.stringify([
					{ id: "calendar" },
					{ id: "git", devices: ["desktop"] },
				]),
				[SETTINGS_PATH]: JSON.stringify({
					calendar: { weekStart: 1 },
					git: { interval: 5 },
				}),
			});
			await onlyEnabled(vault, true).exportSetup();

			expect(vault.readJson(LIST_PATH)).toEqual([
				{ id: "tasks" },
				{ id: "git", devices: ["desktop"] },
			]);
			expect(vault.readJson(SETTINGS_PATH)).toEqual({ git: { interval: 5 } });
		});

		it("keeps devices and custom fields written by hand", async () => {
			const vault = createTestVault({
				...installedPlugin("calendar", { id: "calendar", version: "2.0.0" }),
				...installedPlugin("git", { id: "git", isDesktopOnly: true }),
				[ENABLED_PATH]: JSON.stringify(["calendar", "git"]),
				[LIST_PATH]: JSON.stringify([
					{
						id: "calendar",
						version: "1.0.0",
						enabled: false,
						devices: "mobile",
						note: "for my phone",
					},
					{ id: "git", devices: ["desktop", "mobile"] },
				]),
			});
			await new SetupExporter(vault.fileManager, () => false).exportSetup();

			expect(vault.readJson(LIST_PATH)).toEqual([
				{
					id: "calendar",
					version: "2.0.0",
					devices: ["mobile"],
					note: "for my phone",
				},
				{ id: "git", devices: ["desktop", "mobile"] },
			]);
		});
	});

	it("backs up both files before overwriting them", async () => {
		const vault = createTestVault({
			...installedPlugin("calendar", { id: "calendar" }),
			[LIST_PATH]: '["old"]',
		});
		const backup = new SettingsBackup(vault.fileManager);
		backup.begin("Export");
		await new SetupExporter(
			vault.fileManager,
			() => false,
			undefined,
			backup,
		).exportSetup();
		await backup.end();

		expect((await backup.latest())?.snapshot.entries).toEqual([
			{ path: LIST_PATH, content: '["old"]' },
			{ path: SETTINGS_PATH, content: null },
		]);
	});

	it("writes empty files for a vault without plugins", async () => {
		const vault = createTestVault();
		const result = await new SetupExporter(vault.fileManager).exportSetup();

		expect(result).toMatchObject({
			pluginCount: 0,
			settingsCount: 0,
			redactedCount: 0,
		});
		expect(vault.readJson(LIST_PATH)).toEqual([]);
		expect(vault.readJson(SETTINGS_PATH)).toEqual({});
	});
});
