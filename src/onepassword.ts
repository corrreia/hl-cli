/**
 * The 1Password CLI, `op`, as far as hl uses it: the accounts it's signed
 * in to, their vaults, and reading, creating and editing items. Items go to
 * `op` as JSON templates through a pipe, so the keys in them are never on a
 * command line or on the disk.
 *
 * Every call costs a round trip to 1Password (about a second), so hl makes
 * as few as it can: one to read its item, one more only to change it.
 */
import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Result, TaggedError } from "better-result";
import { z } from "zod";

const run = promisify(execFile);

/** How long an `op` call may take; long enough to answer the desktop app's prompt. */
const OP_TIMEOUT_MS = 120_000;

/** An `op` call failed: not installed, not signed in, no such item, … */
export class OnePasswordFailed extends TaggedError("OnePasswordFailed")<{
	readonly message: string;
	readonly cause?: unknown;
}> {}

/** How `op` signs in: through the desktop app (it may ask), or with a service account's token (it never asks). */
export interface OnePasswordAuth {
	/** The account, by ID, when signed in through the desktop app to several. */
	readonly account?: string | undefined;
	readonly serviceAccountToken?: string | undefined;
}

const AccountSchema = z.looseObject({ account_uuid: z.string(), email: z.string(), url: z.string() });
const VaultSchema = z.looseObject({ id: z.string(), name: z.string() });
const ItemSummarySchema = z.looseObject({
	id: z.string(),
	title: z.string(),
	vault: z.looseObject({ id: z.string(), name: z.string().optional() }),
});
const SectionSchema = z.looseObject({ id: z.string(), label: z.string().optional() });
const FieldSchema = z.looseObject({
	id: z.string(),
	type: z.string(),
	label: z.string().optional(),
	value: z.string().optional(),
	purpose: z.string().optional(),
	section: z.looseObject({ id: z.string(), label: z.string().optional() }).optional(),
});
const ItemSchema = z.looseObject({
	id: z.string(),
	title: z.string(),
	vault: z.looseObject({ id: z.string(), name: z.string().optional() }),
	sections: z.array(SectionSchema).optional(),
	fields: z.array(FieldSchema).optional(),
});

export type OnePasswordAccount = z.infer<typeof AccountSchema>;
export type OnePasswordVault = z.infer<typeof VaultSchema>;
export type OnePasswordItemSummary = z.infer<typeof ItemSummarySchema>;
export type OnePasswordSection = z.infer<typeof SectionSchema>;
export type OnePasswordField = z.infer<typeof FieldSchema>;
/** An item as `op item get --format json` gives it, with the fields hl doesn't know kept as they are. */
export type OnePasswordItem = z.infer<typeof ItemSchema>;

/** An item to create. */
export interface NewOnePasswordItem {
	readonly title: string;
	readonly category: string;
	readonly tags: readonly string[];
	readonly sections: readonly OnePasswordSection[];
	readonly fields: readonly OnePasswordField[];
}

/** What hl asks of 1Password. */
export interface OnePassword {
	/** The accounts the desktop app is signed in to. */
	accounts(): Promise<Result<OnePasswordAccount[], OnePasswordFailed>>;
	vaults(): Promise<Result<OnePasswordVault[], OnePasswordFailed>>;
	/** The items with `tag`, in every vault it can see. */
	findItems(tag: string): Promise<Result<OnePasswordItemSummary[], OnePasswordFailed>>;
	/** An item, with its values. */
	getItem(vault: string, item: string): Promise<Result<OnePasswordItem, OnePasswordFailed>>;
	createItem(vault: string, item: NewOnePasswordItem): Promise<Result<OnePasswordItem, OnePasswordFailed>>;
	/** Replaces an item with `item`, as `op item get` gave it and changed. */
	editItem(item: OnePasswordItem): Promise<Result<OnePasswordItem, OnePasswordFailed>>;
}

