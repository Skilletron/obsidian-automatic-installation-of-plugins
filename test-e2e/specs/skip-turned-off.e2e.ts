import { browser, expect } from "@wdio/globals";
import { before, describe, it } from "mocha";
import {
	HIDER,
	PLUGIN_ID,
	URL_INTO_SELECTION,
	pluginState,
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
