import { Platform } from "obsidian";
import { FileManager } from "../utils/FileManager";
import {
	PLUGIN_ID,
	PLUGINS_LIST_FILE,
	PLUGINS_SETTINGS_FILE,
	PluginListEntry,
} from "../types";
import { scanInstalledPlugins } from "./InstalledPlugins";
import { SettingsBackup } from "./SettingsBackup";
import { redactSecrets } from "../utils/secrets";
import { parseDevices } from "../utils/parsePluginList";
import {
	LiveVaultState,
	VaultSetup,
	readVaultSetup,
	redactVaultSetup,
} from "./VaultSetup";
import { VAULT_SETUP_FILE } from "../types";
import { logger } from "../utils/Logger";
import { t } from "../i18n";

export interface SecretOptions {
	redact: boolean;
	// Extra key names to treat as secrets (normalized, see parseSecretKeys).
	extraKeys: string[];
}

interface ExportedPlugin {
	folderName: string;
	pluginId: string;
	version?: string;
	name?: string;
	isDesktopOnly?: true;
}

// One row in the window that picks what goes into a setup pack.
export interface PackPluginChoice {
	id: string;
	name: string;
	version?: string;
	off: boolean;
}

// Fields Export writes itself; any other field in an existing list entry
// (a note, settings for a future version) is kept as it was.
const MANAGED_FIELDS = new Set(["id", "version", "enabled", "devices"]);

export class SetupExporter {
	constructor(
		private fileManager: FileManager,
		private isMobile: () => boolean = () => Platform.isMobile,
		private secretOptions: () => SecretOptions = () => ({
			redact: false,
			extraKeys: [],
		}),
		private backup?: SettingsBackup,
		private includeVaultSetup: () => boolean = () => false,
		private liveVaultState: () => LiveVaultState | null = () => null,
		// Export leaves turned-off plugins out of the list and settings files.
		private onlyEnabled: () => boolean = () => false,
	) {}

	async listInstalledPlugins(): Promise<ExportedPlugin[]> {
		const scanned = await scanInstalledPlugins(this.fileManager);
		const installed: ExportedPlugin[] = [];
		const seenIds = new Set<string>();

		for (const {
			folderName,
			pluginId,
			version,
			name,
			complete,
			isDesktopOnly,
		} of scanned) {
			if (
				!complete ||
				folderName === PLUGIN_ID ||
				pluginId === PLUGIN_ID ||
				seenIds.has(pluginId)
			) {
				continue;
			}
			seenIds.add(pluginId);
			const plugin: ExportedPlugin = { folderName, pluginId, version };
			if (name) {
				plugin.name = name;
			}
			if (isDesktopOnly) {
				plugin.isDesktopOnly = true;
			}
			installed.push(plugin);
		}

		installed.sort((a, b) => a.pluginId.localeCompare(b.pluginId));

		return installed;
	}

	async listPackChoices(): Promise<PackPluginChoice[]> {
		const installed = await this.listInstalledPlugins();
		const enabledIds = await this.readEnabledIds();
		return installed.map((plugin) => {
			const choice: PackPluginChoice = {
				id: plugin.pluginId,
				name: plugin.name ?? plugin.pluginId,
				off: enabledIds !== null && !enabledIds.has(plugin.pluginId),
			};
			if (plugin.version) {
				choice.version = plugin.version;
			}
			return choice;
		});
	}

