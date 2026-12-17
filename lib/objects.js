import fs from 'fs';
import path from 'path';

import { runHubspotJson, tryRunHubspotJson } from './run.js';
import { createClient } from './client.js';
import { readManifest, writeManifest, getSection } from './manifest.js';
import { toPortableOptOutNames } from './subscriptions.js';
import { fetchRawConfigs, makeConfigPortabilizer } from './calculated.js';

const DEFAULT_OBJECTS_DIR = 'hubspot/objects';

// Fields the underlying schemas/properties/groups APIs return that are
// read-only audit metadata, not part of what you'd hand-write or push.
const READONLY_PROPERTY_FIELDS = new Set([
  'createdAt', 'updatedAt', 'createdUserId', 'updatedUserId',
  'hubspotDefined', 'calculated', 'externalOptions', 'archived',
  'modificationMetadata',
]);

function cleanProperty(prop) {
  const out = {};
  for (const [key, value] of Object.entries(prop)) {
    if (!READONLY_PROPERTY_FIELDS.has(key)) out[key] = value;
  }
  return out;
}

function cleanGroup({ name, label, displayOrder }, sharedWithStandard) {
  const out = { name, label, displayOrder };
  // Informational only, never read by push - HubSpot's groups API exposes
  // no equivalent of hubspotDefined for groups themselves (confirmed live,
  // a raw groupsApi.getAll() response only has name/label/displayOrder/
  // archived), so there's no direct way to tell a portal-created group
  // from one of HubSpot's own defaults that a custom property was later
  // dropped into. This is the closest available signal: cross-referencing
  // against the full (not sparse-filtered) property list for this type.
  if (sharedWithStandard) out.sharedWithStandard = true;
  return out;
}

export function discoverObjectTypes(env) {
  const types = runHubspotJson(['objects', 'types'], { env });
  return types.map((t) => t.name);
}

// Resolves a type name or objectTypeId to its numeric objectTypeId, for raw
// API calls that need it (e.g. the Property Validations API - confirmed
// live it accepts a standard object's plain name directly, same as
// `schemas get`, but rejects a custom object's plain name outright with
// "Unable to infer object type from: <name>"; the numeric form works
// universally). Already-numeric input is passed through unchanged.
export function resolveObjectTypeId(type, env) {
  if (/^\d+-\d+$/.test(type)) return type;
  const types = runHubspotJson(['objects', 'types'], { env });
  const match = types.find((t) => t.name === type || t.objectTypeId === type);
  if (!match) throw new Error(`Unable to resolve object type: ${type}`);
  return match.objectTypeId;
}

async function fetchPropertyGroups(env, objectTypeId) {
  // The plain type name (e.g. "auth0_audit_event") only works for standard
  // objects here - custom objects require objectTypeId (e.g. "2-12345678"),
  // confirmed by testing both against a live portal. objectTypeId works
  // universally, so it's used for both cases.
  const client = createClient(env);
  const groups = await client.crm.properties.groupsApi.getAll(objectTypeId);
  return (groups.results || []).map(cleanGroup);
}

// Resolving a brand-new custom object by name can fail for a while after
// creation even though `objects types` already lists it - confirmed live,
// a real gap between hubspot's own internal caches, not a propagation
// delay that resolves with a short wait (still failed after 45s). Falls
// back to objectTypeId, which works immediately.
//
// Deliberately uses `schemas get`, not the properties list/get endpoints
// (GET /crm/v3/properties/{type}[/{name}]), to fetch a type's properties.
// Those endpoints filter by data sensitivity tier and default to
// non-sensitive only - a property with dataSensitivity "sensitive" or
// "highly_sensitive" is completely invisible unless you pass a matching
// ?dataSensitivity=<level> query param, and each level is an exact match,
// not cumulative (confirmed live: ?dataSensitivity=sensitive returns only
// sensitive properties, not sensitive+non-sensitive or all three tiers
// together). Getting every property that way needs three separate calls
// (no param, ?dataSensitivity=sensitive, ?dataSensitivity=highly_sensitive)
// merged together. `schemas get` has no such filtering - confirmed live,
// it returns every property regardless of sensitivity tier in one call -
// which is why pull/diff/push never need to think about this at all. The
// one thing `schemas get` doesn't return is the dataSensitivity value
// itself (see diff.js/push.js).
async function fetchSchema(type, env) {
  const byName = tryRunHubspotJson(['schemas', 'get', '--type', type], { env });
  if (byName.ok) return byName.data[0];

  const types = runHubspotJson(['objects', 'types'], { env });
  const match = types.find((t) => t.name === type || t.objectTypeId === type);
  if (!match) throw new Error(byName.error?.message ?? `Unable to resolve object type: ${type}`);

  const byId = runHubspotJson(['schemas', 'get', '--type', match.objectTypeId], { env });
  return byId[0];
}

