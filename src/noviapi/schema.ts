// Walidator podzbioru JSON Schema używanego przez noviapi.json (OpenAPI 3.0.3): type,
// properties, required, additionalProperties, items, minItems/maxItems, minLength/maxLength,
// pattern, enum, minimum/maximum, anyOf, oneOf, allOf, not, if/then/else i $ref.
// Emulator używa go z własnym opisem rozkazów (schemas.ts); testy — z plikiem producenta.
// Dokument mówi tylko tyle, że drukarka „sprawdza zgodność otrzymanego JSONa ze schemą”
// i odsyła 400 z listą „pierwszych 10 napotkanych błędów” (tag „Wykonywanie rozkazów”,
// schemat `parse`). Format wpisu znamy z przykładów: `receipt/items/[0]/article/ptu : Length`,
// `daily_report/date : Pattern`, `type : Enum`.

export type Schema = {
	type?: 'object' | 'array' | 'string' | 'integer' | 'number' | 'boolean';
	properties?: Record<string, Schema>;
	required?: string[];
	additionalProperties?: boolean | Schema;
	items?: Schema;
	minItems?: number;
	maxItems?: number;
	minLength?: number;
	maxLength?: number;
	pattern?: string;
	enum?: (string | number | boolean)[];
	minimum?: number;
	maximum?: number;
	anyOf?: Schema[];
	oneOf?: Schema[];
	allOf?: Schema[];
	not?: Schema;
	if?: Schema;
	then?: Schema;
	else?: Schema;
	$ref?: string;
};

/** Rozwiązuje `$ref` (`#/components/schemas/<nazwa>`); emulator referencji nie używa. */
export type Resolver = (ref: string) => Schema;

const MAX_ERRORS = 10; // schemat `parse`: „Zawiera pierwsze 10 napotkanych błędów”

const typeOk = (type: Schema['type'], v: unknown): boolean => {
	switch (type) {
		case 'object':
			return typeof v === 'object' && v !== null && !Array.isArray(v);
		case 'array':
			return Array.isArray(v);
		case 'string':
			return typeof v === 'string';
		case 'integer':
			return typeof v === 'number' && Number.isInteger(v);
		case 'number':
			return typeof v === 'number' && Number.isFinite(v);
		case 'boolean':
			return typeof v === 'boolean';
		default:
			return true;
	}
};

const join = (path: string, key: string) => (path ? `${path}/${key}` : key);

/**
 * Lista błędów `ścieżka : Słowo`; pusta = zgodne ze schematem. wybór: słowa poza Length,
 * Pattern i Enum (Type, Required, AdditionalProperties, Items, Minimum, Maximum, AnyOf,
 * OneOf, Not) dokument nie podaje — sterownik nie może ich parsować, tylko zapisać w logu.
 */
export function validate(schema: Schema, value: unknown, resolve?: Resolver, path = ''): string[] {
	const errors: string[] = [];
	walk(schema, value, path, errors, resolve);
	return errors.slice(0, MAX_ERRORS);
}

function walk(s: Schema, v: unknown, path: string, out: string[], resolve?: Resolver): void {
	if (s.$ref) {
		if (!resolve) throw new Error(`Brak resolvera dla ${s.$ref}`);
		// OpenAPI 3.0: pola obok `$ref` są ignorowane.
		return walk(resolve(s.$ref), v, path, out, resolve);
	}
	const fail = (p: string, word: string) => out.push(`${p} : ${word}`);
	if (!typeOk(s.type, v)) return void fail(path, 'Type');

	if (s.enum && !s.enum.some((e) => e === v)) fail(path, 'Enum');
	if (typeof v === 'string') {
		const len = [...v].length; // JSON Schema liczy znaki, nie bajty UTF-8
		if ((s.minLength !== undefined && len < s.minLength) || (s.maxLength !== undefined && len > s.maxLength)) fail(path, 'Length');
		if (s.pattern !== undefined && !new RegExp(s.pattern).test(v)) fail(path, 'Pattern');
	}
	if (typeof v === 'number') {
		if (s.minimum !== undefined && v < s.minimum) fail(path, 'Minimum');
		if (s.maximum !== undefined && v > s.maximum) fail(path, 'Maximum');
	}
	if (Array.isArray(v)) {
		if ((s.minItems !== undefined && v.length < s.minItems) || (s.maxItems !== undefined && v.length > s.maxItems)) fail(path, 'Items');
		if (s.items) v.forEach((item, i) => walk(s.items!, item, join(path, `[${i}]`), out, resolve));
	}
	if (typeOk('object', v)) {
		const o = v as Record<string, unknown>;
		for (const key of s.required ?? []) if (!(key in o)) fail(join(path, key), 'Required');
		for (const [key, val] of Object.entries(o)) {
			const sub = s.properties?.[key];
			if (sub) walk(sub, val, join(path, key), out, resolve);
			else if (s.additionalProperties === false) fail(join(path, key), 'AdditionalProperties');
			else if (typeof s.additionalProperties === 'object') walk(s.additionalProperties, val, join(path, key), out, resolve);
		}
	}

	const ok = (sub: Schema) => validate(sub, v, resolve, path).length === 0;
	if (s.allOf) for (const sub of s.allOf) walk(sub, v, path, out, resolve);
	if (s.anyOf && !s.anyOf.some(ok)) {
		// Przykład z dokumentu wskazuje pole wewnątrz gałęzi (`…/[0]/article/ptu`), więc
		// raportowane są błędy gałęzi nazwanej kluczem obiektu, a gdy takiej nie ma — AnyOf.
		const keys = typeOk('object', v) ? Object.keys(v as object) : [];
		const branch = s.anyOf.find((b) => keys.length === 1 && b.properties && keys[0] in b.properties);
		if (branch) walk(branch, v, path, out, resolve);
		else fail(path, 'AnyOf');
	}
	if (s.oneOf && s.oneOf.filter(ok).length !== 1) fail(path, 'OneOf');
	if (s.not && ok(s.not)) fail(path, 'Not');
	if (s.if) {
		const branch = ok(s.if) ? s.then : s.else;
		if (branch) walk(branch, v, path, out, resolve);
	}
}
