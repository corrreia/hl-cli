/**
 * hl's setup kept in 1Password: one Secure Note, tagged `hl`, with a
 * section for each instance, named `<service>@<name>`, and a `defaults`
 * section naming each service's default instance:
 *
 *     immich@casa     url       https://immich.example.net
 *                     key       ••••••••   (concealed)
 *                     insecure  yes        (only when it is)
 *                     base path, pinned version, and context flags such as site
 *     defaults        immich    casa
 *
 * The item is the setup; the config file then only says where the item is,
 * and keeps the versions this machine's servers reported, which are a
 * cache. Sections and fields hl doesn't manage are left as they are.
 */
import { Result, TaggedError } from "better-result";
import { z } from "zod";
import { InstanceNameSchema, InstanceSchema, type Config, type InstanceConfig } from "./config.ts";
import type { NewOnePasswordItem, OnePasswordField, OnePasswordItem, OnePasswordSection } from "./onepassword.ts";
import type { ServiceDefinition } from "./service.ts";

/** The tag hl finds its item by. */
export const ITEM_TAG = "hl";
/** The title of the item hl creates. */
export const ITEM_TITLE = "hl";

const DEFAULTS_LABEL = "defaults";
const NOTES =
	"hl's homelab setup: each section is a server. Change it with `hl instances add|remove|use`, or here; set up another machine with `hl init 1password`.";

/** The fields of an instance's section that aren't context flags. */
const URL = "url";
const KEY = "key";
const INSECURE = "insecure";
const BASE_PATH = "base path";
const PINNED_VERSION = "pinned version";
const RESERVED = new Set([URL, KEY, INSECURE, BASE_PATH, PINNED_VERSION]);

/** The item isn't a setup hl can read. */
export class InvalidItem extends TaggedError("InvalidItem")<{ readonly message: string }> {}

/** The servers and defaults in the item, and the keys, by reference. */
export interface ItemSetup {
	readonly instances: Config["instances"];
	readonly defaults: Config["defaults"];
	/** Each instance's key, by its {@link keyReference}. */
	readonly keys: ReadonlyMap<string, string>;
}

/** Returns the reference to the key of `service@name` in `item`, as `op read` takes it. */
export function keyReference(item: Pick<OnePasswordItem, "title" | "vault">, service: string, name: string): string {
	return `op://${item.vault.name ?? item.vault.id}/${item.title}/${service}@${name}/${KEY}`;
}

/** Reads the setup in `item`, for the services hl knows. */
export function readItem(
	item: OnePasswordItem,
	services: readonly ServiceDefinition[],
): Result<ItemSetup, InvalidItem> {
	const known = new Set(services.map((service) => service.id));
	const instances: Record<string, Record<string, InstanceConfig>> = {};
	const defaults: Record<string, string> = {};
	const keys = new Map<string, string>();
	for (const section of item.sections ?? []) {
		const fields = (item.fields ?? []).filter((field) => field.section?.id === section.id);
		const value = (label: string) => fields.find((field) => field.label === label)?.value || undefined;
		if (section.label === DEFAULTS_LABEL) {
			for (const field of fields) {
				if (field.label !== undefined && known.has(field.label) && field.value) {
					defaults[field.label] = field.value;
				}
			}
			continue;
		}
		const instance = parseLabel(section.label, known);
		if (instance === undefined) {
			continue;
		}
		const context: Record<string, string> = {};
		for (const field of fields) {
			if (field.label !== undefined && !RESERVED.has(field.label) && field.value) {
				context[field.label] = field.value;
			}
		}
		const key = value(KEY);
		const parsed = InstanceSchema.safeParse({
			url: value(URL),
			secret: key === undefined ? undefined : { kind: "1password", reference: keyReference(item, ...instance) },
			insecure: value(INSECURE) === "yes",
			basePath: value(BASE_PATH),
			context,
			pinnedVersion: value(PINNED_VERSION),
		});
		if (!parsed.success) {
			return Result.err(
				new InvalidItem({
					message: `The section ${section.label ?? "?"} of the 1Password item isn't an instance hl can use:\n${z.prettifyError(parsed.error)}`,
				}),
			);
		}
		const [service, name] = instance;
		(instances[service] ??= {})[name] = parsed.data;
		if (key !== undefined) {
			keys.set(keyReference(item, service, name), key);
		}
	}
	return Result.ok({ instances, defaults, keys });
}

/** Returns `[service, name]` from a section labelled `service@name`, if the service is one hl knows. */
function parseLabel(label: string | undefined, known: ReadonlySet<string>): readonly [string, string] | undefined {
	const at = label?.lastIndexOf("@") ?? -1;
	if (label === undefined || at <= 0) {
		return undefined;
	}
	const service = label.slice(0, at);
	const name = label.slice(at + 1);
	return known.has(service) && InstanceNameSchema.safeParse(name).success ? [service, name] : undefined;
}

/** The sections and fields of the setup `config` and `keys` make. */
interface Content {
	readonly sections: OnePasswordSection[];
	readonly fields: OnePasswordField[];
}

