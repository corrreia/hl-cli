import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { unifi } from "./services/unifi/service.ts";
import { FakeOnePassword } from "./testing/fake-onepassword.ts";
import { startFakeUnifi, type FakeUnifi } from "./testing/fake-unifi.ts";
import { createTestHomelab, type TestHomelab } from "./testing/session.ts";

const SITE = { id: "11111111-1111-4111-8111-111111111111", internalReference: "default", name: "Default" };
const KEY = "s3cret-home-key";
const CABIN_KEY = "s3cret-cabin-key";

let home: FakeUnifi;
let cabin: FakeUnifi;
let onePassword: FakeOnePassword;
/** This machine. */
let lab: TestHomelab;
/** Another machine, signed in to the same 1Password. */
let laptop: TestHomelab;

beforeEach(async () => {
	home = await startFakeUnifi({ version: "10.6.106", apiKey: KEY, sites: [SITE], devices: new Map([[SITE.id, []]]) });
	cabin = await startFakeUnifi({
		version: "10.6.106",
		apiKey: CABIN_KEY,
		sites: [SITE],
		devices: new Map([[SITE.id, []]]),
	});
	onePassword = new FakeOnePassword();
	lab = await createTestHomelab([unifi], { onePassword });
	laptop = await createTestHomelab([unifi], { onePassword });
});

afterEach(async () => {
	await home.close();
	await cabin.close();
});

/** Adds unifi@home on `machine`. */
async function addHome(machine: TestHomelab = lab) {
	expect((await machine.run(["instances", "add", "unifi", "home", "--url", home.url], { secret: KEY })).code).toBe(0);
}

/** Runs `hl init 1password` on `machine`, picking HomeLab and saying yes. */
function init(machine: TestHomelab = lab, ...flags: string[]) {
	return machine.run(["init", "1password", ...flags], { answers: ["1"], confirm: true });
}

/** The value of `label` in the section `section` of the hl item. */
function itemField(section: string, label: string): string | undefined {
	const item = onePassword.item();
	const sectionId = item?.sections?.find((s) => s.label === section)?.id;
	return item?.fields?.find((f) => f.section?.id === sectionId && f.label === label)?.value;
}

describe("hl init 1password, on the first machine", () => {
	it("creates the item in the vault picked, with the instances and their keys", async () => {
		await addHome();

		const initialised = await init();

		expect(initialised.code).toBe(0);
		expect(initialised.asked).toEqual([
			"Pick 1-2: ",
			"Create the 1Password item HomeLab/hl, with 1 instance and their keys?",
		]);
		expect(initialised.stderr).toContain("Created HomeLab/hl in 1Password: 1 instance, nothing new");
		expect(itemField("unifi@home", "url")).toBe(home.url);
		expect(itemField("unifi@home", "key")).toBe(KEY);
		expect(itemField("defaults", "unifi")).toBe("home");
	});

	it("keeps this machine's copy: the instances in the file, the keys in the keyring", async () => {
		await addHome();

		await init();

		expect(await lab.readConfig()).toMatchObject({
			store: { kind: "1password", auth: "app", vault: "vault-homelab" },
			instances: { unifi: { home: { url: home.url, secret: { kind: "keyring", account: "unifi/home" } } } },
		});
		expect(await readFile(lab.configPath, "utf8")).not.toContain(KEY);
		expect(lab.keyring?.keys.get("unifi/home")).toBe(KEY);
	});

	it("doesn't call 1Password for commands", async () => {
		await addHome();
		await init();
		onePassword.calls.length = 0;

		expect((await lab.run(["unifi", "sites", "list"])).code).toBe(0);
		expect((await lab.run(["instances", "list"])).code).toBe(0);
		lab.now = new Date(lab.now.getTime() + 2 * 24 * 60 * 60 * 1000);
		expect((await lab.run(["unifi", "sites", "list"])).code).toBe(0);
		await lab.run(["--help"]);

		expect(onePassword.calls).toEqual([]);
		expect(home.requests.at(-1)?.apiKey).toBe(KEY);
	});

	it("writes nothing without a yes", async () => {
		await addHome();

		const initialised = await lab.run(["init", "1password"], { answers: ["1"] });

		expect(initialised.code).toBe(1);
		expect(initialised.stderr).toContain("Nothing changed; add --yes");
		expect(onePassword.items.size).toBe(0);
		expect(await lab.readConfig()).not.toHaveProperty("store");
	});

	it("takes the vault from --vault, without asking", async () => {
		const initialised = await lab.run(["init", "1password", "--vault", "Personal", "--yes"]);

		expect(initialised.code).toBe(0);
		expect(initialised.asked).toEqual([]);
		expect(onePassword.item()?.vault.name).toBe("Personal");
	});

	it("asks which account, when the app has several", async () => {
		onePassword.accounts.push({ account_uuid: "ACCOUNT2", email: "work@example.com", url: "work.1password.com" });

		const initialised = await lab.run(["init", "1password", "--yes"], { answers: ["2", "1"] });

		expect(initialised.code).toBe(0);
		expect(initialised.stderr).toContain("work@example.com (work.1password.com)");
		expect(await lab.readConfig()).toMatchObject({ store: { account: "ACCOUNT2" } });
	});
});

