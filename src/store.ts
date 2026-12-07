/**
 * hl's setup as a 1Password item: one Secure Note, tagged `hl`, with a
 * section for each instance, named `<service>@<name>`, and a `defaults`
 * section naming each service's default instance:
 *
 *     immich@casa     url       https://immich.example.net
 *                     key       ••••••••   (concealed)
 *                     insecure  yes        (only when it is)
 *                     base path, pinned version, and context flags such as site
 *     defaults        immich    casa
 *
 * This module only converts between the item and a {@link Setup}; see
 * `sync.ts` for when hl reads and writes it. Sections and fields hl doesn't
 * manage are left as they are.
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
	"hl's homelab setup: each section is a server. Change it with `hl instances add|remove|use`, or here and then `hl sync`; set up another machine with `hl init 1password`.";

/** The fields of an instance's section that aren't context flags. */
const URL = "url";
const KEY = "key";
const INSECURE = "insecure";
const BASE_PATH = "base path";
const PINNED_VERSION = "pinned version";
const RESERVED = new Set([URL, KEY, INSECURE, BASE_PATH, PINNED_VERSION]);

/** An instance as the item has it: no key reference, no detected version. */
export type SyncedInstance = Omit<InstanceConfig, "secret" | "detected">;

/** What the item holds: instances, defaults, and keys by `<service>@<name>`. */
export interface Setup {
	readonly instances: Readonly<Record<string, Readonly<Record<string, SyncedInstance>>>>;
	readonly defaults: Config["defaults"];
	readonly keys: ReadonlyMap<string, string>;
}

/** The item isn't a setup hl can read. */
export class InvalidItem extends TaggedError("InvalidItem")<{ readonly message: string }> {}

/** Returns `<service>@<name>`, how the item and the keys name an instance. */
export function instanceId(service: string, name: string): string {
	return `${service}@${name}`;
}

/** Reads the setup in `item`, for the services hl knows; sections for others are left alone. */
export function readItem(item: OnePasswordItem, services: readonly ServiceDefinition[]): Result<Setup, InvalidItem> {
	const known = new Set(services.map((service) => service.id));
	const instances: Record<string, Record<string, SyncedInstance>> = {};
	const defaults: Record<string, string> = {};
	const keys = new Map<string, string>();
	for (const section of item.sections ?? []) {
		const fields = (item.fields ?? []).filter((field) => field.section?.id === section.id);
		const value = (label: string) => fields.find((field) => field.label === label)?.value || undefined;
		if (section.label === DEFAULTS_LABEL) {
			for (const field of fields) {
				if (field.label === undefined || !known.has(field.label) || !field.value) {
					continue;
				}
				if (!InstanceNameSchema.safeParse(field.value).success) {
					return Result.err(
						new InvalidItem({
							message: `The 1Password item's default for ${field.label}, "${field.value}", isn't an instance name (lower-case letters, digits and dashes); fix it in 1Password`,
						}),
					);
				}
				defaults[field.label] = field.value;
			}
			continue;
		}
		const parsedLabel = parseLabel(section.label, known);
		if (parsedLabel === undefined) {
			continue;
		}
		const [service, name] = parsedLabel;
		const context: Record<string, string> = {};
		for (const field of fields) {
			if (field.label !== undefined && !RESERVED.has(field.label) && field.value) {
				context[field.label] = field.value;
			}
		}
		const parsed = InstanceSchema.omit({ secret: true, detected: true }).safeParse({
			url: value(URL),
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
		(instances[service] ??= {})[name] = parsed.data;
		const key = value(KEY);
		if (key !== undefined) {
			keys.set(instanceId(service, name), key);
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

/**
 * Returns `base` with its hl sections replaced by `setup`'s. Sections and
 * fields hl doesn't manage stay; fields keep their IDs.
 */
export function writeItem(
	base: OnePasswordItem,
	setup: Setup,
	services: readonly ServiceDefinition[],
): OnePasswordItem {
	const known = new Set(services.map((service) => service.id));
	const managed = (label: string | undefined) => label === DEFAULTS_LABEL || parseLabel(label, known) !== undefined;
	const managedIds = new Set(
		(base.sections ?? []).filter((section) => managed(section.label)).map((section) => section.id),
	);
	const content = setupContent(base, setup);
	return {
		...base,
		sections: [...(base.sections ?? []).filter((section) => !managedIds.has(section.id)), ...content.sections],
		fields: [
			...(base.fields ?? []).filter((field) => field.section === undefined || !managedIds.has(field.section.id)),
			...content.fields,
		],
	};
}

/** Returns a new item with `setup`. */
export function newItem(setup: Setup): NewOnePasswordItem {
	const content = setupContent({ sections: [], fields: [] }, setup);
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

/** Returns the sections and fields of `setup`, reusing `base`'s IDs where the labels match. */
function setupContent(
	base: Pick<OnePasswordItem, "sections" | "fields">,
	setup: Setup,
): { sections: OnePasswordSection[]; fields: OnePasswordField[] } {
	const sections: OnePasswordSection[] = [];
	const fields: OnePasswordField[] = [];
	const addSection = (label: string, values: readonly (readonly [string, string, string])[]) => {
		const sectionId =
			base.sections?.find((section) => section.label === label)?.id ?? `hl_${label.replace(/[^a-z0-9]+/gi, "_")}`;
		sections.push({ id: sectionId, label });
		for (const [fieldLabel, type, value] of values) {
			const existing = base.fields?.find((field) => field.section?.id === sectionId && field.label === fieldLabel);
			fields.push({
				id: existing?.id ?? `${sectionId}_${fieldLabel.replace(/[^a-z0-9]+/gi, "_")}`,
				type,
				label: fieldLabel,
				value,
				section: { id: sectionId, label },
			});
		}
	};
	for (const [service, named] of sorted(setup.instances)) {
		for (const [name, instance] of sorted(named)) {
			const values: [string, string, string][] = [[URL, "URL", instance.url]];
			const key = setup.keys.get(instanceId(service, name));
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
			for (const [flag, value] of sorted(instance.context)) {
				values.push([flag, "STRING", value]);
			}
			addSection(instanceId(service, name), values);
		}
	}
	const defaults = sorted(setup.defaults);
	if (defaults.length > 0) {
		addSection(
			DEFAULTS_LABEL,
			defaults.map(([service, name]) => [service, "STRING", name] as const),
		);
	}
	return { sections, fields };
}

/** Returns `setup` as text, the same for equal setups, to tell whether the item needs writing. */
export function setupFingerprint(setup: Setup): string {
	return JSON.stringify(
		{ instances: setup.instances, defaults: setup.defaults, keys: Object.fromEntries(setup.keys) },
		(_key, inner: unknown) =>
			inner !== null && typeof inner === "object" && !Array.isArray(inner)
				? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a.localeCompare(b)))
				: inner,
	);
}

function sorted<T>(record: Readonly<Record<string, T>>): [string, T][] {
	return Object.entries(record).sort(([a], [b]) => a.localeCompare(b));
}
