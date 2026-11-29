import { browser, expect } from "@wdio/globals";
import { before, describe, it } from "mocha";
import {
	HIDER,
	PLUGIN_ID,
	URL_INTO_SELECTION,
	pluginState,
	readConfigJson,
	runPluginMethod,
	updateOwnSettings,
	waitUntilPluginIdle,
	writeConfigJson,
	openEmptyVault,
} from "../helpers";

interface Row {
	id: string;
	installAction: string;
}

describe("Skipping turned-off plugins on import", () => {
	before(async () => {
		await openEmptyVault();
		await updateOwnSettings({ skipTurnedOffOnImport: true });
		await writeConfigJson("community-plugins-list.json", [
			{ id: URL_INTO_SELECTION },
			{ id: HIDER, version: "1.7.1", enabled: false },
		]);
	});

	it("shows them as turned off in the preview", async () => {
		const rows = await browser.executeObsidian(async ({ app }, id) => {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const plugin = (app as any).plugins.plugins[id];
			const report = await plugin.setupPreview.buildReport(
				plugin.settings.loadSettingsOnInstall,
				false,
				plugin.settings.skipTurnedOffOnImport,
			);
			return report?.rows as Row[];
		}, PLUGIN_ID);
		expect(rows.find((r) => r.id === HIDER)?.installAction).toBe("turned-off");
		expect(rows.find((r) => r.id === URL_INTO_SELECTION)?.installAction).toBe(
			"install",
		);
	});

	it("installs only the plugins that are on", async () => {
		await runPluginMethod("runImportPipeline");
		const url = await pluginState(URL_INTO_SELECTION);
		expect(url.installedVersion).not.toBeNull();
		expect(url.enabled).toBe(true);
		expect((await pluginState(HIDER)).installedVersion).toBeNull();
	});

	it("installs them turned off once the option is off", async () => {
		await waitUntilPluginIdle();
		await updateOwnSettings({ skipTurnedOffOnImport: false });
		await runPluginMethod("runImportPipeline");
		const hider = await pluginState(HIDER);
		expect(hider.installedVersion).toBe("1.7.1");
		expect(hider.enabled).toBe(false);
	});

	it("does not re-pin an installed one while the option is on", async () => {
		await waitUntilPluginIdle();
		await updateOwnSettings({ skipTurnedOffOnImport: true });
		await writeConfigJson("community-plugins-list.json", [
			{ id: URL_INTO_SELECTION },
			{ id: HIDER, version: "1.7.0", enabled: false },
		]);
		await runPluginMethod("runImportPipeline");
		expect((await pluginState(HIDER)).installedVersion).toBe("1.7.1");
	});

	it("finishes when every plugin in the list is turned off", async () => {
		await waitUntilPluginIdle();
		await writeConfigJson("community-plugins-list.json", [
			{ id: HIDER, version: "1.7.0", enabled: false },
		]);
		await runPluginMethod("runImportPipeline");
		await waitUntilPluginIdle();
		expect((await pluginState(HIDER)).installedVersion).toBe("1.7.1");
	});
});

describe("Exporting only enabled plugins", () => {
	type List = Array<{ id: string; enabled?: boolean }>;
	const ids = (list: List | null) => (list ?? []).map((entry) => entry.id);

	// Hider is installed but off, URL Into Selection is on.
	before(async () => {
		await openEmptyVault();
		await writeConfigJson("community-plugins-list.json", [
			{ id: URL_INTO_SELECTION },
			{ id: HIDER, version: "1.7.1", enabled: false },
		]);
		await writeConfigJson("community-plugins-settings.json", {
			[HIDER]: { hideStatus: true },
		});
		await runPluginMethod("runImportPipeline");
		await waitUntilPluginIdle();
		expect((await pluginState(HIDER)).installedVersion).toBe("1.7.1");
	});

	it("exports turned-off plugins as off by default", async () => {
		await runPluginMethod("exportPluginSetup");
		await waitUntilPluginIdle();
		const list = await readConfigJson<List>("community-plugins-list.json");
		expect(ids(list)).toContain(URL_INTO_SELECTION);
		expect(list?.find((entry) => entry.id === HIDER)?.enabled).toBe(false);
	});

	it("leaves them out of both files once the option is on", async () => {
		await updateOwnSettings({ exportOnlyEnabled: true });
		await runPluginMethod("exportPluginSetup");
		await waitUntilPluginIdle();
		const list = await readConfigJson<List>("community-plugins-list.json");
		expect(ids(list)).toContain(URL_INTO_SELECTION);
		expect(ids(list)).not.toContain(HIDER);
		const settings = await readConfigJson<Record<string, unknown>>(
			"community-plugins-settings.json",
		);
		expect(Object.keys(settings ?? {})).not.toContain(HIDER);
		// Still installed here: export only changes the files.
		expect((await pluginState(HIDER)).installedVersion).toBe("1.7.1");
	});
});
