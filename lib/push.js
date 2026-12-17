import { tryRunHubspotJson, tryRunHubspotJsonRaw } from './run.js';
import { createClient } from './client.js';
import { readManifest, writeManifest, getSection } from './manifest.js';
import { readObjectBundle, resolveObjectTypeId } from './objects.js';
import { stableStringify } from './diff.js';
import {
  toPortableOptOutNames, isPortableOptOutName, subscriptionNameFromPortable, resolveOptOutPropertyName,
} from './subscriptions.js';
import {
  CONFIG_FIELDS, WRITABLE_FIELDS, hasCalculatedConfig, fetchRawConfigs, makeConfigResolver,
  buildCreateBody, unsentFields, toRawOptions, createProperty, updateProperty,
} from './calculated.js';
import path from 'path';

// A brand-new object must be created with primaryDisplayProperty (and that
// property's own definition) in the SAME schemas create call - confirmed
// live, primaryDisplayProperty is both required at creation and rejected
// if it references a property that doesn't exist yet, so a two-step
// "create empty schema, then add properties" never works. groupName on an
// inline property can reference a group that doesn't exist yet either -
// HubSpot auto-creates it (with a default, unstyled label), which
// reconcileGroups then fixes up.
//
// Only the primaryDisplayProperty's (and, if set, each
// secondaryDisplayProperties entry's) own definition goes in this call
// now, not every property in the bundle - confirmed live, every property
// bundled into the initial schemas create call gets an automatic,
// immediate HubSpot-internal OBJECT_REQUIREMENT lock, blocking any later
// archive/delete attempt (a fresh, random OBJECT_REQUIREMENT id every time
// the object is recreated, not specific to a property type or a
// deliberately-configured rule - confirmed on both a date and an
// enumeration property, seconds after the object was first created). A
// property added individually via a separate properties batch-create call
// doesn't get this lock - but a secondaryDisplayProperties entry has no
// choice, same as the primary one: confirmed live, schemas create rejects
// it outright ("doesn't have a valid secondaryDisplayProperty set") unless
// its own property definition is bundled into the very same call. Every
// other property in the bundle gets created the no-lock way instead, by
// reconcileProperties right after this returns (same local.properties
// list, already excludes whatever's returned here since it'll already
// exist by name).
async function createSchemaIfMissing(local, env, log, dryRun) {
  const existing = tryRunHubspotJson(['schemas', 'get', '--type', local.name], { env });
  if (existing.ok) return { schema: existing.data[0], created: false };

  if (!local.labels?.singular || !local.labels?.plural) {
    throw new Error(
      `"${local.name}" doesn't exist yet and can't be created: labels.singular and labels.plural are required.`,
    );
  }
  if (!local.primaryDisplayProperty) {
    throw new Error(`"${local.name}" doesn't exist yet and can't be created: primaryDisplayProperty is required.`);
  }

  const body = {
    name: local.name,
    labels: local.labels,
    primaryDisplayProperty: local.primaryDisplayProperty,
  };
  if (local.requiredProperties?.length) body.requiredProperties = local.requiredProperties;
  if (local.secondaryDisplayProperties?.length) body.secondaryDisplayProperties = local.secondaryDisplayProperties;
  // Resolved to this portal's own objectTypeId per entry - confirmed live
  // the real API rejects a custom object's plain name outright here
  // ("Unable to infer object type from: accounts"), same as everywhere
  // else a custom object needs objectTypeId rather than name. Resolving
  // here (not storing the ID in the bundle itself) keeps the tracked file
  // portable across portals - a custom object's objectTypeId is assigned
  // per portal, not something the same name maps to consistently.
  if (local.associatedObjects?.length) {
    body.associatedObjects = local.associatedObjects.map((type) => resolveObjectTypeId(type, env));
  }
  const primaryProp = local.properties?.find((p) => p.name === local.primaryDisplayProperty);
  const secondaryProps = (local.secondaryDisplayProperties || [])
    .map((name) => local.properties?.find((p) => p.name === name))
    .filter(Boolean);
  const initialProps = [primaryProp, ...secondaryProps].filter(Boolean);
  if (initialProps.length > 0) body.properties = initialProps;

  if (dryRun) {
    log(`(dry-run) would create schema "${local.name}" with primary display property "${local.primaryDisplayProperty}", then ${(local.properties?.length || 0) - initialProps.length} more properties and ${local.groups?.length || 0} groups`);
    return { schema: null, created: true };
  }

  const result = tryRunHubspotJsonRaw(['schemas', 'create'], { env, input: JSON.stringify(body), noFormat: true });
  if (!result.ok) throw new Error(`Failed to create schema: ${result.error?.message}`);

  const created = result.data ?? result;
  const remainingCount = (local.properties?.length || 0) - initialProps.length;
  log(`+ created schema (${created.objectTypeId}) with primary display property "${local.primaryDisplayProperty}"${remainingCount > 0 ? ` (${remainingCount} more will be added individually)` : ''}`);
  return { schema: created, created: true };
}