/**
 * Returns `base` with its hl sections replaced by `config`'s instances and
 * defaults, and `keys`' keys; or a new item with them, when there is no
 * `base`. Sections and fields hl doesn't manage stay; fields keep their IDs.
 */
export function writeItem(
	base: OnePasswordItem,
	config: Config,
	keys: ReadonlyMap<string, string>,
	services: readonly ServiceDefinition[],
): OnePasswordItem {
	const known = new Set(services.map((service) => service.id));
	const managed = (label: string | undefined) => label === DEFAULTS_LABEL || parseLabel(label, known) !== undefined;
	const content = setupContent(base, config, keys);
	const managedIds = new Set(
		(base.sections ?? []).filter((section) => managed(section.label)).map((section) => section.id),
	);
	return {
		...base,
		sections: [...(base.sections ?? []).filter((section) => !managedIds.has(section.id)), ...content.sections],
		fields: [
			...(base.fields ?? []).filter((field) => field.section === undefined || !managedIds.has(field.section.id)),
			...content.fields,
		],
	};
}

/** Returns a new item with `config`'s setup, to create in `vault`. */
export function newItem(
	vault: { readonly id: string; readonly name: string },
	config: Config,
	keys: ReadonlyMap<string, string>,
): NewOnePasswordItem {
	const content = setupContent({ title: ITEM_TITLE, vault, sections: [], fields: [] }, config, keys);
	return {
		title: ITEM_TITLE,
		category: "SECURE_NOTE",
		tags: [ITEM_TAG],
		sections: content.sections,
		fields: [
			{ id: "notesPlain", type: "STRING", purpose: "NOTES", label: "notesPlain", value: NOTES },
			...content.fields,
		],
	};
}

/** Returns the sections and fields of `config`'s setup, reusing `base`'s IDs where the labels match. */
function setupContent(
	base: Pick<OnePasswordItem, "title" | "vault" | "sections" | "fields">,
	config: Config,
	keys: ReadonlyMap<string, string>,
): Content {
	const sections: OnePasswordSection[] = [];
	const fields: OnePasswordField[] = [];
	const addSection = (label: string, values: readonly (readonly [string, string, string])[]) => {
		const existing = base.sections?.find((section) => section.label === label);
		const sectionId = existing?.id ?? `hl_${label.replace(/[^a-z0-9]+/gi, "_")}`;
		sections.push({ id: sectionId, label });
		for (const [fieldLabel, type, value] of values) {
			const existingField = base.fields?.find((field) => field.section?.id === sectionId && field.label === fieldLabel);
			fields.push({
				id: existingField?.id ?? `${sectionId}_${fieldLabel.replace(/[^a-z0-9]+/gi, "_")}`,
				type,
				label: fieldLabel,
				value,
				section: { id: sectionId, label },
			});
		}
	};
	for (const service of Object.keys(config.instances).sort()) {
		for (const [name, instance] of Object.entries(config.instances[service] ?? {}).sort(([a], [b]) =>
			a.localeCompare(b),
		)) {
			const key = keys.get(keyReference(base, service, name));
			const values: [string, string, string][] = [[URL, "URL", instance.url]];
			if (key !== undefined) {
				values.push([KEY, "CONCEALED", key]);
			}
			if (instance.insecure) {
				values.push([INSECURE, "STRING", "yes"]);
			}
			if (instance.basePath !== undefined) {
				values.push([BASE_PATH, "STRING", instance.basePath]);
			}
			if (instance.pinnedVersion !== undefined) {
				values.push([PINNED_VERSION, "STRING", instance.pinnedVersion]);
			}
			for (const [flag, value] of Object.entries(instance.context).sort(([a], [b]) => a.localeCompare(b))) {
				values.push([flag, "STRING", value]);
			}
			addSection(`${service}@${name}`, values);
		}
	}
	const defaults = Object.entries(config.defaults).sort(([a], [b]) => a.localeCompare(b));
	if (defaults.length > 0) {
		addSection(
			DEFAULTS_LABEL,
			defaults.map(([service, name]) => [service, "STRING", name] as const),
		);
	}
	return { sections, fields };
}

/**
 * Returns what of `config` and `keys` goes in the item, as text, to tell
 * whether a change needs writing to 1Password or only to the config file.
 */
export function itemSnapshot(config: Config, keys: ReadonlyMap<string, string>): string {
	const instances = Object.fromEntries(
		Object.entries(config.instances).map(([service, named]) => [
			service,
			Object.fromEntries(
				Object.entries(named).map(([name, { detected: _detected, secret, ...rest }]) => [
					name,
					{ ...rest, key: secret?.kind === "1password" ? keys.get(secret.reference) : undefined },
				]),
			),
		]),
	);
	return stableJson({ instances, defaults: config.defaults });
}

/** Returns `value` as JSON with every object's keys sorted, so equal values give equal text. */
function stableJson(value: unknown): string {
	return JSON.stringify(value, (_key, inner: unknown) =>
		inner !== null && typeof inner === "object" && !Array.isArray(inner)
			? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a.localeCompare(b)))
			: inner,
	);
}
