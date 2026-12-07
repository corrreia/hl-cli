/**
 * 1Password in memory, for tests: accounts, vaults and items, as `op`
 * would give them, and a count of the calls each run makes.
 */
import { Result } from "better-result";
import {
	OnePasswordFailed,
	type NewOnePasswordItem,
	type OnePassword,
	type OnePasswordAccount,
	type OnePasswordAuth,
	type OnePasswordItem,
	type OnePasswordVault,
} from "../onepassword.ts";

interface StoredItem {
	item: OnePasswordItem;
	readonly tags: readonly string[];
}

export class FakeOnePassword {
	readonly accounts: OnePasswordAccount[] = [
		{ account_uuid: "ACCOUNT1", email: "me@example.com", url: "my.1password.com" },
	];
	readonly vaults: OnePasswordVault[] = [
		{ id: "vault-homelab", name: "HomeLab" },
		{ id: "vault-personal", name: "Personal" },
	];
	readonly items = new Map<string, StoredItem>();
	/** The calls made, as `method`, in order. */
	readonly calls: string[] = [];
	/** How each client was signed in. */
	readonly auths: OnePasswordAuth[] = [];
	/** The service account token that works, if any; others fail. */
	serviceAccountToken: string | undefined = "ops_good";
	/** Whether edits fail, as when the vault is read-only. */
	failEdits = false;
	private nextId = 1;

	/** Returns the item tagged hl, or the only item. */
	item(): OnePasswordItem | undefined {
		return [...this.items.values()][0]?.item;
	}

	client(auth: OnePasswordAuth): OnePassword {
		this.auths.push(auth);
		const denied = () =>
			auth.serviceAccountToken !== undefined && auth.serviceAccountToken !== this.serviceAccountToken
				? Result.err(new OnePasswordFailed({ message: "1Password: invalid service account token" }))
				: undefined;
		const call = <T>(name: string, f: () => Result<T, OnePasswordFailed>): Promise<Result<T, OnePasswordFailed>> => {
			this.calls.push(name);
			return Promise.resolve(denied() ?? f());
		};
		return {
			accounts: () => call("accounts", () => Result.ok(structuredClone(this.accounts))),
			vaults: () => call("vaults", () => Result.ok(structuredClone(this.vaults))),
			findItems: (tag) =>
				call("findItems", () =>
					Result.ok(
						[...this.items.values()]
							.filter((stored) => stored.tags.includes(tag))
							.map(({ item }) => ({ id: item.id, title: item.title, vault: item.vault })),
					),
				),
			getItem: (vault, id) =>
				call("getItem", () => {
					const stored = this.items.get(id);
					return stored === undefined || stored.item.vault.id !== vault
						? Result.err(new OnePasswordFailed({ message: `1Password: "${id}" isn't an item in the vault` }))
						: Result.ok(structuredClone(stored.item));
				}),
			createItem: (vault, item) => call("createItem", () => this.create(vault, item)),
			editItem: (item) =>
				call("editItem", () => {
					if (this.failEdits) {
						return Result.err(new OnePasswordFailed({ message: "1Password: edits refused" }));
					}
					const stored = this.items.get(item.id);
					if (stored === undefined) {
						return Result.err(new OnePasswordFailed({ message: `1Password: no item ${item.id}` }));
					}
					stored.item = structuredClone(item);
					return Result.ok(structuredClone(item));
				}),
		};
	}

	private create(vaultId: string, item: NewOnePasswordItem): Result<OnePasswordItem, OnePasswordFailed> {
		const vault = this.vaults.find((v) => v.id === vaultId);
		if (vault === undefined) {
			return Result.err(new OnePasswordFailed({ message: `1Password: no vault ${vaultId}` }));
		}
		const id = `item${this.nextId++}`;
		const created: OnePasswordItem = {
			id,
			title: item.title,
			vault: { id: vault.id, name: vault.name },
			sections: structuredClone([...item.sections]),
			fields: structuredClone([...item.fields]),
		};
		this.items.set(id, { item: created, tags: [...item.tags] });
		return Result.ok(structuredClone(created));
	}
}
