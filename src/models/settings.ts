import { isDurationLiteral, SETTING_AUTH_SOURCE } from './specs.js';
import type { MethodImplementation, SettingDeclaration } from './specs.js';

// ---------------------------------------------------------------------------
// Settings — the pure readings of a component's declared settings and of the
// citations its implementations' methods make (service platform §1).
// ---------------------------------------------------------------------------

/**
 * method_implementation.citedSettings — every setting name this method cites,
 * deduplicated, in the order written: its own settings, then each narrative
 * step's settings and the name of each step's auth.from written
 * `setting:<name>`, in step order. A binding (implementation_spec.settingBindings)
 * is never a citation. Pure.
 */
export function methodCitedSettings(method: Pick<MethodImplementation, 'settings' | 'narrative'>): string[] {
  const cited: string[] = [];
  const add = (name: string | undefined): void => {
    if (name && !cited.includes(name)) cited.push(name);
  };
  for (const name of method.settings ?? []) add(name);
  for (const step of method.narrative ?? []) {
    for (const name of step.settings ?? []) add(name);
    add(settingOfAuthSource(step.auth?.from));
  }
  return cited;
}

/** The setting an `auth.from` cites when it is written `setting:<name>`; undefined for any other source. */
export function settingOfAuthSource(from: string | undefined): string | undefined {
  if (!from?.startsWith(SETTING_AUTH_SOURCE)) return undefined;
  const name = from.slice(SETTING_AUTH_SOURCE.length).trim();
  return name === '' ? undefined : name;
}

const INT_LITERAL = /^[+-]?\d+$/;
const FLOAT_LITERAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const DATE_LITERAL = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_LITERAL = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;
const BASE64_LITERAL = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Whether YYYY-MM-DD names a calendar day that exists. */
function isCalendarDay(text: string): boolean {
  const m = DATE_LITERAL.exec(text);
  if (!m) return false;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** Whether a text is an RFC 3339 instant with its offset (2026-12-14T09:30:00Z). */
function isInstant(text: string): boolean {
  const m = DATETIME_LITERAL.exec(text);
  if (!m || !isCalendarDay(m[1])) return false;
  return Number(m[2]) < 24 && Number(m[3]) < 60 && Number(m[4]) < 61;
}

/** Each held primitive's literal form: whether a default reads as one, and how a fault is worded. */
const LITERAL_FORMS: Readonly<Record<string, { reads: (text: string) => boolean; form: string }>> = {
  string: { reads: () => true, form: 'any text' },
  int: { reads: (t) => INT_LITERAL.test(t), form: 'an int literal (an optional sign and digits)' },
  float: { reads: (t) => FLOAT_LITERAL.test(t), form: 'a decimal number' },
  bool: { reads: (t) => t === 'true' || t === 'false', form: 'true or false' },
  duration: { reads: isDurationLiteral, form: 'a duration (a number and a unit of ms, s, m or h, with no space: 500ms, 30s, 5m, 2h)' },
  date: { reads: isCalendarDay, form: 'a calendar day YYYY-MM-DD that exists' },
  datetime: { reads: isInstant, form: 'an RFC 3339 instant with its offset (2026-12-14T09:30:00Z)' },
  bytes: { reads: (t) => BASE64_LITERAL.test(t), form: 'base64' },
};

/**
 * setting_declaration.defaultFault — why the default does not read as a literal
 * of the held primitive, or undefined when it does or when no default is given.
 * `held` is the primitive the setting's type holds (the type itself when it is
 * a primitive, else the named scalar's holds), resolved by the caller. A held
 * type outside the literal forms answers undefined: the default is not judged.
 * Pure.
 */
export function settingDefaultFault(setting: Pick<SettingDeclaration, 'default'>, held: string): string | undefined {
  if (setting.default === undefined) return undefined;
  const literal = LITERAL_FORMS[held];
  if (!literal || literal.reads(setting.default)) return undefined;
  return `"${setting.default}" is not ${literal.form}, the literal form of ${held}`;
}