function buildSchemaPatch(local, remote) {
  const patch = {};

  const singular = local.labels?.singular ?? remote.labels?.singular;
  const plural = local.labels?.plural ?? remote.labels?.plural;
  if (singular !== remote.labels?.singular || plural !== remote.labels?.plural) {
    patch.labels = { singular, plural };
  }

  if (local.primaryDisplayProperty !== undefined && local.primaryDisplayProperty !== remote.primaryDisplayProperty) {
    patch.primaryDisplayProperty = local.primaryDisplayProperty;
  }

  if (local.secondaryDisplayProperties && JSON.stringify(local.secondaryDisplayProperties) !== JSON.stringify(remote.secondaryDisplayProperties || [])) {
    patch.secondaryDisplayProperties = local.secondaryDisplayProperties;
  }

  if (local.requiredProperties && JSON.stringify(local.requiredProperties) !== JSON.stringify(remote.requiredProperties || [])) {
    patch.requiredProperties = local.requiredProperties;
  }

  return patch;
}

// hubspot schemas update's confirm step is confirmed broken upstream - it
// returns ok:true with what looks like the updated schema, but never
// actually persists the change (see rverheijen/hubspot-cli#4 /
// HubSpot/agent-cli#7). Rather than call it and claim a success that
// isn't real, this detects and reports the drift without attempting it.
// Only affects an object that already exists - createSchemaIfMissing's
// schemas create path is unaffected, that's a different command that
// works correctly.
function reportSchemaMetadataDrift(local, remoteSchema, log, force) {
  if (remoteSchema.metaType === 'HUBSPOT' && !force) return;

  const patch = buildSchemaPatch(local, remoteSchema);
  if (Object.keys(patch).length === 0) return;

  log(
    `! schema metadata differs (${Object.keys(patch).join(', ')}) but can't be applied: ` +
      'hubspot schemas update\'s confirm step is broken upstream and silently does not persist ' +
      '(see rverheijen/hubspot-cli#4). Change this manually in the HubSpot UI for now.',
  );
}

async function reconcileGroups(objectTypeId, localGroups, remoteGroups, env, log, dryRun) {
  const client = createClient(env);
  const remoteByName = new Map(remoteGroups.map((g) => [g.name, g]));

  for (const group of localGroups) {
    const remote = remoteByName.get(group.name);

    if (!remote) {
      if (dryRun) {
        log(`(dry-run) + group: ${group.name}`);
        continue;
      }
      await client.crm.properties.groupsApi.create(objectTypeId, {
        name: group.name,
        label: group.label,
        displayOrder: group.displayOrder,
      });
      log(`+ group: ${group.name}`);
      continue;
    }

    const changed = group.label !== remote.label || group.displayOrder !== remote.displayOrder;
    if (changed && dryRun) {
      log(`(dry-run) ~ group: ${group.name}`);
    } else if (changed) {
      await client.crm.properties.groupsApi.update(objectTypeId, group.name, {
        label: group.label,
        displayOrder: group.displayOrder,
      });
      log(`~ group: ${group.name}`);
    }
  }
}

