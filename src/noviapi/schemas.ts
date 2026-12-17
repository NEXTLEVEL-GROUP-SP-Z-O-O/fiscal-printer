// Schematy żądań NoviAPI 1.0.4, które emulator przyjmuje — własny zapis ograniczeń pól
// z noviapi.json (nazwy schematów producenta w komentarzach). Test noviapi.test.ts porównuje
// je z plikiem producenta po normalizacji, więc każda różnica w nazwie, typie, długości
// czy wzorcu jest czerwonym testem. Kwoty, ilości i kursy są NAPISAMI w złotych z kropką.
import type { Schema } from './schema.ts';

/** Kwota w złotych: do 9 cyfr i do 2 po kropce. Wzorzec dopuszcza też `""` i `"."`. */
export const AMOUNT = '^\\d{0,9}(\\.\\d{0,2})?$';
/** Ilość (`article.quantity`) i totalizery: do 6 miejsc po kropce. */
export const QUANTITY = '^\\d{0,9}(\\.\\d{0,6})?$';
const COURSE = '^\\d{0,9}(\\.\\d{0,4})?$';
/** `daily_report.date` — wzorzec bez `^`, dopuszcza też kropkę jako separator. */
export const REPORT_DATE = '([0-9]{2})([:/\\-.]{1})([0-9]{2})([:/\\-.]{1})([0-9]{4})$';
const BASE64 = '^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$';

const str = (minLength?: number, maxLength?: number): Schema => ({
	type: 'string',
	...(minLength !== undefined ? { minLength } : {}),
	...(maxLength !== undefined ? { maxLength } : {})
});
const pat = (pattern: string, minLength?: number): Schema => ({ type: 'string', pattern, ...(minLength !== undefined ? { minLength } : {}) });
const bool: Schema = { type: 'boolean' };
const int: Schema = { type: 'integer' };
const oneOfValues = (type: 'string' | 'integer', values: (string | number)[]): Schema => ({ type, enum: values });
/** Obiekt zamknięty (`additionalProperties: false`). */
const closed = (properties: Record<string, Schema>, required?: string[], extra: Schema = {}): Schema => ({
	type: 'object',
	properties,
	...(required ? { required } : {}),
	additionalProperties: false,
	...extra
});
/** Element tablicy jako „jeden z kluczy”: gałęzie bez `required`, więc `{}` też przechodzi. */
const keyed = (variants: Record<string, Schema>): Schema => ({
	type: 'object',
	anyOf: Object.entries(variants).map(([key, s]) => ({ type: 'object', properties: { [key]: s }, additionalProperties: false }))
});
const list = (items: Schema, minItems?: number, maxItems?: number): Schema => ({
	type: 'array',
	items,
	...(minItems !== undefined ? { minItems } : {}),
	...(maxItems !== undefined ? { maxItems } : {})
});

// discount_markup_obj
const discountMarkup = closed(
	{ type: oneOfValues('string', ['percent_discount', 'percent_markup', 'value_discount', 'value_markup']), name: str(1, 20), value: pat(AMOUNT, 1) },
	['type', 'value']
);
const printAs = oneOfValues('string', ['text', 'barcode', 'qrcode']);
// article_obj — `code` i `description` wykluczają się (`not required [code, description]`).
const article = closed(
	{
		name: str(1, 60),
		ptu: str(1, 1),
		quantity: pat(QUANTITY),
		price: pat(AMOUNT),
		value: pat(AMOUNT),
		unit: str(1, 4),
		discount_markup: discountMarkup,
		code: closed({ print_as: printAs, value: str(1, 191) }, ['print_as', 'value']),
		description: str(1, 177)
	},
	['name', 'ptu', 'quantity', 'price', 'value'],
	{ not: { required: ['code', 'description'] } }
);
// advance_obj, container_obj
const advance = closed({ description: str(1, 60), ptu: str(1, 1), value: pat(AMOUNT) }, ['description', 'ptu', 'value']);
const container = closed({ name: str(1, 60), number: { type: 'integer', minimum: 0, maximum: 9999 }, quantity: pat(AMOUNT), value: pat(AMOUNT) }, ['value']);
// payment_obj, payment_cash_obj, currency_obj
const payment = closed({ name: str(1, 24), value: pat(AMOUNT) }, ['value']);
const currency = closed(
	{ course: pat(COURSE), currency_value: pat(AMOUNT), local_value: pat(AMOUNT), is_change: bool, name: str(3, 3) },
	['course', 'currency_value', 'local_value', 'is_change', 'name']
);
// textline_obj i ascii_art_obj — ta sama budowa, różnią się wymaganym `masked`.
const lineLook = {
	bold: bool,
	invers: bool,
	center: bool,
	right: bool,
	font_number: oneOfValues('integer', [0, 1, 2]),
	big: bool,
	height: oneOfValues('integer', [2, 4]),
	width: oneOfValues('integer', [2, 4]),
	text: str(1, 64)
};
const printoutLine = keyed({
	textline: closed({ ...lineLook, masked: bool }, ['text', 'masked']),
	barcode: closed({ text: str(1, 52), masked: bool }, ['text', 'masked']),
	qrcode: closed({ text: str(1, 1852), masked: bool }, ['text', 'masked']),
	special_line: closed({ type: oneOfValues('string', ['emptyline', 'underline', 'last_receipt_number']) }, ['type']),
	graphic: closed({ number: { type: 'integer', minimum: 0, maximum: 1023 } }, ['number']),
	ascii_art: closed(lineLook, ['text'])
});
// e_document_obj
const eDocument = closed(
	{
		transaction_id: str(1, 100),
		protocol: oneOfValues('string', ['NOVITUS', 'MF']),
		print_send_mode: oneOfValues('string', ['print_no_send', 'no_print_send_later', 'print_send_later', 'always_print_and_send_later'])
	},
	['transaction_id']
);