	async exportSetup(): Promise<{
		pluginCount: number;
		settingsCount: number;
		redactedCount: number;
		message: string;
	}> {
		const allInstalled = await this.listInstalledPlugins();
		// Without the list of enabled plugins there is no telling which are
		// off, so everything is exported as usual.
		const enabledIds = this.onlyEnabled() ? await this.readEnabledIds() : null;
		const onlyIds = enabledIds
			? new Set(
					allInstalled
						.map((plugin) => plugin.pluginId)
						.filter((id) => enabledIds.has(id)),
				)
			: undefined;
		const { installed, listEntries, settings, redactedCount: pluginSecrets } =
			await this.collect(false, onlyIds);
		const turnedOffCount = allInstalled.length - installed.length;
		let redactedCount = pluginSecrets;

		const listPath = this.fileManager.configPath(PLUGINS_LIST_FILE);
		const settingsPath = this.fileManager.configPath(PLUGINS_SETTINGS_FILE);

		// A phone usually has fewer plugins than the desktop it syncs with
		// (desktop-only ones cannot be installed there). Exporting on mobile
		// keeps list and settings entries for plugins missing on this device
		// instead of dropping them for every synced device.
		let keptCount = 0;
		if (this.isMobile()) {
			// Turned-off plugins that were left out are still installed here,
			// so their old entries are not kept either.
			const installedIds = new Set(allInstalled.map((p) => p.pluginId));
			const kept = await this.readEntriesNotInstalled(
				listPath,
				settingsPath,
				installedIds,
			);
			listEntries.push(...kept.listEntries);
			for (const [id, value] of Object.entries(kept.settings)) {
				if (!(id in settings)) {
					settings[id] = value;
				}
			}
			keptCount = kept.listEntries.length;
		}

		await this.backup?.capture(listPath);
		await this.backup?.capture(settingsPath);

		const listWritten = await this.fileManager.writeFile(
			listPath,
			`${JSON.stringify(listEntries, null, 2)}\n`,
		);
		const settingsWritten = await this.fileManager.writeFile(
			settingsPath,
			`${JSON.stringify(settings, null, 2)}\n`,
		);

		if (!listWritten || !settingsWritten) {
			throw new Error(t("export.writeFailed"));
		}

		let setupNote = "";
		if (this.includeVaultSetup()) {
			const { setup: vaultSetup, redacted } = this.leaveOutSecrets(
				await readVaultSetup(this.fileManager, this.liveVaultState()),
			);
			redactedCount += redacted;
			const setupPath = this.fileManager.configPath(VAULT_SETUP_FILE);
			await this.backup?.capture(setupPath);
			if (
				await this.fileManager.writeFile(
					setupPath,
					`${JSON.stringify(vaultSetup, null, 2)}\n`,
				)
			) {
				setupNote = t("export.vaultSetup", {
					theme:
						vaultSetup.theme?.name || t("vaultSetup.defaultThemeLabel"),
					snippets: t("export.snippets", {
						count: Object.keys(vaultSetup.snippets).length,
					}),
					hotkeys: t("export.hotkeys", {
						count: Object.keys(vaultSetup.hotkeys ?? {}).length,
					}),
					file: VAULT_SETUP_FILE,
				});
			}
		}

		const settingsCount = Object.keys(settings).length;
		const pinnedCount = installed.filter((p) => p.version).length;
		const keptNote =
			keptCount > 0 ? t("export.kept", { count: keptCount }) : "";
		const redactedNote =
			redactedCount > 0 ? t("export.redacted", { count: redactedCount }) : "";
		const turnedOffNote =
			turnedOffCount > 0
				? t("export.turnedOffLeftOut", { count: turnedOffCount })
				: "";
		const message =
			t("export.saved", {
				count: installed.length,
				pinned: pinnedCount,
				withSettings: settingsCount,
				listFile: PLUGINS_LIST_FILE,
				settingsFile: PLUGINS_SETTINGS_FILE,
			}) +
			keptNote +
			turnedOffNote +
			redactedNote +
			setupNote;
		logger.info(
			`Exported ${listEntries.length} plugins (${pinnedCount} pinned), ${settingsCount} with settings.`,
		);

		return {
			pluginCount: listEntries.length,
			settingsCount,
			redactedCount,
			message,
		};
	}

	// force leaves secrets out whatever the setting says.
	leaveOutSecrets(
		setup: VaultSetup,
		force = false,
	): { setup: VaultSetup; redacted: number } {
		const { redact, extraKeys } = this.secretOptions();
		return redact || force
			? redactVaultSetup(setup, extraKeys)
			: { setup, redacted: 0 };
	}

	// The plugin list entries and settings for what is installed now.
	// forceRedact leaves secrets out whatever the setting says (for packs
	// meant to be shared). With onlyIds, other plugins are skipped, and their
	// settings are not even read.
	async collect(
		forceRedact = false,
		onlyIds?: ReadonlySet<string>,
	): Promise<{
		installed: ExportedPlugin[];
		listEntries: unknown[];
		settings: Record<string, unknown>;
		redactedCount: number;
	}> {
		const installed = (await this.listInstalledPlugins()).filter(
			(plugin) => !onlyIds || onlyIds.has(plugin.pluginId),
		);
		const enabledIds = await this.readEnabledIds();
		const existingEntries = await this.readExistingEntries();
		const listEntries: unknown[] = installed.map((p) =>
			this.buildEntry(p, enabledIds, existingEntries.get(p.pluginId)),
		);
		const settings: Record<string, unknown> = {};
		const { redact, extraKeys } = forceRedact
			? { redact: true, extraKeys: this.secretOptions().extraKeys }
			: this.secretOptions();
		let redactedCount = 0;

		for (const { folderName, pluginId } of installed) {
			const dataPath = this.fileManager.pluginsPath(
				folderName,
				"data.json",
			);
			if (!(await this.fileManager.exists(dataPath))) {
				continue;
			}

			const raw = await this.fileManager.readFile(dataPath);
			if (!raw) {
				continue;
			}

			try {
				const parsed: unknown = JSON.parse(raw);
				if (
					parsed !== null &&
					typeof parsed === "object" &&
					!Array.isArray(parsed)
				) {
					if (redact) {
						const result = redactSecrets(parsed, extraKeys);
						settings[pluginId] = result.value;
						redactedCount += result.redacted;
					} else {
						settings[pluginId] = parsed;
					}
				} else {
					logger.warn(
						`Skipping settings for "${pluginId}": data.json is not an object.`,
					);
				}
			} catch (err: unknown) {
				logger.warn(
					`Skipping settings for "${pluginId}": invalid data.json.`,
					err,
				);
			}
		}

		return { installed, listEntries, settings, redactedCount };
	}

