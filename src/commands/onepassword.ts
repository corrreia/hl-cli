/**
 * `hl init 1password` and `hl sync`: syncing the instances, their keys and
 * the defaults with a 1Password item, so every machine signed in to it has
 * them. Commands use this machine's copy (the config file and the
 * keyring), so they don't wait on 1Password or ask to approve hl.
 */
import type { Argv } from "yargs";
import type { StoreConfig } from "../config.ts";
import type { OnePassword, OnePasswordVault } from "../onepassword.ts";
import type { Io, Session } from "../session.ts";
import {
	ITEM_TAG,
	ITEM_TITLE,
	instanceId,
	newItem,
	readItem,
	writeItem,
	type Setup,
	type SyncedInstance,
} from "../store.ts";
import {
	fetchRemote,
	localSetup,
	pull,
	readRemote,
	SERVICE_ACCOUNT_KEYRING_ACCOUNT,
	storeClient,
	type PullSummary,
	type Remote,
} from "../sync.ts";
import { done, fail, warn } from "./report.ts";

/** Registers `hl init` and `hl sync` on `yargs`. */
export function registerOnePasswordCommands(yargs: Argv, session: Session): Argv {
	return yargs
		.command(
			"init <store>",
			"Sync your instances and their keys with 1Password, so every machine signed in to it has them",
			(y) =>
				y
					.positional("store", { type: "string", choices: ["1password"] as const, demandOption: true })
					.option("account", {
						type: "string",
						description: "The 1Password account, by email, sign-in address or ID, if the app has several",
					})
					.option("vault", {
						type: "string",
						description: "The vault for hl's item, by name or ID, when there's none yet",
					})
					.option("service-account", {
						type: "boolean",
						default: false,
						description:
							"Sign in with a service account's token, kept in the keyring, so syncing never asks to approve hl (the token from $OP_SERVICE_ACCOUNT_TOKEN, or asked for)",
					})
					.option("yes", {
						alias: "y",
						type: "boolean",
						default: false,
						description: "Don't ask before writing to 1Password",
					}),
			async (args) => {
				session.exitCode = await init(session, {
					account: args.account,
					vault: args.vault,
					serviceAccount: args["service-account"],
					yes: args.yes,
				});
			},
		)
		.command(
			"sync",
			"Get the instances and keys other machines added, changed or removed in 1Password",
			(y) => y,
			async () => {
				session.exitCode = await sync(session);
			},
		);
}

async function sync(session: Session): Promise<number> {
	const { io } = session;
	const store = session.config.store;
	if (store === undefined) {
		return fail(io, "This machine doesn't sync with 1Password; start with: hl init 1password");
	}
	const remote = await fetchRemote(session, store);
	if (remote.isErr()) {
		return fail(io, remote.error.message);
	}
	const pulled = await pull(session, remote.value, store);
	if (pulled.isErr()) {
		return fail(io, pulled.error.message);
	}
	done(io, `Synced with 1Password, ${where(remote.value)}: ${describe(pulled.value)}`);
	return 0;
}

/**
 * Pulls before a command changes the synced instances, so it changes the
 * item as it is now, and sets it as where {@link updateConfig} pushes the
 * change. Does nothing when this machine doesn't sync.
 */
export async function beginChange(session: Session): Promise<string | undefined> {
	const store = session.config.store;
	if (store === undefined) {
		return undefined;
	}
	const remote = await fetchRemote(session, store);
	if (remote.isErr()) {
		return `Couldn't read your instances from 1Password, so nothing changed: ${remote.error.message}`;
	}
	const pulled = await pull(session, remote.value, store);
	if (pulled.isErr()) {
		return pulled.error.message;
	}
	session.remote = remote.value;
	return undefined;
}

/** Pulls when a command asks for an instance this machine doesn't have yet; says what came. */
export async function syncForMissing(session: Session): Promise<void> {
	const store = session.config.store;
	if (store === undefined) {
		return;
	}
	const remote = await fetchRemote(session, store);
	const pulled = remote.isErr() ? remote : await pull(session, remote.value, store);
	if (pulled.isErr()) {
		warn(session.io, `Couldn't sync with 1Password: ${pulled.error.message}`);
		return;
	}
	if (pulled.value.added.length + pulled.value.removed.length + pulled.value.changed.length > 0) {
		done(session.io, `Synced with 1Password: ${describe(pulled.value)}`);
	}
}

interface InitArgs {
	readonly account: string | undefined;
	readonly vault: string | undefined;
	readonly serviceAccount: boolean;
	readonly yes: boolean;
}