// Builds one bundle (sparse or full) from an already-fetched schema and
// the object's complete (unfiltered) property-group list. Split out from
// fetchObjectBundle so a `--both` pull can build the sparse and full
// bundles off a single schema/groups fetch instead of hitting the API
// twice for the same object.
function buildBundle(schema, allGroups, full) {
  // Every object type - standard or custom - carries ~30 HubSpot-managed
  // boilerplate properties (hs_object_id, hs_createdate, hubspot_owner_id,
  // ...), all marked hubspotDefined: true. Confirmed live against a fresh
  // custom object, not just standard ones. Sparse mode filters these out
  // regardless of metaType; --full keeps them for reference.
  let properties = schema.properties || [];
  let keepGroupNames = null;

  if (!full) {
    // createdUserId isn't populated on this endpoint's embedded property
    // list (unlike the separate properties.coreApi), so hubspotDefined
    // alone is the filter - confirmed live it correctly distinguishes
    // HubSpot-managed boilerplate (true) from everything else (absent).
    properties = properties.filter((p) => p.hubspotDefined !== true);
    keepGroupNames = new Set(properties.map((p) => p.groupName));
  }

  const keptGroups = keepGroupNames ? allGroups.filter((g) => keepGroupNames.has(g.name)) : allGroups;

  // Cross-referenced against schema.properties (the full list, before the
  // sparse hubspotDefined filter above) so a kept group that also holds at
  // least one HubSpot-managed boilerplate property can be flagged, rather
  // than presented identically to a group the portal genuinely created
  // from scratch. Only meaningful in sparse mode - a --full pull already
  // shows every property in the group, including the boilerplate ones, so
  // there's nothing hidden to flag.
  const groupNamesWithStandardProps = !full
    ? new Set((schema.properties || []).filter((p) => p.hubspotDefined === true).map((p) => p.groupName))
    : new Set();
  const groups = keptGroups.map((g) => cleanGroup(g, groupNamesWithStandardProps.has(g.name)));

  return {
    name: schema.name,
    objectTypeId: schema.objectTypeId,
    metaType: schema.metaType,
    labels: schema.labels,
    primaryDisplayProperty: schema.primaryDisplayProperty,
    secondaryDisplayProperties: schema.secondaryDisplayProperties || [],
    requiredProperties: schema.requiredProperties || [],
    // Recorded so `diff` knows whether to compare against a sparse or full
    // remote fetch - otherwise a sparse local file would show hundreds of
    // false "removed" entries for HubSpot's own boilerplate properties.
    full: Boolean(full),
    groups,
    properties: properties.map(cleanProperty),
  };
}

// Adds each sync/rollup/calculation property's configuration (issue #37),
// which the v3 schema read doesn't include, from the 2027-03-beta schemas
// API, in portable form (see calculated.js). One list call per object, and
// association lookups only for properties that have a config. Any v3
// calculationFormula is replaced too: the beta API uses a different formula
// syntax (if(...), is_known) and is the one push writes with.
async function attachCalculatedConfigs(bundles, objectTypeId, env) {
  let raw;
  try {
    raw = await fetchRawConfigs(objectTypeId, env);
  } catch (err) {
    console.warn(`Warning: ${objectTypeId}: sync/rollup/calculation configs not included (${err.message})`);
    return;
  }
  if (raw.size === 0) return;
  const portabilize = makeConfigPortabilizer(env, objectTypeId);
  const portable = new Map();
  for (const bundle of bundles) {
    for (const prop of bundle.properties) {
      const config = raw.get(prop.name);
      if (!config) continue;
      if (!portable.has(prop.name)) portable.set(prop.name, portabilize(config));
      Object.assign(prop, portable.get(prop.name));
    }
  }
}