// hubspot properties update only accepts --label/--group (confirmed live -
// no CLI path exists to change an existing property's type, fieldType,
// options, hasUniqueValue, hidden, or formField via the official CLI
// subcommand). For a property whose modificationMetadata.readOnlyDefinition
// is false, the raw API allows changing some of these directly though -
// confirmed live converting a native `gender` property from string/text to
// enumeration/select with real options, and `date_of_birth` from
// string/text to type: date, both on a real portal. Applied via a direct
// PATCH call below for exactly the fields confirmed to work this way, not
// a blanket "anything readOnlyDefinition allows."
//
// description (issue #36) and numberDisplayHint (issue #29) are applied the
// same way: both confirmed live to change with a raw PATCH on a property
// whose readOnlyDefinition is false. numberDisplayHint only changes how a
// number is shown, not the stored values.
const RAW_API_UPDATABLE_FIELDS = new Set(['type', 'fieldType', 'options', 'description', 'numberDisplayHint']);

// readOnlyDefinition: false is necessary but not sufficient - these two are
// confirmed NOT changeable via the raw API either, even when it's false.
//
// dataSensitivity is a create-time-only field, per HubSpot's own docs
// ("Ensure the dataSensitivity field is set to indicate sensitivity during
// the property creation process") and confirmed live: attempting to set it
// on an already-existing property (even one that was archived and
// recreated under the same name) is rejected outright with an explicit
// error. It's included in a local property's create payload the same as
// any other field - no special-casing needed there - but changing it later
// requires archiving the property and creating a differently-named
// replacement, a real migration, not something this update path attempts.
//
// hasUniqueValue is worse: a raw PATCH returns 200 OK but silently leaves
// the value unchanged, confirmed live on a real property that already had
// data - no error at all, just a no-op. Same real-migration requirement as
// dataSensitivity applies.
const CONFIRMED_UNCHANGEABLE_FIELDS = new Set(['dataSensitivity', 'hasUniqueValue']);

async function applyPropertyRaw(objectTypeId, propertyName, changes, env) {
  const res = await fetch(`https://api.hubapi.com/crm/v3/properties/${objectTypeId}/${propertyName}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${env.HUBSPOT_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(changes),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body.message ?? `HTTP ${res.status}`);
  return body;
}

// Issue #22, confirmed live (v3 batch-create and the 2027-03-beta create
// alike): creating a property under the name of an archived one doesn't
// create a new property. HubSpot restores the archived one (same createdAt,
// archived: false) and applies the pushed definition to it. That works, but
// "+ created" would be wrong, so the archived one is looked up first and the
// log says what really happens. Returns the archivedAt timestamp or null.
async function findArchivedProperty(objectTypeId, name, env) {
  try {
    const res = await fetch(`https://api.hubapi.com/crm/v3/properties/${objectTypeId}/${name}?archived=true`, {
      headers: { Authorization: `Bearer ${env.HUBSPOT_ACCESS_TOKEN}` },
    });
    if (!res.ok) return null;
    const body = await res.json();
    return body.archived ? (body.archivedAt ?? 'an earlier date') : null;
  } catch {
    return null;
  }
}

function restoredNote(archivedAt) {
  return archivedAt
    ? `, restores the property archived at ${archivedAt}: HubSpot reuses it under this name instead of creating a new one`
    : '';
}

