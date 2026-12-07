/**
 * One run of `hl`: its input and output, environment, clock, and the
 * configuration it reads and saves.
 */
import { Result } from "better-result";
import { saveConfig, type Config, type ConfigIoFailed, type StoreConfig } from "./config.ts";
import { OnePasswordFailed, type OnePassword, type OnePasswordAuth, type OnePasswordItem } from "./onepassword.ts";
import { itemSnapshot, readItem, writeItem, type InvalidItem } from "./store.ts";
import type { HttpError } from "./http.ts";
import type { Keyring, NoKeyring } from "./secrets.ts";
import type { Instance } from "./instances.ts";
import { versionIsStale } from "./instances.ts";
import type { CallError, ServiceDefinition, UnexpectedResponse } from "./service.ts";

/** Something to write text to. */
export interface Output {
	write(text: string): void;
	/** Whether it is a terminal. */
	readonly isTTY: boolean;
}

/** Where a run reads from and writes to. */
export interface Io {
	readonly stdout: Output;
	readonly stderr: Output;
	/** Reads all of standard input. */
	readStdin(): Promise<string>;
	/** Asks a yes-or-no question on the terminal; undefined when there is no terminal to ask on. */
	confirm(question: string): Promise<boolean | undefined>;
	/** Asks for a secret on the terminal, without showing what's typed; undefined when there is no terminal. */
	askSecret(question: string): Promise<string | undefined>;
	/** Asks a question on the terminal; undefined when there is no terminal to ask on. */
	ask(question: string): Promise<string | undefined>;
}

/** One run of `hl`. */
export interface Session {
	readonly io: Io;
	readonly env: NodeJS.ProcessEnv;
	readonly now: () => Date;
	readonly configPath: string;
	/** The configuration, as last saved. */
	config: Config;
	/** The system keyring, for keys kept there; loaded only when one is needed. */
	keyring(): Promise<Result<Keyring, NoKeyring>>;
	/** The services `hl` can drive. */
	readonly services: readonly ServiceDefinition[];
	/** 1Password, through `op`, signed in with `auth`. */
	onePassword(auth: OnePasswordAuth): OnePassword;
	/** Keys read from 1Password, by reference. */
	readonly knownKeys: Map<string, string>;
	/** The 1Password item the setup is in, once read; see {@link openStore}. */
	store?: { readonly client: OnePassword; item: OnePasswordItem } | undefined;
	/** The exit code commands set. */
	exitCode: number;
}

/** The keyring account a service account's token is kept under. */
export const SERVICE_ACCOUNT_KEYRING_ACCOUNT = "1password/service-account";

/** Returns 1Password, signed in as `store` says: through the desktop app, or with the service account's token from the keyring. */
export async function storeClient(
	session: Session,
	store: StoreConfig,
): Promise<Result<OnePassword, OnePasswordFailed>> {
	if (store.auth === "app") {
		return Result.ok(session.onePassword({ account: store.account }));
	}
	const keyring = await session.keyring();
	if (keyring.isErr()) {
		return Result.err(
			new OnePasswordFailed({ message: `The service account's token is in the keyring, but ${keyring.error.message}` }),
		);
	}
	const token = await keyring.value.get(SERVICE_ACCOUNT_KEYRING_ACCOUNT);
	if (token.isErr() || token.value === undefined) {
		return Result.err(
			new OnePasswordFailed({
				message: `The ${keyring.value.name} has no 1Password service account token; run hl init 1password --service-account again`,
			}),
		);
	}
	return Result.ok(session.onePassword({ serviceAccountToken: token.value }));
}

/**
 * Reads the setup from the 1Password item the config file points to, when
 * it does: the instances, defaults and keys, in one `op` call. The versions
 * come from the config file, where this machine keeps them.
 */
