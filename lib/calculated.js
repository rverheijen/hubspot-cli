import { runHubspotJson, tryRunHubspotJson } from './run.js';
import { resolveObjectTypeId } from './objects.js';

// Sync, rollup and calculation properties (issue #37). Their configuration
// (syncConfig / rollupConfig / calculationFormula) can't be read or written
// through the stable v3 Properties API at all: a v3 read only shows
// `calculated: true`, and a v3 PATCH on a sync property is rejected outright,
// even for an unrelated field like `description` ("SYNC_MIN_BY is an invalid
// rollup operator", confirmed live). The only API that handles them is the
// 2027-03-beta "Properties schemas" API below. HubSpot marks it as beta and
// "subject to change", so every call to it lives in this one module.
//
// Docs: https://developers.hubspot.com/docs/api-reference/2027-03-beta/crm/schemas/properties/guide
const BASE = 'https://api.hubapi.com/crm/schemas/2027-03-beta/objects';

export const CONFIG_FIELDS = ['syncConfig', 'rollupConfig', 'calculationFormula'];

// A GET only returns category/name/type/fieldType/createdAt/updatedAt/
// archived unless each extra field is requested by name (confirmed live).
const READ_FIELDS = ['label', 'groupName', 'description', 'options', ...CONFIG_FIELDS];

// Fields this module sends on create/update. Limited to what has been
// confirmed to work against a live portal (a client project's sync and rollup
// properties were created with exactly this set) plus calculationFormula,
// which the docs describe on the same endpoint.
const WRITABLE_FIELDS = ['label', 'groupName', 'description', 'options', ...CONFIG_FIELDS];

export function hasCalculatedConfig(prop) {
  return CONFIG_FIELDS.some((f) => prop[f] != null);
}

function authHeaders(env) {
  return { Authorization: `Bearer ${env.HUBSPOT_ACCESS_TOKEN}`, 'Content-Type': 'application/json' };
}

async function parseError(res) {
  const text = await res.text();
  try {
    return JSON.parse(text).message ?? text;
  } catch {
    return text || `HTTP ${res.status}`;
  }
}

// name -> {syncConfig?, rollupConfig?, calculationFormula?}, raw API form,
// for every property on the object that has one. Pages through the list
// endpoint (max 100 per page).
export async function fetchRawConfigs(objectTypeId, env) {
  const configs = new Map();
  let after = null;
  do {
    const params = new URLSearchParams({ limit: '100' });
    for (const f of CONFIG_FIELDS) params.append('fields', f);
    if (after) params.set('after', after);
    const res = await fetch(`${BASE}/${objectTypeId}/properties?${params}`, { headers: authHeaders(env) });
    if (!res.ok) throw new Error(`2027-03-beta properties list failed: ${await parseError(res)}`);
    const body = await res.json();
    for (const p of body.results ?? []) {
      const config = {};
      for (const f of CONFIG_FIELDS) if (p[f] != null) config[f] = p[f];
      if (Object.keys(config).length > 0) configs.set(p.name, config);
    }
    after = body.paging?.next?.after ?? null;
  } while (after);
  return configs;
}