async function reconcileProperties(objectTypeId, localProperties, remoteProperties, env, log, dryRun) {
  const remoteByName = new Map(remoteProperties.map((p) => [p.name, p]));
  const toCreate = localProperties.filter((p) => !remoteByName.has(p.name));

  // One batch-create call per property, not one call for the whole
  // toCreate array. batch-create is confirmed all-or-nothing live: one
  // invalid property (missing scope, a rejected field value, etc.) failed
  // the entire call, blocking every other unrelated property in the same
  // push with no way to tell which one was actually the problem. The
  // single-property `properties create` subcommand isn't a substitute -
  // it only supports a handful of flags (name/label/prop-type/field-type/
  // group/has-unique-value/form-field), no options/description/
  // dataSensitivity/hidden - so batch-create (which takes the full JSON
  // property object) is still what's needed, just called N times instead
  // of once, trading some API-call efficiency for one failure not taking
  // down everything else in the same push.
  // Failures from both creating and updating are collected and thrown once
  // at the very end, rather than immediately, for the same reason:
  // confirmed live, one property's failure shouldn't stop every other
  // property - including ones this same loop hasn't gotten to yet - from
  // being attempted. An immediate throw on an update failure has the exact
  // same atomicity problem as batch-create bundling every property into
  // one all-or-nothing call, just at update time instead of create time.
  const failures = [];

  for (const p of toCreate) {
    // A subscription-type opt-out property (issue #10) is never creatable
    // via properties create/batch-create - it's a side effect of creating
    // the subscription type itself in Settings. If it's in toCreate at all,
    // remoteByName (built from the same portable-name normalization) didn't
    // find a match, meaning the named subscription type genuinely doesn't
    // exist on this portal - surfaced as a clear, specific error instead of
    // letting a doomed batch-create call fail confusingly against the real
    // API with "hs_email_optout:<name>" as a literal, invalid property name.
    if (isPortableOptOutName(p.name)) {
      try {
        await resolveOptOutPropertyName(subscriptionNameFromPortable(p.name), env);
        throw new Error('its opt-out property wasn\'t found on a fresh fetch even though the subscription type exists - re-pull before pushing');
      } catch (err) {
        failures.push(`"${p.name}": ${err.message}`);
        log(`! ${p.name}: ${err.message}`);
      }
      continue;
    }

    // HubSpot rejects hasUniqueValue: true on every Products property,
    // brand-new names included (issue #35, confirmed live), so it's stopped
    // here with an explanation instead of a failed API call.
    if (objectTypeId === '0-7' && p.hasUniqueValue === true) {
      const msg = 'hasUniqueValue: true isn\'t supported on Products by HubSpot (issue #35); set it to false or leave it out';
      failures.push(`create "${p.name}": ${msg}`);
      log(`! ${p.name}: ${msg}`);
      continue;
    }

    const archivedAt = await findArchivedProperty(objectTypeId, p.name, env);
    if (dryRun) {
      log(`(dry-run) + ${p.name} (${p.type}${restoredNote(archivedAt)})`);
      continue;
    }

    const result = tryRunHubspotJsonRaw(['properties', 'batch-create', '--type', objectTypeId], {
      env, input: JSON.stringify(p), noFormat: true,
    });
    if (!result.ok) {
      failures.push(`create "${p.name}": ${result.error?.message}`);
      log(`! ${p.name}: failed to create (${result.error?.message})`);
      continue;
    }
    log(`+ ${p.name} (${p.type}${restoredNote(archivedAt)})`);
  }

  for (const local of localProperties) {
    const remote = remoteByName.get(local.name);
    if (!remote) continue;

    // The actual API call needs the real per-portal property name
    // (hs_email_optout_<id>), never the portable alias - resolved here,
    // once, since `remote` already matching by name confirms the
    // subscription type exists (see the toCreate loop above for the case
    // where it doesn't).
    const realName = isPortableOptOutName(local.name)
      ? await resolveOptOutPropertyName(subscriptionNameFromPortable(local.name), env)
      : local.name;

    const updateArgs = [];
    const applied = [];
    const skippedReadOnly = [];
    const skippedConfirmedUnchangeable = [];
    const skippedUnconfirmed = [];
    const rawChanges = {};
    const canUseRawApi = remote.modificationMetadata?.readOnlyDefinition === false;

    for (const field of Object.keys(local)) {
      if (field === 'name') continue;
      const localVal = stableStringify(local[field] ?? null);
      const remoteVal = stableStringify(remote[field] ?? null);
      if (localVal === remoteVal) continue;

      if (field === 'label') {
        updateArgs.push('--label', local.label);
        applied.push('label');
      } else if (field === 'groupName') {
        updateArgs.push('--group', local.groupName);
        applied.push('group');
      } else if (!canUseRawApi) {
        skippedReadOnly.push(field);
      } else if (CONFIRMED_UNCHANGEABLE_FIELDS.has(field)) {
        skippedConfirmedUnchangeable.push(field);
      } else if (RAW_API_UPDATABLE_FIELDS.has(field)) {
        rawChanges[field] = local[field];
      } else {
        skippedUnconfirmed.push(field);
      }
    }

    if (dryRun) {
      const fields = [...applied, ...Object.keys(rawChanges)];
      if (fields.length > 0) log(`(dry-run) ~ ${local.name} (${fields.join(', ')})`);
    } else if (updateArgs.length > 0) {
      const result = tryRunHubspotJsonRaw(
        ['properties', 'update', '--type', objectTypeId, realName, ...updateArgs],
        { env, noFormat: true },
      );
      if (!result.ok) {
        failures.push(`update "${local.name}" (${applied.join(', ')}): ${result.error?.message}`);
        log(`! ${local.name}: failed to update ${applied.join(', ')} (${result.error?.message})`);
      } else {
        log(`~ ${local.name} (${applied.join(', ')})`);
      }
    }

    if (!dryRun && Object.keys(rawChanges).length > 0) {
      try {
        await applyPropertyRaw(objectTypeId, realName, rawChanges, env);
        log(`~ ${local.name} (${Object.keys(rawChanges).join(', ')}, via raw API)`);
      } catch (err) {
        failures.push(`update "${local.name}" (${Object.keys(rawChanges).join(', ')}, via raw API): ${err.message}`);
        log(`! ${local.name}: failed to update ${Object.keys(rawChanges).join(', ')} via raw API (${err.message})`);
      }
    }

    if (skippedReadOnly.length > 0) {
      log(`! ${local.name}: can't push changes to ${skippedReadOnly.join(', ')} (this property's definition is read-only, modificationMetadata.readOnlyDefinition is true)`);
    }
    if (skippedConfirmedUnchangeable.length > 0) {
      log(`! ${local.name}: can't push changes to ${skippedConfirmedUnchangeable.join(', ')} (confirmed unchangeable post-creation even via the raw API - a real migration, not something this update path attempts)`);
    }
    if (skippedUnconfirmed.length > 0) {
      log(`! ${local.name}: can't push changes to ${skippedUnconfirmed.join(', ')} (hubspot properties update only supports --label/--group; raw-API support for this field hasn't been confirmed)`);
    }
  }

  if (failures.length > 0) {
    throw new Error(`${failures.length} propert${failures.length === 1 ? 'y' : 'ies'} failed (see individual errors above):\n  ${failures.join('\n  ')}`);
  }
}