describe("hl init 1password, on another machine", () => {
	beforeEach(async () => {
		await addHome();
		await init();
	});

	it("finds the item, and gets every instance and key, without asking", async () => {
		const initialised = await laptop.run(["init", "1password"]);

		expect(initialised.code).toBe(0);
		expect(initialised.asked).toEqual([]);
		expect(initialised.stderr).toContain("Syncs with 1Password, HomeLab/hl: 1 instance; unifi@home added");
		expect(laptop.keyring?.keys.get("unifi/home")).toBe(KEY);
		onePassword.calls.length = 0;
		expect((await laptop.run(["unifi", "sites", "list"])).code).toBe(0);
		expect(onePassword.calls).toEqual([]);
	});

	it("brings its own instances to the item", async () => {
		await laptop.run(["instances", "add", "unifi", "cabin", "--url", cabin.url], { secret: CABIN_KEY });

		const initialised = await init(laptop);

		expect(initialised.asked).toEqual(["Add unifi@cabin to the 1Password item HomeLab/hl?"]);
		expect(itemField("unifi@cabin", "key")).toBe(CABIN_KEY);
		expect(itemField("defaults", "unifi")).toBe("home");
		expect(await laptop.readConfig()).toMatchObject({ defaults: { unifi: "home" } });
	});

	it("says where to get the instances, without hl init", async () => {
		const listed = await laptop.run(["unifi", "sites", "list"]);

		expect(listed.stderr).toContain("If your hl setup is in 1Password, get it with: hl init 1password");
	});
});