export async function fetchRawProperty(objectTypeId, name, env) {
  const params = new URLSearchParams();
  for (const f of READ_FIELDS) params.append('fields', f);
  const res = await fetch(`${BASE}/${objectTypeId}/properties/${name}?${params}`, { headers: authHeaders(env) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(await parseError(res));
  return res.json();
}

// ---------------------------------------------------------------------------
// Portable form
//
// The raw config points at other objects and associations by id, and those
// ids differ per portal: a custom object's objectTypeId, and every custom
// association typeId (confirmed live: one client project's products->accounts association
// is typeId 141 on production and 489 on the QA sandbox). A bundle storing
// the raw ids would silently point at the wrong association on any other
// portal, so the bundle stores names instead and they're resolved per
// portal on push:
//
//   raw:      "associatedRecordType": "2-255450686"
//             "associationSpec": { "typeId": 330, "category": "USER_DEFINED" }
//   portable: "associatedRecordType": "accounts"
//             "associationSpec": { "label": "Owner", "category": "USER_DEFINED" }
//
// associationSpec.typeId always describes the association in the direction
// FROM the associated record TO the object the property lives on (confirmed
// live: the Accounts "Owner" rollup counting Contacts uses typeId 330, which
// labels-list reports as contacts -> accounts, not 329 for accounts ->
// contacts). The portable form only names the label, and the direction is
// derived from associatedRecordType and the bundle's own object, so it can't
// be written the wrong way round. `label: null` is the unlabeled (default)
// association between the two objects.
//
// A raw `typeId` in a bundle is still accepted and sent as is, with a
// warning that it only works on the portal it came from.
// ---------------------------------------------------------------------------

function makeTypeResolver(env) {
  let types = null;
  const load = () => {
    if (!types) types = runHubspotJson(['objects', 'types'], { env });
    return types;
  };
  return {
    // Only custom objects (2-...) need a name; standard ids like 0-1 are
    // the same on every portal and some (0-47 meetings, ...) aren't listed
    // by `objects types` at all, so those stay as they are.
    toPortable(objectTypeId) {
      if (!/^2-\d+$/.test(objectTypeId)) return objectTypeId;
      return load().find((t) => t.objectTypeId === objectTypeId)?.name ?? objectTypeId;
    },
    toId(typeOrId) {
      if (/^\d+-\d+$/.test(typeOrId)) return typeOrId;
      return resolveObjectTypeId(typeOrId, env);
    },
  };
}

function makeLabelResolver(env) {
  const cache = new Map();
  return (fromId, toId) => {
    const key = `${fromId}->${toId}`;
    if (!cache.has(key)) {
      const result = tryRunHubspotJson(['associations', 'labels-list', '--from', fromId, '--to', toId], { env });
      if (!result.ok) throw new Error(`Failed to list association labels ${fromId} -> ${toId}: ${result.error?.message}`);
      cache.set(key, result.data);
    }
    return cache.get(key);
  };
}

function withAssociationSpec(config, spec) {
  return { ...config, associationSpec: spec };
}

// Raw API config -> bundle form. Leaves anything it can't map (an unknown
// typeId) in raw form rather than guessing.
export function makeConfigPortabilizer(env, objectTypeId) {
  const types = makeTypeResolver(env);
  const labelsFor = makeLabelResolver(env);

  const convert = (config) => {
    if (!config?.associationSpec) return config;
    const fromId = config.associatedRecordType;
    const out = { ...config, associatedRecordType: types.toPortable(fromId) };
    const { typeId, category } = config.associationSpec;
    const match = labelsFor(fromId, objectTypeId).find((l) => l.typeId === typeId);
    return match
      ? withAssociationSpec(out, { label: match.label, category: match.category })
      : withAssociationSpec(out, config.associationSpec);
  };

  return (rawConfig) => {
    const out = {};
    for (const [field, value] of Object.entries(rawConfig)) {
      out[field] = field === 'calculationFormula' ? value : convert(value);
    }
    return out;
  };
}

// Bundle form -> raw API config for this portal. `warn` receives the
// non-portable typeId notice; an unresolvable label throws.
export function makeConfigResolver(env, objectTypeId) {
  const types = makeTypeResolver(env);
  const labelsFor = makeLabelResolver(env);

  return (field, config, warn) => {
    if (field === 'calculationFormula' || !config?.associationSpec) return config;
    const fromId = types.toId(config.associatedRecordType);
    const out = { ...config, associatedRecordType: fromId };
    const spec = config.associationSpec;

    if (spec.typeId != null) {
      warn?.(`associationSpec.typeId ${spec.typeId} is a raw, per-portal id; use { "label": ..., "category": ... } to keep the bundle portable`);
      return withAssociationSpec(out, { typeId: spec.typeId, category: spec.category ?? 'USER_DEFINED' });
    }
    if (!('label' in spec)) {
      throw new Error(`${field}.associationSpec needs a "label" (null for the unlabeled association) or a raw "typeId"`);
    }

    const candidates = labelsFor(fromId, objectTypeId).filter(
      (l) => l.label === spec.label && (spec.category == null || l.category === spec.category),
    );
    const what = `${config.associatedRecordType} -> this object, label ${JSON.stringify(spec.label)}${spec.category ? ` (${spec.category})` : ''}`;
    if (candidates.length === 0) throw new Error(`${field}: no association found for ${what}`);
    if (candidates.length > 1) {
      throw new Error(`${field}: ${candidates.length} associations match ${what}; add "category" to associationSpec to pick one`);
    }
    return withAssociationSpec(out, { typeId: candidates[0].typeId, category: candidates[0].category });
  };
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

// v3 bundles use lowercase type/fieldType ("number", "calculation_rollup"),
// this API uses uppercase ("NUMBER", "CALCULATION_ROLLUP").
const upper = (v) => (typeof v === 'string' ? v.toUpperCase() : v);

function toRawOptions(options) {
  return options.map(({ label, value, description, displayOrder, hidden }) => {
    const o = { label, value, displayOrder, hidden };
    if (description) o.description = description;
    return o;
  });
}

function pickWritable(local, resolvedConfig) {
  const body = {};
  for (const f of WRITABLE_FIELDS) {
    if (CONFIG_FIELDS.includes(f)) {
      if (resolvedConfig[f] != null) body[f] = resolvedConfig[f];
    } else if (local[f] !== undefined) {
      body[f] = f === 'options' ? toRawOptions(local[f]) : local[f];
    }
  }
  return body;
}

// Fields a bundle may carry that this API path doesn't send, reported so a
// value set locally isn't silently dropped. Values that are just the
// defaults (false, [], -1, 0, null, non_sensitive) aren't worth a warning.
const IGNORED_FIELDS = new Set(['name', 'type', 'fieldType', ...WRITABLE_FIELDS]);
export function unsentFields(local) {
  return Object.keys(local).filter((f) => {
    if (IGNORED_FIELDS.has(f) || f.startsWith('_')) return false;
    const v = local[f];
    return !(v === false || v === null || v === 0 || v === -1 || v === 'non_sensitive' || (Array.isArray(v) && v.length === 0));
  });
}

export function buildCreateBody(local, resolvedConfig) {
  return {
    name: local.name,
    type: upper(local.type),
    fieldType: upper(local.fieldType),
    ...pickWritable(local, resolvedConfig),
  };
}

export async function createProperty(objectTypeId, body, env) {
  const res = await fetch(`${BASE}/${objectTypeId}/properties`, {
    method: 'POST', headers: authHeaders(env), body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(await parseError(res));
  return res.json();
}

// PATCH replaces config objects and arrays wholesale (per the docs), so a
// changed config is always sent complete, never as a partial merge.
export async function updateProperty(objectTypeId, name, changes, env) {
  const res = await fetch(`${BASE}/${objectTypeId}/properties/${name}`, {
    method: 'PATCH', headers: authHeaders(env), body: JSON.stringify(changes),
  });
  if (!res.ok) throw new Error(await parseError(res));
  return res.json();
}

export { WRITABLE_FIELDS, toRawOptions };