// Sync/rollup/calculation properties (issue #37) never go through the v3
// path above: v3 can't set their config, and a v3 PATCH on a sync property
// is rejected even for a plain description change. Everything here goes
// through the 2027-03-beta schemas API instead (lib/calculated.js).
const NON_CONFIG_WRITABLE = WRITABLE_FIELDS.filter((f) => !CONFIG_FIELDS.includes(f));
// Not compared at all: identity, v3 read-only flags, and bundle-only notes.
const NOT_COMPARED = new Set(['name', 'calculated', 'modificationMetadata']);

async function reconcileCalculatedProperties(objectTypeId, localProperties, remoteProperties, env, log, dryRun) {
  if (localProperties.length === 0) return [];
  const failures = [];
  const remoteByName = new Map(remoteProperties.map((p) => [p.name, p]));
  const rawRemoteConfigs = await fetchRawConfigs(objectTypeId, env);
  const resolve = makeConfigResolver(env, objectTypeId);

  for (const local of localProperties) {
    const warn = (m) => log(`! ${local.name}: ${m}`);
    let resolved;
    try {
      resolved = {};
      for (const f of CONFIG_FIELDS) if (local[f] != null) resolved[f] = resolve(f, local[f], warn);
    } catch (err) {
      failures.push(`"${local.name}": ${err.message}`);
      warn(err.message);
      continue;
    }

    const remote = remoteByName.get(local.name);

    if (!remote) {
      const body = buildCreateBody(local, resolved);
      const unsent = unsentFields(local);
      if (unsent.length > 0) warn(`not sent on create, the 2027-03-beta API path doesn't set these: ${unsent.join(', ')}`);
      const archivedAt = await findArchivedProperty(objectTypeId, local.name, env);
      if (dryRun) {
        log(`(dry-run) + ${local.name} (${local.type}, via 2027-03-beta API${restoredNote(archivedAt)}): POST ${JSON.stringify(body)}`);
        continue;
      }
      try {
        await createProperty(objectTypeId, body, env);
        log(`+ ${local.name} (${local.type}, via 2027-03-beta API${restoredNote(archivedAt)})`);
      } catch (err) {
        failures.push(`create "${local.name}" (via 2027-03-beta API): ${err.message}`);
        warn(`failed to create via 2027-03-beta API (${err.message})`);
      }
      continue;
    }

    // An existing plain property can't be turned into a sync/rollup/
    // calculation property in place; that takes archiving it and creating
    // it again, which loses its values, so it's left to a person.
    const remoteConfig = rawRemoteConfigs.get(local.name) ?? {};
    const kindMismatch = CONFIG_FIELDS.find((f) => (local[f] != null) !== (remoteConfig[f] != null));
    if (kindMismatch) {
      const remoteKind = CONFIG_FIELDS.find((f) => remoteConfig[f] != null) ?? 'none (a plain property)';
      const msg = `exists with config ${remoteKind}, the bundle wants ${CONFIG_FIELDS.filter((f) => local[f] != null).join(', ')}. ` +
        'This can\'t be converted in place: archive the property in HubSpot (its values are lost) and push again to recreate it';
      failures.push(`"${local.name}": ${msg}`);
      warn(msg);
      continue;
    }

    const changes = {};
    for (const f of NON_CONFIG_WRITABLE) {
      if (!(f in local)) continue;
      if (stableStringify(local[f] ?? null) !== stableStringify(remote[f] ?? null)) {
        changes[f] = f === 'options' ? toRawOptions(local[f]) : local[f];
      }
    }
    for (const f of CONFIG_FIELDS) {
      if (resolved[f] != null && stableStringify(resolved[f]) !== stableStringify(remoteConfig[f])) changes[f] = resolved[f];
    }

    const unchangeable = Object.keys(local).filter((f) =>
      !NOT_COMPARED.has(f) && !f.startsWith('_') && !WRITABLE_FIELDS.includes(f) &&
      stableStringify(local[f] ?? null) !== stableStringify(remote[f] ?? null));
    if (unchangeable.length > 0) {
      warn(`can't push changes to ${unchangeable.join(', ')} (not supported on the 2027-03-beta API path for sync/rollup/calculation properties)`);
    }

    if (Object.keys(changes).length === 0) continue;
    const fields = Object.keys(changes).join(', ');
    if (dryRun) {
      log(`(dry-run) ~ ${local.name} (${fields}, via 2027-03-beta API): PATCH ${JSON.stringify(changes)}`);
      continue;
    }
    try {
      await updateProperty(objectTypeId, local.name, changes, env);
      log(`~ ${local.name} (${fields}, via 2027-03-beta API)`);
    } catch (err) {
      failures.push(`update "${local.name}" (${fields}, via 2027-03-beta API): ${err.message}`);
      warn(`failed to update ${fields} via 2027-03-beta API (${err.message})`);
    }
  }

  return failures;
}

