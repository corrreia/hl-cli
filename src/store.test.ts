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

/** Adds unifi@home on `machine`, with its key in the keyring. */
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
		expect(initialised.stderr).toContain("Created HomeLab/hl in 1Password, with 1 instance");
		expect(onePassword.item()?.vault.name).toBe("HomeLab");
		expect(itemField("unifi@home", "url")).toBe(home.url);
		expect(itemField("unifi@home", "key")).toBe(KEY);
		expect(itemField("defaults", "unifi")).toBe("home");
	});

	it("leaves only where the item is in the config file, and takes the key out of the keyring", async () => {
		await addHome();

		await init();

		const config = await lab.readConfig();
		expect(config).toMatchObject({ store: { kind: "1password", auth: "app", vault: "vault-homelab" }, instances: {} });
		expect(await readFile(lab.configPath, "utf8")).not.toContain(KEY);
		expect(await readFile(lab.configPath, "utf8")).not.toContain(home.url);
		expect(lab.keyring?.keys.size).toBe(0);
	});

	it("then reads the setup and the key from the item, in one call", async () => {
		await addHome();
		await init();
		onePassword.calls.length = 0;

		const listed = await lab.run(["unifi", "sites", "list"]);

		expect(listed.code).toBe(0);
		expect(home.requests.at(-1)?.apiKey).toBe(KEY);
		expect(onePassword.calls).toEqual(["getItem"]);
	});

	it("doesn't call 1Password for help", async () => {
		await addHome();
		await init();
		onePassword.calls.length = 0;

		await lab.run(["--help"]);

		expect(onePassword.calls).toEqual([]);
	});

	it("writes nothing without a yes", async () => {
		await addHome();

		const initialised = await lab.run(["init", "1password"], { answers: ["1"] });

		expect(initialised.code).toBe(1);
		expect(initialised.stderr).toContain("Nothing changed; add --yes");
		expect(onePassword.items.size).toBe(0);
		expect(lab.keyring?.keys.get("unifi/home")).toBe(KEY);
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
		expect(onePassword.auths.at(-1)).toEqual({ account: "ACCOUNT2" });
	});
});

describe("hl init 1password, on another machine", () => {
	beforeEach(async () => {
		await addHome();
		await init();
	});

	it("finds the item, and has every instance, without asking", async () => {
		const initialised = await laptop.run(["init", "1password"]);

		expect(initialised.code).toBe(0);
		expect(initialised.asked).toEqual([]);
		expect(initialised.stderr).toContain("hl's setup is in 1Password, HomeLab/hl: 1 instance");
		expect((await laptop.run(["unifi", "sites", "list"])).code).toBe(0);
		expect(home.requests.at(-1)?.apiKey).toBe(KEY);
	});

	it("brings its own instances to the item", async () => {
		await laptop.run(["instances", "add", "unifi", "cabin", "--url", cabin.url], { secret: CABIN_KEY });

		const initialised = await init(laptop);

		expect(initialised.asked).toEqual(["Add unifi@cabin to the 1Password item HomeLab/hl?"]);
		expect(itemField("unifi@cabin", "key")).toBe(CABIN_KEY);
		expect(itemField("defaults", "unifi")).toBe("home");
		expect((await lab.run(["unifi@cabin", "sites", "list"])).code).toBe(0);
		expect(cabin.requests.at(-1)?.apiKey).toBe(CABIN_KEY);
	});

	it("says where the item is, without hl init", async () => {
		const listed = await laptop.run(["unifi", "sites", "list"]);

		expect(listed.stderr).toContain("If your hl setup is in 1Password, get it with: hl init 1password");
	});
});

describe("with the setup in 1Password", () => {
	beforeEach(async () => {
		await addHome();
		await init();
		await laptop.run(["init", "1password"]);
	});

	it("adds instances to the item, keys and all, for every machine", async () => {
		const added = await lab.run(["instances", "add", "unifi", "cabin", "--url", cabin.url], { secret: CABIN_KEY });

		expect(added.code).toBe(0);
		expect(added.stderr).toContain("key: 1password: op://HomeLab/hl/unifi@cabin/key");
		expect(itemField("unifi@cabin", "key")).toBe(CABIN_KEY);
		expect(lab.keyring?.keys.size).toBe(0);
		expect(await readFile(lab.configPath, "utf8")).not.toContain(CABIN_KEY);
		expect((await laptop.run(["unifi@cabin", "sites", "list"])).code).toBe(0);
		expect(cabin.requests.at(-1)?.apiKey).toBe(CABIN_KEY);
	});

	it("changes the default and removes instances in the item", async () => {
		await lab.run(["instances", "add", "unifi", "cabin", "--url", cabin.url], { secret: CABIN_KEY });

		await laptop.run(["instances", "use", "unifi", "cabin"]);
		expect(itemField("defaults", "unifi")).toBe("cabin");
		await lab.run(["instances", "remove", "unifi", "home"]);

		expect(onePassword.item()?.sections?.map((s) => s.label)).toEqual(["unifi@cabin", "defaults"]);
		const listed = await laptop.run(["instances", "list", "-o", "json"]);
		expect(JSON.parse(listed.stdout)).toMatchObject([{ service: "unifi", name: "cabin", default: "*" }]);
	});

	it("keeps the versions servers report in the config file, not the item", async () => {
		lab.now = new Date(lab.now.getTime() + 2 * 24 * 60 * 60 * 1000);
		onePassword.calls.length = 0;

		expect((await lab.run(["unifi", "sites", "list"])).code).toBe(0);

		expect(onePassword.calls).toEqual(["getItem"]);
		expect(await lab.readConfig()).toMatchObject({ versions: { "unifi@home": { version: "10.6.106" } } });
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

	it("wants the key itself, not a command or variable", async () => {
		const added = await lab.run(["instances", "add", "unifi", "cabin", "--url", cabin.url, "--api-key-env", "KEY"]);

		expect(added.code).toBe(1);
		expect(added.stderr).toContain("hl's setup is in 1Password, so the API key goes there too");
	});

	it("says when 1Password can't be read", async () => {
		onePassword.items.clear();

		const listed = await lab.run(["unifi", "sites", "list"]);

		expect(listed.code).toBe(1);
		expect(listed.stderr).toContain("Couldn't read hl's setup from 1Password:");
	});
});

describe("with a service account", () => {
	it("keeps the token in the keyring, and signs in with it from then on", async () => {
		await addHome();

		const initialised = await lab.run(["init", "1password", "--service-account", "--vault", "HomeLab", "--yes"], {
			secret: "ops_good",
		});

		expect(initialised.code).toBe(0);
		expect(initialised.asked).toEqual(["1Password service account token: "]);
		expect(lab.keyring?.keys.get("1password/service-account")).toBe("ops_good");
		expect(await readFile(lab.configPath, "utf8")).not.toContain("ops_good");
		expect(await lab.readConfig()).toMatchObject({ store: { auth: "service-account" } });

		expect((await lab.run(["unifi", "sites", "list"])).code).toBe(0);
		expect(onePassword.auths.at(-1)).toEqual({ serviceAccountToken: "ops_good" });
	});

	it("doesn't save a token 1Password refuses", async () => {
		const initialised = await lab.run(["init", "1password", "--service-account", "--yes"], { secret: "ops_bad" });

		expect(initialised.code).toBe(1);
		expect(initialised.stderr).toContain("invalid service account token");
		expect(lab.keyring?.keys.size).toBe(0);
		expect(await lab.readConfig().catch(() => undefined)).toBeUndefined();
	});
});