async function init(session: Session, args: InitArgs): Promise<number> {
	const { io } = session;
	const current = session.config.store;
	// Keys are kept in the keyring: check for one before writing to 1Password.
	const keyring = await session.keyring();
	if (keyring.isErr()) {
		return fail(io, `Syncing with 1Password keeps the keys in the keyring, but ${keyring.error.message}`);
	}

	// How to sign in: as asked, or as before.
	let auth: Pick<StoreConfig, "auth" | "account">;
	let client: OnePassword;
	let token: string | undefined;
	if (args.serviceAccount) {
		token =
			session.env["OP_SERVICE_ACCOUNT_TOKEN"] || (await io.askSecret("1Password service account token: "))?.trim();
		if (token === undefined || token === "") {
			return fail(io, "No service account token: set $OP_SERVICE_ACCOUNT_TOKEN, or run this on a terminal");
		}
		auth = { auth: "service-account" };
		client = session.onePassword({ serviceAccountToken: token });
	} else if (current !== undefined && args.account === undefined) {
		auth = { auth: current.auth, account: current.account };
		const existing = await storeClient(session, auth);
		if (existing.isErr()) {
			return fail(io, existing.error.message);
		}
		client = existing.value;
	} else {
		const accounts = await session.onePassword({}).accounts();
		if (accounts.isErr()) {
			return fail(io, accounts.error.message);
		}
		if (accounts.value.length === 0) {
			return fail(
				io,
				"op isn't signed in to any 1Password account: in the 1Password app, turn on Settings → Developer → Integrate with 1Password CLI",
			);
		}
		const wanted = args.account;
		const account =
			wanted !== undefined
				? accounts.value.find((a) => [a.account_uuid, a.email, a.url].includes(wanted))
				: await choose(io, "Which 1Password account?", accounts.value, (a) => `${a.email} (${a.url})`);
		if (account === undefined) {
			return fail(
				io,
				wanted === undefined
					? "Pick the account with --account"
					: `No 1Password account ${wanted}; there's ${accounts.value.map((a) => a.email).join(", ")}`,
			);
		}
		auth = accounts.value.length > 1 ? { auth: "app", account: account.account_uuid } : { auth: "app" };
		client = session.onePassword({ account: account.account_uuid });
	}

	// The item: the one this machine syncs with, or the one tagged hl, which
	// gets this machine's instances too; or a new one, with them.
	let remote: Remote;
	let summary: string;
	if (current !== undefined) {
		const read = await readRemote(session, client, current.vault, current.item);
		if (read.isErr()) {
			return fail(io, read.error.message);
		}
		remote = read.value;
		summary = `Syncs with 1Password, ${where(remote)}`;
	} else {
		const mine = await localSetup(session, session.config);
		if (mine.isErr()) {
			return fail(io, `${mine.error.message}; fix it or remove it, then try again`);
		}
		const found = await client.findItems(ITEM_TAG);
		if (found.isErr()) {
			return fail(io, found.error.message);
		}
		const count = countInstances(mine.value);
		if (found.value.length > 0) {
			const pick =
				found.value.length === 1
					? found.value[0]
					: await choose(
							io,
							"Which item has hl's setup?",
							found.value,
							(i) => `${i.vault.name ?? i.vault.id}/${i.title}`,
						);
			if (pick === undefined) {
				return fail(io, `Several 1Password items are tagged ${ITEM_TAG}; run this on a terminal to pick one`);
			}
			const read = await readRemote(session, client, pick.vault.id, pick.id);
			if (read.isErr()) {
				return fail(io, read.error.message);
			}
			remote = read.value;
			const merged = merge(io, remote.setup, mine.value);
			if (merged.added.length > 0) {
				if (
					!(await confirmWrite(io, args.yes, `Add ${merged.added.join(", ")} to the 1Password item ${where(remote)}?`))
				) {
					return fail(io, "Nothing changed; add --yes to go ahead without asking");
				}
				const edited = await client.editItem(writeItem(remote.item, merged.setup, session.services));
				if (edited.isErr()) {
					return fail(io, edited.error.message);
				}
				remote = { client, item: edited.value, setup: merged.setup };
			}
			summary = `Syncs with 1Password, ${where(remote)}${merged.added.length > 0 ? `; added ${merged.added.length} from this machine` : ""}`;
		} else {
			const vaults = await client.vaults();
			if (vaults.isErr()) {
				return fail(io, vaults.error.message);
			}
			const wanted = args.vault;
			const vault: OnePasswordVault | undefined =
				wanted !== undefined
					? vaults.value.find((v) => v.id === wanted || v.name === wanted)
					: await choose(io, "Which vault should hl's item go in?", vaults.value, (v) => v.name);
			if (vault === undefined) {
				return fail(
					io,
					wanted === undefined
						? "Pick the vault with --vault"
						: `No vault ${wanted}; there's ${vaults.value.map((v) => v.name).join(", ")}`,
				);
			}
			const what = count === 0 ? "an empty one" : `with ${count} instance${count === 1 ? "" : "s"} and their keys`;
			if (!(await confirmWrite(io, args.yes, `Create the 1Password item ${vault.name}/${ITEM_TITLE}, ${what}?`))) {
				return fail(io, "Nothing changed; add --yes to go ahead without asking");
			}
			const created = await client.createItem(vault.id, newItem(mine.value));
			if (created.isErr()) {
				return fail(io, created.error.message);
			}
			const setup = readItem(created.value, session.services);
			if (setup.isErr()) {
				return fail(io, setup.error.message);
			}
			remote = { client, item: created.value, setup: setup.value };
			summary = `Created ${where(remote)} in 1Password`;
		}
	}

	const store: StoreConfig = { kind: "1password", ...auth, vault: remote.item.vault.id, item: remote.item.id };
	const pulled = await pull(session, remote, store);
	if (pulled.isErr()) {
		return fail(io, pulled.error.message);
	}
	// The token goes in only now, so a failed init leaves the one in use.
	if (token !== undefined) {
		const stored = await keyring.value.set(SERVICE_ACCOUNT_KEYRING_ACCOUNT, token);
		if (stored.isErr()) {
			return fail(
				io,
				`Couldn't keep the service account token in the keyring: ${stored.error.message}; run this again`,
			);
		}
	}
	done(io, `${summary}: ${describe(pulled.value)}`);
	io.stderr.write(
		"  Commands use this machine's copy; hl reads 1Password only for hl sync and to add, remove or change instances.\n" +
			"  On another machine signed in to 1Password: hl init 1password\n",
	);
	return 0;
}