	private buildEntry(
		plugin: ExportedPlugin,
		enabledIds: Set<string> | null,
		existing: Record<string, unknown> | undefined,
	): Record<string, unknown> {
		const entry: PluginListEntry = { id: plugin.pluginId };
		if (plugin.version) {
			entry.version = plugin.version;
		}
		if (enabledIds && !enabledIds.has(plugin.pluginId)) {
			entry.enabled = false;
		}
		// Keep devices someone set by hand; otherwise mark desktop-only
		// plugins so phones skip them without asking GitHub.
		const devices =
			existing?.devices !== undefined ? parseDevices(existing.devices) : null;
		if (devices) {
			entry.devices = devices;
		} else if (plugin.isDesktopOnly) {
			entry.devices = ["desktop"];
		}

		const result: Record<string, unknown> = { ...entry };
		for (const [key, value] of Object.entries(existing ?? {})) {
			if (!MANAGED_FIELDS.has(key) && key !== "__proto__") {
				result[key] = value;
			}
		}
		return result;
	}

	// Ids from community-plugins.json, or null if it cannot be read.
	private async readEnabledIds(): Promise<Set<string> | null> {
		const enabled = await this.readJson(
			this.fileManager.configPath("community-plugins.json"),
		);
		return Array.isArray(enabled)
			? new Set(enabled.filter((id): id is string => typeof id === "string"))
			: null;
	}

	// Object entries of the current list file, by id.
	private async readExistingEntries(): Promise<
		Map<string, Record<string, unknown>>
	> {
		const entries = new Map<string, Record<string, unknown>>();
		const raw = await this.readJson(
			this.fileManager.configPath(PLUGINS_LIST_FILE),
		);
		if (!Array.isArray(raw)) {
			return entries;
		}
		for (const item of raw) {
			const id = listItemId(item);
			if (
				id &&
				!entries.has(id) &&
				item !== null &&
				typeof item === "object" &&
				!Array.isArray(item)
			) {
				entries.set(id, item as Record<string, unknown>);
			}
		}
		return entries;
	}

	// Entries from the current files whose plugin is not installed here.
	// List items are kept as written, including fields this version does
	// not know about.
	private async readEntriesNotInstalled(
		listPath: string,
		settingsPath: string,
		installedIds: Set<string>,
	): Promise<{
		listEntries: unknown[];
		settings: Record<string, unknown>;
	}> {
		const listEntries: unknown[] = [];
		const settings: Record<string, unknown> = {};

		const rawList = await this.readJson(listPath);
		if (Array.isArray(rawList)) {
			const seen = new Set<string>();
			for (const item of rawList) {
				const id = listItemId(item);
				if (
					!id ||
					installedIds.has(id) ||
					id === PLUGIN_ID ||
					seen.has(id)
				) {
					continue;
				}
				seen.add(id);
				listEntries.push(item);
			}
		}

		const rawSettings = await this.readJson(settingsPath);
		if (
			rawSettings !== null &&
			typeof rawSettings === "object" &&
			!Array.isArray(rawSettings)
		) {
			for (const [id, value] of Object.entries(rawSettings)) {
				if (!installedIds.has(id) && id !== PLUGIN_ID) {
					settings[id] = value;
				}
			}
		}

		return { listEntries, settings };
	}

	private async readJson(path: string): Promise<unknown> {
		if (!(await this.fileManager.exists(path))) {
			return null;
		}
		const raw = await this.fileManager.readFile(path);
		if (!raw) {
			return null;
		}
		try {
			return JSON.parse(raw) as unknown;
		} catch {
			logger.warn(`Ignoring invalid JSON in ${path} while exporting.`);
			return null;
		}
	}
}

function listItemId(item: unknown): string | null {
	if (typeof item === "string") {
		return item.trim() || null;
	}
	if (item !== null && typeof item === "object" && !Array.isArray(item)) {
		const id = (item as { id?: unknown }).id;
		return typeof id === "string" && id.trim() ? id.trim() : null;
	}
	return null;
}