describe("syncing", () => {
	beforeEach(async () => {
		await addHome();
		await init();
		await laptop.run(["init", "1password"]);
	});

	it("adds instances to the item, keys and all", async () => {
		onePassword.calls.length = 0;

		const added = await lab.run(["instances", "add", "unifi", "cabin", "--url", cabin.url], { secret: CABIN_KEY });

		expect(added.code).toBe(0);
		expect(onePassword.calls).toEqual(["getItem", "editItem"]);
		expect(itemField("unifi@cabin", "key")).toBe(CABIN_KEY);
		expect(lab.keyring?.keys.get("unifi/cabin")).toBe(CABIN_KEY);
	});

	it("gets another machine's instance when it's asked for", async () => {
		await lab.run(["instances", "add", "unifi", "cabin", "--url", cabin.url], { secret: CABIN_KEY });

		const listed = await laptop.run(["unifi@cabin", "sites", "list"]);

		expect(listed.code).toBe(0);
		expect(listed.stderr).toContain("Synced with 1Password: 2 instances; unifi@cabin added");
		expect(cabin.requests.at(-1)?.apiKey).toBe(CABIN_KEY);
	});

	it("gets removals and new defaults with hl sync, keys and all", async () => {
		await lab.run(["instances", "add", "unifi", "cabin", "--url", cabin.url], { secret: CABIN_KEY });
		await lab.run(["instances", "use", "unifi", "cabin"]);
		await lab.run(["instances", "remove", "unifi", "home"]);
		expect(onePassword.item()?.sections?.map((s) => s.label)).toEqual(["unifi@cabin", "defaults"]);

		const synced = await laptop.run(["sync"]);

		expect(synced.stderr).toContain("1 instance; unifi@cabin added; unifi@home removed");
		expect(await laptop.readConfig()).toMatchObject({ defaults: { unifi: "cabin" } });
		expect(laptop.keyring?.keys.has("unifi/home")).toBe(false);
		expect(laptop.keyring?.keys.get("unifi/cabin")).toBe(CABIN_KEY);
	});

	it("changes the item as it is now, not as this machine last saw it", async () => {
		await laptop.run(["instances", "add", "unifi", "cabin", "--url", cabin.url], { secret: CABIN_KEY });

		await lab.run(["instances", "use", "unifi", "home"]);

		expect(itemField("unifi@cabin", "key")).toBe(CABIN_KEY);
	});

	it("keeps a change here only once it's in 1Password", async () => {
		onePassword.failEdits = true;

		const added = await lab.run(["instances", "add", "unifi", "cabin", "--url", cabin.url], { secret: CABIN_KEY });

		expect(added.code).toBe(1);
		expect(added.stderr).toContain("1Password: edits refused");
		expect(await lab.readConfig()).not.toMatchObject({ instances: { unifi: { cabin: {} } } });
		expect(lab.keyring?.keys.has("unifi/cabin")).toBe(false);

		const removed = await lab.run(["instances", "remove", "unifi", "home"]);
		expect(removed.code).toBe(1);
		expect(lab.keyring?.keys.get("unifi/home")).toBe(KEY);
	});

	it("keeps what hl doesn't manage in the item", async () => {
		const item = onePassword.item();
		if (item === undefined) {
			throw new Error("no item");
		}
		item.sections?.push({ id: "mine", label: "my notes" });
		item.fields?.push({ id: "note", type: "STRING", label: "todo", value: "upgrade", section: { id: "mine" } });

		await lab.run(["instances", "add", "unifi", "cabin", "--url", cabin.url], { secret: CABIN_KEY });

		expect(itemField("my notes", "todo")).toBe("upgrade");
	});

	it("refuses an item whose default isn't an instance name, changing nothing", async () => {
		const item = onePassword.item();
		const field = item?.fields?.find((f) => f.section?.label === "defaults" && f.label === "unifi");
		if (field === undefined) {
			throw new Error("no default");
		}
		field.value = "Home";

		const synced = await laptop.run(["sync"]);

		expect(synced.code).toBe(1);
		expect(synced.stderr).toContain(`default for unifi, "Home", isn't an instance name`);
		expect((await laptop.run(["instances", "list"])).code).toBe(0);
		expect(laptop.keyring?.keys.get("unifi/home")).toBe(KEY);
	});

	it("drops a default for an instance the item doesn't have", async () => {
		const item = onePassword.item();
		const field = item?.fields?.find((f) => f.section?.label === "defaults" && f.label === "unifi");
		if (field === undefined) {
			throw new Error("no default");
		}
		field.value = "gone";

		await laptop.run(["sync"]);

		expect(await laptop.readConfig()).toMatchObject({ defaults: {} });
	});

	it("doesn't read 1Password for a change that isn't valid", async () => {
		onePassword.calls.length = 0;

		const removed = await lab.run(["instances", "remove", "unifi"]);

		expect(removed.code).toBe(1);
		expect(onePassword.calls).toEqual([]);
	});

	it("needs hl init first", async () => {
		const fresh = await createTestHomelab([unifi], { onePassword });

		const synced = await fresh.run(["sync"]);

		expect(synced.code).toBe(1);
		expect(synced.stderr).toContain("start with: hl init 1password");
	});
});

describe("with a service account", () => {
	it("keeps the token in the keyring, and syncs with it from then on", async () => {
		await addHome();

		const initialised = await lab.run(["init", "1password", "--service-account", "--vault", "HomeLab", "--yes"], {
			secret: "ops_good",
		});

		expect(initialised.code).toBe(0);
		expect(initialised.asked).toEqual(["1Password service account token: "]);
		expect(lab.keyring?.keys.get("1password/service-account")).toBe("ops_good");
		expect(await readFile(lab.configPath, "utf8")).not.toContain("ops_good");
		expect(await lab.readConfig()).toMatchObject({ store: { auth: "service-account" } });

		expect((await lab.run(["sync"])).code).toBe(0);
		expect(onePassword.auths.at(-1)).toEqual({ serviceAccountToken: "ops_good" });
	});

	it("switches a machine that syncs already", async () => {
		await addHome();
		await init();

		const switched = await lab.run(["init", "1password", "--service-account"], { secret: "ops_good" });

		expect(switched.code).toBe(0);
		expect(await lab.readConfig()).toMatchObject({ store: { auth: "service-account" } });
	});

	it("keeps the token in use when a new one can't sync", async () => {
		await addHome();
		await lab.run(["init", "1password", "--service-account", "--vault", "HomeLab", "--yes"], { secret: "ops_good" });

		const switched = await lab.run(["init", "1password", "--service-account"], { secret: "ops_bad" });

		expect(switched.code).toBe(1);
		expect(lab.keyring?.keys.get("1password/service-account")).toBe("ops_good");
	});

	it("doesn't save a token 1Password refuses", async () => {
		const initialised = await lab.run(["init", "1password", "--service-account", "--yes"], { secret: "ops_bad" });

		expect(initialised.code).toBe(1);
		expect(initialised.stderr).toContain("invalid service account token");
		expect(lab.keyring?.keys.size).toBe(0);
	});
});
