/**
 * Syncing the instances with 1Password. The config file and the keyring are
 * what commands use, so they never wait on 1Password or ask to approve hl;
 * the item is where every machine's copy comes from:
 *
 * - `pull` makes this machine's instances, defaults and keys the item's
 *   (`hl init 1password`, `hl sync`, and before each change);
 * - `push` writes a change to the item, before it's saved here
 *   (`hl instances add|remove|use`).
 */
import { Result } from "better-result";
import { saveConfig, type Config, type ConfigIoFailed, type InstanceConfig, type StoreConfig } from "./config.ts";
import { OnePasswordFailed, type OnePassword, type OnePasswordItem } from "./onepassword.ts";
import { resolveSecret, SecretUnavailable } from "./secrets.ts";
import type { Session } from "./session.ts";
import {
	instanceId,
	readItem,
	setupFingerprint,
	writeItem,
	type InvalidItem,
	type Setup,
	type SyncedInstance,
} from "./store.ts";

/** The keyring account a service account's token is kept under. */
export const SERVICE_ACCOUNT_KEYRING_ACCOUNT = "1password/service-account";

/** The item, as read, and the client to write it back with. */
export interface Remote {
	readonly client: OnePassword;
	item: OnePasswordItem;
	setup: Setup;
}

/** What a pull changed here, by `<service>@<name>`. */
export interface PullSummary {
	readonly added: readonly string[];
	readonly removed: readonly string[];
	readonly changed: readonly string[];
	readonly total: number;
}

/** Returns 1Password, signed in as `store` says: through the desktop app, or with the service account's token from the keyring. */
export async function storeClient(
	session: Session,
	store: Pick<StoreConfig, "auth" | "account">,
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
				message: `The ${keyring.value.name} has no 1Password service account token; run: hl init 1password --service-account`,
			}),
		);
	}
	return Result.ok(session.onePassword({ serviceAccountToken: token.value }));
}

/** Reads the item `store` points to. */
export async function fetchRemote(
	session: Session,
	store: StoreConfig,
): Promise<Result<Remote, OnePasswordFailed | InvalidItem>> {
	const client = await storeClient(session, store);
	if (client.isErr()) {
		return client;
	}
	return readRemote(session, client.value, store.vault, store.item);
}

/** Reads `item` in `vault` with `client`. */
export async function readRemote(
	session: Session,
	client: OnePassword,
	vault: string,
	item: string,
): Promise<Result<Remote, OnePasswordFailed | InvalidItem>> {
	const got = await client.getItem(vault, item);
	if (got.isErr()) {
		return got;
	}
	const setup = readItem(got.value, session.services);
	return setup.isErr() ? setup : Result.ok({ client, item: got.value, setup: setup.value });
}

/**
 * Makes this machine's instances and defaults the item's, with their keys
 * in the keyring; instances the item no longer has go, keys and all. The
 * versions servers reported stay, as long as the URL does.
 */