/** Returns `remote`'s setup with `mine`'s instances it doesn't have; where both have one, the item's wins. */
function merge(io: Io, remote: Setup, mine: Setup): { setup: Setup; added: string[] } {
	const instances: Record<string, Record<string, SyncedInstance>> = Object.fromEntries(
		Object.entries(remote.instances).map(([service, named]) => [service, { ...named }]),
	);
	const defaults = { ...remote.defaults };
	const keys = new Map(remote.keys);
	const added: string[] = [];
	for (const [service, named] of Object.entries(mine.instances)) {
		for (const [name, instance] of Object.entries(named)) {
			const id = instanceId(service, name);
			if (instances[service]?.[name] !== undefined) {
				warn(io, `${id} is in 1Password already; keeping the one there`);
				continue;
			}
			(instances[service] ??= {})[name] = instance;
			const key = mine.keys.get(id);
			if (key !== undefined) {
				keys.set(id, key);
			}
			added.push(id);
		}
	}
	for (const [service, name] of Object.entries(mine.defaults)) {
		defaults[service] ??= name;
	}
	return { setup: { instances, defaults, keys }, added };
}

function countInstances(setup: Setup): number {
	return Object.values(setup.instances).reduce((count, named) => count + Object.keys(named).length, 0);
}

function where(remote: Remote): string {
	return `${remote.item.vault.name ?? remote.item.vault.id}/${remote.item.title}`;
}

function describe(summary: PullSummary): string {
	const parts = [
		summary.added.length > 0 ? `${summary.added.join(", ")} added` : "",
		summary.changed.length > 0 ? `${summary.changed.join(", ")} changed` : "",
		summary.removed.length > 0 ? `${summary.removed.join(", ")} removed` : "",
	].filter((part) => part !== "");
	const total = `${summary.total} instance${summary.total === 1 ? "" : "s"}`;
	return parts.length === 0 ? `${total}, nothing new` : `${total}; ${parts.join("; ")}`;
}

/** Asks `question` unless `yes`; false when there's no terminal to ask on. */
async function confirmWrite(io: Io, yes: boolean, question: string): Promise<boolean> {
	return yes || (await io.confirm(question)) === true;
}

/** Lists `options` and asks which; undefined when there's no terminal, or no good answer. */
async function choose<T>(
	io: Io,
	question: string,
	options: readonly T[],
	label: (option: T) => string,
): Promise<T | undefined> {
	if (options.length === 1) {
		return options[0];
	}
	io.stderr.write(`${question}\n${options.map((option, i) => `  ${i + 1}) ${label(option)}`).join("\n")}\n`);
	const answer = await io.ask(`Pick 1-${options.length}: `);
	const picked = answer === undefined ? Number.NaN : Number.parseInt(answer, 10);
	return Number.isInteger(picked) ? options[picked - 1] : undefined;
}