/** Schemat `post` (żądanie POST /api/v1/receipt). */
export const RECEIPT: Schema = closed(
	{
		receipt: closed(
			{
				items: list(keyed({ article, advance, advance_return: advance, container, container_return: container }), 1, 255),
				payments: list(
					keyed({
						cash: closed({ value: pat(AMOUNT) }, ['value']),
						card: payment,
						cheque: payment,
						coupon: payment,
						other: payment,
						credit: payment,
						account: payment,
						currency,
						transfer: payment,
						mobile: payment,
						voucher: payment
					}),
					1,
					16
				),
				summary: closed({ discount_markup: discountMarkup, total: pat(AMOUNT), pay_in: pat(AMOUNT), change: pat(AMOUNT) }, ['total', 'pay_in']),
				printout_lines: list(printoutLine, 1, 50),
				buyer: closed({ nip: str(1, 16), e_document: eDocument }),
				system_info: closed({
					cashier_name: str(1, 32),
					cash_number: str(1, 8),
					system_number: closed({ print_as: printAs, value: str(1, 512) }, ['print_as', 'value']),
					// qr_code_obj nie zamyka listy pól.
					qr_code: { type: 'object', properties: { qr_type: oneOfValues('integer', [0, 1]), value: str(1, 271) }, required: ['qr_type', 'value'] }
				}),
				device_control: closed({ open_drawer: bool, feed_after_printout: bool, paper_cut: oneOfValues('string', ['none', 'full', 'part']), send_to_activity_monitor: bool })
			},
			['items', 'summary']
		)
	},
	['receipt']
);

/** Schemat `post-4` (POST /api/v1/daily_report). */
export const DAILY_REPORT: Schema = closed(
	{
		daily_report: closed(
			{
				date: pat(REPORT_DATE),
				system_info: closed({ cashier_name: str(1, 32), cash_number: str(1, 8) }),
				device_control: closed({ send_to_activity_monitor: bool })
			},
			['date']
		)
	},
	['daily_report']
);

/** Schemat `post-8` (POST /api/v1/status) — korzeń bez `additionalProperties: false`. */
export const STATUS: Schema = {
	type: 'object',
	properties: { status: closed({ type: oneOfValues('string', ['fiscal_memory', 'device', 'protected_memory']) }, ['type']) },
	required: ['status']
};

/** Schemat `post-9` (POST /api/v1/direct_io); `nov_cmd` nie zamyka listy pól, `xml_cmd` tak. */
export const DIRECT_IO: Schema = closed(
	{
		direct_io: closed(
			{
				xml_cmd: closed({ base64: { ...str(1, 100000), pattern: BASE64 } }, ['base64']),
				nov_cmd: { type: 'object', properties: { base64: { ...str(1, 100000), pattern: BASE64 } }, required: ['base64'] }
			},
			undefined,
			{ oneOf: [{ type: 'object', required: ['xml_cmd'] }, { type: 'object', required: ['nov_cmd'] }] }
		)
	},
	['direct_io']
);

const when = (operation: string, field: string): Schema => ({ if: { properties: { operation: { enum: [operation] } } }, then: { required: [field] } });

/** Schemat `post-7` (POST /api/v1/configuration). */
export const CONFIGURATION: Schema = closed(
	{
		configuration: closed(
			{
				operation: oneOfValues('string', ['program', 'read_array', 'read_range', 'read_all']),
				options: list(closed({ key: int, value: { type: 'string' } }, ['key', 'value']), 1),
				to_read: list(int, 1),
				range: closed({ from: int, to: int })
			},
			['operation'],
			{ allOf: [when('program', 'options'), when('read_array', 'to_read'), when('read_range', 'range')] }
		)
	},
	['configuration']
);

/** Endpoint → schemat żądania POST. Klucz to też nazwa ścieżki `/api/v1/<klucz>`. */
export const REQUEST_SCHEMAS = {
	receipt: RECEIPT,
	daily_report: DAILY_REPORT,
	status: STATUS,
	direct_io: DIRECT_IO,
	configuration: CONFIGURATION
} as const;

export type Kind = keyof typeof REQUEST_SCHEMAS;
