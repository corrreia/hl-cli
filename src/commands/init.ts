/**
 * `hl init 1password`: keeps hl's setup (its instances, their keys, and the
 * defaults) in a 1Password item, so every machine signed in to 1Password
 * has it. The first machine creates the item, with the instances it has;
 * the others find it by its tag, and add theirs to it.
 */
import type { Argv } from "yargs";
import type { Config, StoreConfig } from "../config.ts";
import type { OnePassword, OnePasswordItem, OnePasswordVault } from "../onepassword.ts";
import { resolveSecret } from "../secrets.ts";
import { localPart, SERVICE_ACCOUNT_KEYRING_ACCOUNT, type Io, type Session } from "../session.ts";
import { saveConfig } from "../config.ts";
import { ITEM_TAG, keyReference, newItem, readItem, writeItem } from "../store.ts";
import { done, fail, warn } from "./report.ts";

/** Registers `hl init` on `yargs`. */
export function registerInitCommand(yargs: Argv, session: Session): Argv {
	return yargs.command(
		"init <store>",
		"Keep hl's setup in 1Password, so every machine signed in to it has your servers",
		(y) =>
			y
				.positional("store", { type: "string", choices: ["1password"] as const, demandOption: true })
				.option("account", {
					type: "string",
					description: "The 1Password account, by email, sign-in address or ID, if the app has several",
				})
				.option("vault", {
					type: "string",
					description: "The vault to keep hl's item in, by name or ID, when there's none yet",
				})
				.option("service-account", {
					type: "boolean",
					default: false,
					description:
						"Sign in with a service account's token, kept in the keyring, so 1Password never asks to approve hl (the token is read from $OP_SERVICE_ACCOUNT_TOKEN, or asked for)",
				})
				.option("yes", {
					alias: "y",
					type: "boolean",
					default: false,
					description: "Don't ask before writing to 1Password",
				}),
		async (args) => {
			session.exitCode = await initOnePassword(session, {
				account: args.account,
				vault: args.vault,
				serviceAccount: args["service-account"],
				yes: args.yes,
			});
		},
	);
}

interface InitArgs {
	readonly account: string | undefined;
	readonly vault: string | undefined;
	readonly serviceAccount: boolean;
	readonly yes: boolean;
}