export async function pull(
	session: Session,
	remote: Remote,
	store: StoreConfig,
): Promise<Result<PullSummary, SecretUnavailable | ConfigIoFailed>> {
	const keyring = await session.keyring();
	if (keyring.isErr()) {
		return Result.err(
			new SecretUnavailable({
				kind: "keyring",
				message: `Syncing with 1Password keeps the keys in the keyring, but ${keyring.error.message}`,
			}),
		);
	}
	// Work out the new copy and the keys it needs, then save it, then write
	// the keys: a save that fails changes nothing, and a key that fails to
	// write is put right by the next sync.
	const local = session.config;
	const instances: Record<string, Record<string, InstanceConfig>> = {};
	const writes: { account: string; key: string }[] = [];
	const added: string[] = [];
	const changed: string[] = [];
	for (const [service, named] of Object.entries(remote.setup.instances)) {
		for (const [name, synced] of Object.entries(named)) {
			const id = instanceId(service, name);
			const account = `${service}/${name}`;
			const key = remote.setup.keys.get(id);
			const before = local.instances[service]?.[name];
			let keyChanged = false;
			if (key !== undefined) {
				const stored = await keyring.value.get(account);
				if (stored.isErr()) {
					return stored;
				}
				if (stored.value !== key) {
					writes.push({ account, key });
					keyChanged = before !== undefined;
				}
			}
			const detected = before?.url === synced.url ? before.detected : undefined;
			(instances[service] ??= {})[name] = {
				...synced,
				...(key === undefined ? {} : { secret: { kind: "keyring" as const, account } }),
				...(detected === undefined ? {} : { detected }),
			};
			if (before === undefined) {
				added.push(id);
			} else if (keyChanged || !sameInstance(before, synced) || (key === undefined) !== (before.secret === undefined)) {
				changed.push(id);
			}
		}
	}
	const removed: string[] = [];
	for (const [service, named] of Object.entries(local.instances)) {
		for (const name of Object.keys(named)) {
			if (instances[service]?.[name] === undefined) {
				removed.push(instanceId(service, name));
			}
		}
	}
	// A default for an instance the item doesn't have would send every command to a sync.
	const defaults = Object.fromEntries(
		Object.entries(remote.setup.defaults).filter(([service, name]) => instances[service]?.[name] !== undefined),
	);
	const next: Config = { store: { ...store, synced: session.now().toISOString() }, instances, defaults };
	const saved = await saveConfig(session.configPath, next);
	if (saved.isErr()) {
		return saved;
	}
	session.config = next;

	for (const { account, key } of writes) {
		const set = await keyring.value.set(account, key);
		if (set.isErr()) {
			return Result.err(new SecretUnavailable({ kind: "keyring", message: `${set.error.message}; run hl sync again` }));
		}
	}
	// Keys nothing uses anymore: of instances gone, or that no longer have one.
	const used = new Set(
		Object.values(instances).flatMap((named) =>
			Object.values(named).flatMap((instance) =>
				instance.secret?.kind === "keyring" ? [instance.secret.account] : [],
			),
		),
	);
	for (const named of Object.values(local.instances)) {
		for (const instance of Object.values(named)) {
			if (instance.secret?.kind === "keyring" && !used.has(instance.secret.account)) {
				await keyring.value.delete(instance.secret.account);
			}
		}
	}
	const total = Object.values(instances).reduce((count, named) => count + Object.keys(named).length, 0);
	return Result.ok({ added, removed, changed, total });
}

/** Returns `config`'s instances and defaults as the item would have them, with each key read from where it is. */
export async function localSetup(session: Session, config: Config): Promise<Result<Setup, SecretUnavailable>> {
	const instances: Record<string, Record<string, SyncedInstance>> = {};
	const keys = new Map<string, string>();
	for (const [service, named] of Object.entries(config.instances)) {
		for (const [name, { secret, detected: _detected, ...synced }] of Object.entries(named)) {
			(instances[service] ??= {})[name] = synced;
			if (secret !== undefined) {
				const key = await resolveSecret(secret, session);
				if (key.isErr()) {
					return Result.err(
						new SecretUnavailable({
							kind: key.error.kind,
							message: `${instanceId(service, name)}: ${key.error.message}`,
						}),
					);
				}
				keys.set(instanceId(service, name), key.value);
			}
		}
	}
	return Result.ok({ instances, defaults: config.defaults, keys });
}

/** Writes `config`'s instances, defaults and keys to the item, unless it has them already. */
export async function push(
	session: Session,
	remote: Remote,
	config: Config,
): Promise<Result<void, OnePasswordFailed | SecretUnavailable>> {
	const setup = await localSetup(session, config);
	if (setup.isErr()) {
		return setup;
	}
	if (setupFingerprint(setup.value) === setupFingerprint(remote.setup)) {
		return Result.ok(undefined);
	}
	const edited = await remote.client.editItem(writeItem(remote.item, setup.value, session.services));
	if (edited.isErr()) {
		return edited;
	}
	remote.item = edited.value;
	remote.setup = setup.value;
	return Result.ok(undefined);
}

/** Whether `local` is `synced`, setting aside the key and the version. */
function sameInstance(local: InstanceConfig, synced: SyncedInstance): boolean {
	const { secret: _secret, detected: _detected, ...rest } = local;
	return (
		setupFingerprint({ instances: { s: { n: rest } }, defaults: {}, keys: new Map() }) ===
		setupFingerprint({ instances: { s: { n: synced } }, defaults: {}, keys: new Map() })
	);
}
