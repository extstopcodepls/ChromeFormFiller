import { MAX_WAIT_AFTER_FILL_MS } from './delay';
import { isUrlPattern } from './ignored-urls';
import type { CapturedField, ControlKind, FieldDescriptor, FieldMatchKey, FieldValue, FileReference, FormIdentity, SavedFilling } from './types';

export interface FillingsBackup {
  format: 'form-filler-backup';
  version: 1;
  fillings: SavedFilling[];
}

export interface SharedFillings {
  format: 'form-filler-shared-fillings';
  version: 1;
  fillings: SavedFilling[];
}

export function prepareSharedFilling(filling: SavedFilling): SavedFilling {
  const fields = filling.fields.filter((field) => field.included).map((field): CapturedField => {
    if (field.value.tag !== 'file') return field;
    const files = field.value.files.map(({ name, size, lastModified }) => ({ name, size, lastModified }));
    return { ...field, value: { tag: 'file', files }, unavailableReason: undefined };
  });
  return { ...filling, fields, lastUsedAt: undefined };
}

const valueTags: Record<ControlKind, FieldValue['tag']> = {
  text: 'text', search: 'text', email: 'text', url: 'text', tel: 'text', textarea: 'text', number: 'text',
  checkbox: 'boolean', radio: 'radio', 'select-one': 'options', 'select-multiple': 'options', range: 'text',
  date: 'text', time: 'text', month: 'text', week: 'text', 'datetime-local': 'text', color: 'text', file: 'file',
};

export function valueMatchesKind(kind: ControlKind, value: FieldValue): boolean {
  return valueTags[kind] === value.tag;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isWait(value: unknown): boolean {
  return value === undefined || (isNonnegativeInteger(value) && value <= MAX_WAIT_AFTER_FILL_MS);
}

function optionalStrings(record: Record<string, unknown>, keys: string[]): boolean {
  return keys.every((key) => record[key] === undefined || isString(record[key]));
}

function isForm(value: unknown): value is FormIdentity {
  return isRecord(value)
    && ['origin', 'pathname', 'formId', 'formName', 'actionOrigin', 'actionPath', 'method', 'fingerprint']
      .every((key) => isString(value[key]))
    && (value.formIndex === undefined || isNonnegativeInteger(value.formIndex));
}

function isMatchKey(value: unknown): value is FieldMatchKey {
  if (!isRecord(value)) return false;
  if (value.strategy === 'position') return isNonnegativeInteger(value.value);
  return (value.strategy === 'id' || value.strategy === 'name' || value.strategy === 'label') && isString(value.value);
}

function isDescriptor(value: unknown): value is FieldDescriptor {
  return isRecord(value)
    && isString(value.kind) && Object.hasOwn(valueTags, value.kind)
    && ['key', 'name', 'id', 'label'].every((key) => isString(value[key]))
    && isNonnegativeInteger(value.index)
    && (value.matchKeys === undefined || (Array.isArray(value.matchKeys) && value.matchKeys.every(isMatchKey)))
    && optionalStrings(value, ['typeSignature', 'optionSignature', 'autocomplete', 'formId', 'formName'])
    && (value.constraints === undefined || (isRecord(value.constraints) && optionalStrings(value.constraints, ['min', 'max', 'step', 'pattern'])));
}

function isFileReference(value: unknown): value is FileReference {
  return isRecord(value) && isString(value.name) && optionalStrings(value, ['path'])
    && (value.size === undefined || isNonnegativeInteger(value.size))
    && (value.lastModified === undefined || Number.isSafeInteger(value.lastModified));
}

function isFieldValue(value: unknown): value is FieldValue {
  if (!isRecord(value)) return false;
  switch (value.tag) {
    case 'text': return isString(value.value);
    case 'boolean': return typeof value.value === 'boolean';
    case 'radio': return value.value === null || isString(value.value);
    case 'options': return Array.isArray(value.values) && value.values.every(isString);
    case 'file': return Array.isArray(value.files) && value.files.every(isFileReference);
    default: return false;
  }
}

function isField(value: unknown): value is CapturedField {
  return isRecord(value) && isDescriptor(value.descriptor) && isFieldValue(value.value)
    && valueMatchesKind(value.descriptor.kind, value.value) && typeof value.included === 'boolean'
    && optionalStrings(value, ['unavailableReason']) && isWait(value.waitAfterFillMs);
}

function isFilling(value: unknown): value is SavedFilling {
  return isRecord(value) && value.schemaVersion === 1 && isString(value.id) && value.id.length > 0
    && isString(value.name) && isForm(value.form) && Array.isArray(value.fields) && value.fields.every(isField)
    && (value.urlPattern === undefined || isUrlPattern(value.urlPattern))
    && isNonnegativeInteger(value.createdAt) && isNonnegativeInteger(value.updatedAt)
    && (value.lastUsedAt === undefined || isNonnegativeInteger(value.lastUsedAt)) && isWait(value.waitAfterFillMs);
}

function parseFillings(json: string, format: string, label: string): SavedFilling[] {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error('The selected file is not valid JSON.');
  }
  if (!isRecord(value) || value.format !== format || value.version !== 1 || !Array.isArray(value.fillings)) {
    throw new Error(`The selected file is not a supported Form Filler ${label}.`);
  }
  const ids = new Set<string>();
  const fillings: SavedFilling[] = [];
  for (const [index, filling] of value.fillings.entries()) {
    if (!isFilling(filling)) throw new Error(`Invalid filling at position ${index + 1} in the ${label}.`);
    if (ids.has(filling.id)) throw new Error(`The ${label} contains duplicate filling IDs.`);
    ids.add(filling.id);
    fillings.push(filling);
  }
  return fillings;
}

export function parseBackup(json: string): SavedFilling[] {
  return parseFillings(json, 'form-filler-backup', 'backup');
}

export function parseSharedFillings(json: string): SavedFilling[] {
  return parseFillings(json, 'form-filler-shared-fillings', 'shared fillings file').map(prepareSharedFilling);
}