export async function pushObject(filePath, { env, envName, force, dryRun = false } = {}) {
  const local = readObjectBundle(filePath);
  if (!local.name) throw new Error(`${filePath}: bundle has no "name" field`);

  const messages = [];
  const log = (m) => messages.push(m);

  const { schema: created } = await createSchemaIfMissing(local, env, log, dryRun);
  // Dry run against an object that doesn't exist yet: nothing further can
  // be compared, createSchemaIfMissing already reported what would happen.
  if (!created) return { objectTypeId: '(new)', messages };

  // Groups must exist before properties that reference them via groupName,
  // so groups are reconciled first, using a fresh fetch (a schema that was
  // just created has no groups yet at all).
  const client = createClient(env);
  const remoteGroups = (await client.crm.properties.groupsApi.getAll(created.objectTypeId)).results || [];
  await reconcileGroups(created.objectTypeId, local.groups || [], remoteGroups, env, log, dryRun);

  // reconcileProperties attempts every property before throwing (see its
  // own comment) - caught here so the manifest still gets written (the
  // schema/objectTypeId itself is valid regardless of a property-level
  // failure) and so the caller still sees every message logged so far,
  // not just the final error. Without this, a partial failure would hide
  // everything that actually succeeded - confirmed, `messages` is only
  // returned on a clean return, lost entirely if this throws uncaught.
  // created.properties carries HubSpot's raw per-portal property names
  // (schemas get/create never normalize these) - run through the same
  // portable-name conversion pull/diff use, so a local bundle's
  // hs_email_optout:<Subscription Name> entries match up correctly instead
  // of looking like a brand-new property to create (issue #10).
  const remoteProperties = await toPortableOptOutNames(created.properties || [], env);
  const localProperties = local.properties || [];
  const calculatedProperties = localProperties.filter(hasCalculatedConfig);
  const plainProperties = localProperties.filter((p) => !hasCalculatedConfig(p));
  let propertiesError = null;
  try {
    await reconcileProperties(created.objectTypeId, plainProperties, remoteProperties, env, log, dryRun);
  } catch (err) {
    propertiesError = err;
  }
  try {
    const failures = await reconcileCalculatedProperties(created.objectTypeId, calculatedProperties, remoteProperties, env, log, dryRun);
    if (failures.length > 0) {
      const calcError = `${failures.length} sync/rollup/calculation propert${failures.length === 1 ? 'y' : 'ies'} failed:\n  ${failures.join('\n  ')}`;
      propertiesError = new Error(propertiesError ? `${propertiesError.message}\n${calcError}` : calcError);
    }
  } catch (err) {
    const msg = `sync/rollup/calculation properties not pushed: ${err.message}`;
    log(`! ${msg}`);
    propertiesError = new Error(propertiesError ? `${propertiesError.message}\n${msg}` : msg);
  }

  // Only reports drift now (see reportSchemaMetadataDrift) - schemas
  // update's confirm step doesn't actually apply anything.
  reportSchemaMetadataDrift(local, created, log, force);

  if (!dryRun) {
    const manifest = readManifest();
    getSection(manifest, envName, 'objects')[path.basename(filePath)] = created.objectTypeId;
    writeManifest(manifest);
  }

  if (propertiesError) {
    propertiesError.messages = messages;
    propertiesError.objectTypeId = created.objectTypeId;
    throw propertiesError;
  }

  return { objectTypeId: created.objectTypeId, messages };
}