async function initOnePassword(session: Session, args: InitArgs): Promise<number> {
	const { io } = session;
	const local = session.config;
	if (local.store !== undefined) {
		done(io, `hl's setup is already in 1Password (item ${local.store.item}); see it with: hl instances list`);
		return 0;
	}

	// How to sign in.
	let client: OnePassword;
	let auth: Pick<StoreConfig, "auth" | "account">;
	let token: string | undefined;
	if (args.serviceAccount) {
		token =
			session.env["OP_SERVICE_ACCOUNT_TOKEN"] || (await io.askSecret("1Password service account token: "))?.trim();
		if (token === undefined || token === "") {
			return fail(io, "No service account token: set $OP_SERVICE_ACCOUNT_TOKEN, or run this on a terminal");
		}
		client = session.onePassword({ serviceAccountToken: token });
		auth = { auth: "service-account" };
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
		client = session.onePassword({ account: account.account_uuid });
		auth = accounts.value.length > 1 ? { auth: "app", account: account.account_uuid } : { auth: "app" };
	}

	// This machine's instances, with their keys, to bring along.
	const keys = new Map<string, string>();
	const localKeys: { service: string; name: string; key: string | undefined }[] = [];
	for (const [service, named] of Object.entries(local.instances)) {
		for (const [name, instance] of Object.entries(named)) {
			if (instance.secret === undefined) {
				localKeys.push({ service, name, key: undefined });
				continue;
			}
			const key = await resolveSecret(instance.secret, session);
			if (key.isErr()) {
				return fail(io, `${service}@${name}: ${key.error.message}; fix it or remove it, then try again`);
			}
			localKeys.push({ service, name, key: key.value });
		}
	}
	const localCount = localKeys.length;

	// The item: the one tagged hl, or a new one.
	const found = await client.findItems(ITEM_TAG);
	if (found.isErr()) {
		return fail(io, found.error.message);
	}
	let item: OnePasswordItem;
	let summary: string;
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
		const got = await client.getItem(pick.vault.id, pick.id);
		if (got.isErr()) {
			return fail(io, got.error.message);
		}
		const remote = readItem(got.value, session.services);
		if (remote.isErr()) {
			return fail(io, remote.error.message);
		}
		// Bring this machine's instances to the item; where both have one by the same name, the item's wins.
		const instances: Record<string, Record<string, Config["instances"][string][string]>> = structuredClone(
			remote.value.instances,
		);
		const defaults: Record<string, string> = { ...remote.value.defaults };
		const added: string[] = [];
		for (const [reference, key] of remote.value.keys) {
			keys.set(reference, key);
		}
		for (const { service, name, key } of localKeys) {
			if (instances[service]?.[name] !== undefined) {
				warn(io, `${service}@${name} is in 1Password already; keeping the one there`);
				continue;
			}
			const instance = local.instances[service]?.[name];
			if (instance === undefined) {
				continue;
			}
			const reference = keyReference(got.value, service, name);
			(instances[service] ??= {})[name] = {
				...instance,
				secret: key === undefined ? undefined : { kind: "1password", reference },
			};
			if (key !== undefined) {
				keys.set(reference, key);
			}
			added.push(`${service}@${name}`);
			if (defaults[service] === undefined && local.defaults[service] === name) {
				defaults[service] = name;
			}
		}
		item = got.value;
		const where = `${got.value.vault.name ?? got.value.vault.id}/${got.value.title}`;
		if (added.length > 0) {
			if (!(await confirmWrite(io, args.yes, `Add ${added.join(", ")} to the 1Password item ${where}?`))) {
				return fail(io, "Nothing changed; add --yes to go ahead without asking");
			}
			const edited = await client.editItem(writeItem(got.value, { instances, defaults }, keys, session.services));
			if (edited.isErr()) {
				return fail(io, edited.error.message);
			}
			item = edited.value;
		}
		const count = Object.values(instances).reduce((n, named) => n + Object.keys(named).length, 0);
		summary = `hl's setup is in 1Password, ${where}: ${count} instance${count === 1 ? "" : "s"}${added.length > 0 ? `, ${added.length} from this machine` : ""}`;
	} else {
		const vaults = await client.vaults();
		if (vaults.isErr()) {
			return fail(io, vaults.error.message);
		}
		const wanted = args.vault;
		const vault: OnePasswordVault | undefined =
			wanted !== undefined
				? vaults.value.find((v) => v.id === wanted || v.name === wanted)
				: vaults.value.length === 1
					? vaults.value[0]
					: await choose(io, "Which vault should hl's item go in?", vaults.value, (v) => v.name);
		if (vault === undefined) {
			return fail(
				io,
				wanted === undefined
					? "Pick the vault with --vault"
					: `No vault ${wanted}; there's ${vaults.value.map((v) => v.name).join(", ")}`,
			);
		}
		const target = { title: "hl", vault };
		const instances: Record<string, Record<string, Config["instances"][string][string]>> = {};
		for (const { service, name, key } of localKeys) {
			const instance = local.instances[service]?.[name];
			if (instance === undefined) {
				continue;
			}
			const reference = keyReference(target, service, name);
			(instances[service] ??= {})[name] = {
				...instance,
				secret: key === undefined ? undefined : { kind: "1password", reference },
			};
			if (key !== undefined) {
				keys.set(reference, key);
			}
		}
		const what =
			localCount === 0 ? "an empty one" : `with ${localCount} instance${localCount === 1 ? "" : "s"} and their keys`;
		if (!(await confirmWrite(io, args.yes, `Create the 1Password item ${vault.name}/hl, ${what}?`))) {
			return fail(io, "Nothing changed; add --yes to go ahead without asking");
		}
		const created = await client.createItem(vault.id, newItem(vault, { instances, defaults: local.defaults }, keys));
		if (created.isErr()) {
			return fail(io, created.error.message);
		}
		item = created.value;
		summary = `Created ${vault.name}/hl in 1Password, with ${localCount} instance${localCount === 1 ? "" : "s"}`;
	}

	// The token, then the pointer: from here on, the setup is read from the item.
	if (token !== undefined) {
		const keyring = await session.keyring();
		const stored = keyring.isErr() ? undefined : await keyring.value.set(SERVICE_ACCOUNT_KEYRING_ACCOUNT, token);
		if (stored === undefined || stored.isErr()) {
			return fail(
				io,
				"Couldn't keep the service account token in the keyring; the item is in 1Password, run this again once there's a keyring",
			);
		}
	}
	const store: StoreConfig = { kind: "1password", ...auth, vault: item.vault.id, item: item.id };
	const saved = await saveConfig(session.configPath, localPart({ ...local, store }));
	if (saved.isErr()) {
		return fail(io, saved.error.message);
	}

	// The keys are in 1Password now: the keyring's copies go.
	for (const [service, named] of Object.entries(local.instances)) {
		for (const [name, instance] of Object.entries(named)) {
			if (instance.secret?.kind !== "keyring") {
				continue;
			}
			const keyring = await session.keyring();
			const deleted = keyring.isErr() ? undefined : await keyring.value.delete(instance.secret.account);
			if (deleted === undefined || deleted.isErr()) {
				warn(io, `Couldn't delete ${service}@${name}'s old key from the keyring; delete it there (service hl)`);
			}
		}
	}
	done(io, summary);
	if (auth.auth === "app") {
		io.stderr.write(
			"  1Password asks to approve hl in each terminal, every 10 minutes idle; for no prompts: hl init 1password --service-account\n",
		);
	}
	io.stderr.write("  On another machine signed in to 1Password: hl init 1password\n");
	return 0;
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