export async function fetchObjectBundle(type, { full = false, env } = {}) {
  const schema = await fetchSchema(type, env);
  const allGroups = await fetchPropertyGroups(env, schema.objectTypeId);
  const bundle = buildBundle(schema, allGroups, full);
  await attachCalculatedConfigs([bundle], schema.objectTypeId, env);
  bundle.properties = await toPortableOptOutNames(bundle.properties, env);
  return bundle;
}

// Both the tailored (sparse) and full-reference bundles for one object, off
// a single schema/groups fetch - see issue #8: `--both` exists so getting
// one doesn't mean a second full round-trip (and a second pile of rate-limit
// budget) just to get the other.
export async function fetchObjectBundles(type, env) {
  const schema = await fetchSchema(type, env);
  const allGroups = await fetchPropertyGroups(env, schema.objectTypeId);
  const sparse = buildBundle(schema, allGroups, false);
  const full = buildBundle(schema, allGroups, true);
  await attachCalculatedConfigs([sparse, full], schema.objectTypeId, env);
  sparse.properties = await toPortableOptOutNames(sparse.properties, env);
  full.properties = await toPortableOptOutNames(full.properties, env);
  return { sparse, full };
}

// Every *.json file under dir, at any depth, sorted. Bundles are often
// organised in subfolders (objects/customers/contacts.json, ...); reading
// only the top level made every --all command silently find nothing on such
// a layout and exit 0 as if everything was in sync (issue #20).
export function listJsonFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsonFilesRecursive(full));
    else if (entry.isFile() && entry.name.endsWith('.json')) out.push(full);
  }
  return out.sort();
}

// The existing file named fileName anywhere under dir, so a pull updates a
// bundle in the subfolder it already lives in instead of writing a second
// copy at the top level. null when there is none (or more than one, which
// is ambiguous: then the top-level path is used).
export function findExistingFile(dir, fileName) {
  const matches = listJsonFilesRecursive(dir).filter((f) => path.basename(f) === fileName);
  return matches.length === 1 ? matches[0] : null;
}

export function objectBundlePath(type, dir) {
  const root = dir ?? DEFAULT_OBJECTS_DIR;
  return findExistingFile(root, `${type}.json`) ?? path.join(root, `${type}.json`);
}

// Where --both writes the full-reference copy alongside the tailored file,
// so it's a one-time/occasional reference sitting next to the file that's
// actually tracked/diffed/pushed day to day, not competing with it for the
// same path (issue #8).
export function objectFullBundlePath(type, dir) {
  return path.join(path.dirname(objectBundlePath(type, dir)), `${type}.full.json`);
}

export function readObjectBundle(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export function listLocalObjectFiles(dir) {
  // A --both pull's *.full.json reference copy is deliberately excluded -
  // it's a point-in-time reference, not something diff/push should ever
  // treat as a trackable bundle (issue #8).
  return listJsonFilesRecursive(dir ?? DEFAULT_OBJECTS_DIR).filter((f) => !f.endsWith('.full.json'));
}

function writeBundleFile(filePath, bundle) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(bundle, null, 2) + '\n');
  return filePath;
}

export function writeObjectBundle(type, bundle, dir) {
  return writeBundleFile(objectBundlePath(type, dir), bundle);
}

export async function pullObject(type, { full, both, dir, env, envName } = {}) {
  let filePath;
  let objectTypeId;

  if (both) {
    const { sparse, full: fullBundle } = await fetchObjectBundles(type, env);
    filePath = writeObjectBundle(type, sparse, dir);
    writeBundleFile(objectFullBundlePath(type, dir), fullBundle);
    objectTypeId = sparse.objectTypeId;
  } else {
    const bundle = await fetchObjectBundle(type, { full, env });
    filePath = writeObjectBundle(type, bundle, dir);
    objectTypeId = bundle.objectTypeId;
  }

  const manifest = readManifest();
  getSection(manifest, envName, 'objects')[path.basename(filePath)] = objectTypeId;
  writeManifest(manifest);

  return filePath;
}

export async function pullAllObjects({ full, both, dir, env, envName } = {}) {
  const types = discoverObjectTypes(env);
  const results = [];

  for (const type of types) {
    try {
      const filePath = await pullObject(type, { full, both, dir, env, envName });
      results.push({ type, filePath, ok: true });
    } catch (err) {
      results.push({ type, ok: false, error: err.message });
    }
  }

  return results;
}