/** Returns 1Password through `op`, signed in with `auth`, running with `env`. */
export function onePasswordCli(auth: OnePasswordAuth, env: NodeJS.ProcessEnv): OnePassword {
	const opEnv: NodeJS.ProcessEnv =
		auth.serviceAccountToken === undefined ? env : { ...env, OP_SERVICE_ACCOUNT_TOKEN: auth.serviceAccountToken };
	// A service account has one account; --account is for the desktop app's.
	const account =
		auth.serviceAccountToken === undefined && auth.account !== undefined ? ["--account", auth.account] : [];

	async function op<T>(
		schema: z.ZodType<T>,
		args: readonly string[],
		input?: string,
	): Promise<Result<T, OnePasswordFailed>> {
		const output = await call([...args, ...account, "--format", "json"], opEnv, input);
		if (output.isErr()) {
			return output;
		}
		let raw: unknown;
		try {
			raw = JSON.parse(output.value);
		} catch (cause: unknown) {
			return Result.err(
				new OnePasswordFailed({ message: `op ${args[0] ?? ""} printed something that isn't JSON`, cause }),
			);
		}
		const parsed = schema.safeParse(raw);
		return parsed.success
			? Result.ok(parsed.data)
			: Result.err(
					new OnePasswordFailed({ message: `op ${args.slice(0, 2).join(" ")} answered in a shape hl doesn't know` }),
				);
	}

	return {
		accounts: () => op(z.array(AccountSchema), ["account", "list"]),
		vaults: () => op(z.array(VaultSchema), ["vault", "list"]),
		async findItems(tag) {
			// `op item list` prints nothing at all, not [], when nothing matches.
			const found = await op(z.array(ItemSummarySchema).or(z.null()), ["item", "list", "--tags", tag]);
			return found.map((items) => items ?? []);
		},
		getItem: (vault, item) => op(ItemSchema, ["item", "get", item, "--vault", vault]),
		createItem: (vault, item) => op(ItemSchema, ["item", "create", "--vault", vault], JSON.stringify(item)),
		editItem: (item) => op(ItemSchema, ["item", "edit", item.id, "--vault", item.vault.id], JSON.stringify(item)),
	};
}

/**
 * Runs `op` with `args`; with `input`, an item's JSON, given as its
 * `--template`. `op` ignores, or refuses, JSON on standard input, and takes
 * a template only as a file: on Linux and macOS it reads a pipe as
 * `/dev/fd/3`, so keys never touch the disk; on Windows they go in a file
 * only this user can read, removed straight after.
 */
async function call(
	args: readonly string[],
	env: NodeJS.ProcessEnv,
	input: string | undefined,
): Promise<Result<string, OnePasswordFailed>> {
	if (input === undefined) {
		return run("op", args, { env, timeout: OP_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }).then(
			({ stdout }) => Result.ok(stdout.trim() === "" ? "null" : stdout),
			(cause: unknown) => Result.err(failure(cause, stderrOf(cause))),
		);
	}
	if (process.platform === "win32") {
		const dir = await mkdtemp(join(tmpdir(), "hl-"));
		const template = join(dir, "item.json");
		try {
			await writeFile(template, input, { mode: 0o600 });
			return await call([...args, "--template", template], env, undefined);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	}
	// Node's pipes are sockets, which `op` can't open as a file: `sh` makes a
	// real pipe, from `cat`, as `op`'s descriptor 3. The arguments stay
	// arguments ("$@"), never shell code.
	const script = 'cat | { op "$@" --template /dev/fd/3 3<&0 </dev/null; }';
	return new Promise((resolve) => {
		const child = spawn("/bin/sh", ["-c", script, "op", ...args], {
			env,
			stdio: ["pipe", "pipe", "pipe"],
			timeout: OP_TIMEOUT_MS,
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
		child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
		child.on("error", (cause) => resolve(Result.err(failure(cause, ""))));
		child.on("close", (code) => {
			if (code === 127 && /op: (command )?not found/.test(stderr)) {
				resolve(Result.err(failure({ code: "ENOENT" }, "")));
				return;
			}
			resolve(
				code === 0 ? Result.ok(stdout) : Result.err(failure(undefined, stderr || `op exited with ${code ?? "?"}`)),
			);
		});
		child.stdin.on("error", () => undefined);
		child.stdin.end(input);
	});
}

/** Returns why an `op` call failed, from what it printed, in one line. */
function failure(cause: unknown, stderr: string): OnePasswordFailed {
	if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT") {
		return new OnePasswordFailed({
			message: "op, the 1Password CLI, isn't installed (https://developer.1password.com/docs/cli/get-started)",
			cause,
		});
	}
	const line = (stderr.trim().split("\n")[0] ?? "").replace(/^\[ERROR\]\s*[\d/: ]*\s*/, "");
	return new OnePasswordFailed({ message: `1Password: ${line || "op failed"}`, cause });
}

function stderrOf(cause: unknown): string {
	return typeof cause === "object" && cause !== null && "stderr" in cause && typeof cause.stderr === "string"
		? cause.stderr
		: "";
}