export async function openStore(session: Session): Promise<Result<void, OnePasswordFailed | InvalidItem>> {
	const store = session.config.store;
	if (store === undefined || session.store !== undefined) {
		return Result.ok(undefined);
	}
	const client = await storeClient(session, store);
	if (client.isErr()) {
		return client;
	}
	const item = await client.value.getItem(store.vault, store.item);
	if (item.isErr()) {
		return item;
	}
	const setup = readItem(item.value, session.services);
	if (setup.isErr()) {
		return setup;
	}
	const versions = session.config.versions ?? {};
	const instances: Config["instances"] = Object.fromEntries(
		Object.entries(setup.value.instances).map(([service, named]) => [
			service,
			Object.fromEntries(
				Object.entries(named).map(([name, instance]) => {
					const detected = versions[`${service}@${name}`];
					return [name, detected === undefined ? instance : { ...instance, detected }];
				}),
			),
		]),
	);
	for (const [reference, key] of setup.value.keys) {
		session.knownKeys.set(reference, key);
	}
	session.config = { ...session.config, instances, defaults: setup.value.defaults };
	session.store = { client: client.value, item: item.value };
	return Result.ok(undefined);
}

/** Returns what the config file keeps when the setup is in 1Password: where it is, and the versions. */
export function localPart(config: Config): Config {
	const versions: Record<string, NonNullable<Config["versions"]>[string]> = {};
	for (const [service, named] of Object.entries(config.instances)) {
		for (const [name, instance] of Object.entries(named)) {
			if (instance.detected !== undefined) {
				versions[`${service}@${name}`] = instance.detected;
			}
		}
	}
	return { store: config.store, instances: {}, defaults: {}, versions };
}

/**
 * Saves `config` as the session's configuration: in the config file, or,
 * when the setup is in 1Password, what changed of it in the item, and the
 * versions in the file.
 */
export async function updateConfig(
	session: Session,
	config: Config,
): Promise<Result<void, ConfigIoFailed | OnePasswordFailed>> {
	if (session.store === undefined || session.config.store === undefined) {
		const saved = await saveConfig(session.configPath, config);
		if (saved.isOk()) {
			session.config = config;
		}
		return saved;
	}
	if (itemSnapshot(config, session.knownKeys) !== itemSnapshot(session.config, session.knownKeys)) {
		// What's in the item changed (not only versions): write it.
		const edited = await session.store.client.editItem(
			writeItem(session.store.item, config, session.knownKeys, session.services),
		);
		if (edited.isErr()) {
			return edited;
		}
		session.store.item = edited.value;
	}
	// The pointer stays, whatever the command passed.
	const next: Config = { ...config, store: session.config.store };
	const saved = await saveConfig(session.configPath, localPart(next));
	// The item has the change; the file only has versions, a cache.
	session.config = next;
	return saved;
}

/** The version an instance runs, as far as `hl` knows it. */
export interface KnownVersion {
	/** Undefined when the server has never answered. */
	readonly version: string | undefined;
	/** Why the server couldn't be asked just now, if it couldn't. */
	readonly probeError: HttpError | UnexpectedResponse | CallError | undefined;
}

/**
 * Returns the version `instance` runs: the one saved, or, when that is
 * missing or stale (or `force`), the one the server reports now, which is
 * saved. A server that doesn't answer leaves the saved version in use.
 */
export async function knownVersion(session: Session, instance: Instance, force = false): Promise<KnownVersion> {
	if (instance.config.pinnedVersion !== undefined) {
		return { version: instance.config.pinnedVersion, probeError: undefined };
	}
	const saved = instance.config.detected?.version;
	const probe = instance.service.probeVersion;
	if (probe === undefined || (!force && !versionIsStale(instance.config, session.now()))) {
		return { version: saved, probeError: undefined };
	}
	const probed = await probe(instance.api);
	if (probed.isErr()) {
		return { version: saved, probeError: probed.error };
	}
	const instances = session.config.instances[instance.service.id] ?? {};
	const current = instances[instance.name];
	if (current !== undefined) {
		const detected = { version: probed.value, at: session.now().toISOString() };
		const next: Config = {
			...session.config,
			instances: {
				...session.config.instances,
				[instance.service.id]: { ...instances, [instance.name]: { ...current, detected } },
			},
		};
		// The saved version is a cache: failing to write it doesn't fail the command.
		const saved = await updateConfig(session, next);
		if (saved.isErr()) {
			session.io.stderr.write(`⚠ ${saved.error.message}; the detected version is not saved\n`);
		}
	}
	return { version: probed.value, probeError: undefined };
}
