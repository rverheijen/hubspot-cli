import { tryRunHubspotJson } from './run.js';
import { resolveObjectTypeId, listJsonFilesRecursive, findExistingFile } from './objects.js';
import { stableStringify } from './diff.js';
import fs from 'fs';
import path from 'path';

const DEFAULT_ASSOCIATIONS_DIR = 'hubspot/associations';

export function associationFilePath(from, to, dir) {
  const root = dir ?? DEFAULT_ASSOCIATIONS_DIR;
  return findExistingFile(root, `${from}-${to}.json`) ?? path.join(root, `${from}-${to}.json`);
}

// Recursive, same as objects (issue #20).
export function listLocalAssociationFiles(dir) {
  return listJsonFilesRecursive(dir ?? DEFAULT_ASSOCIATIONS_DIR);
}

// `hubspot associations limits-create/update/delete`'s own --help text
// documents the wrong body shape ({associationTypeId, maxToObjectCount}),
// confirmed live and already tracked in issue #1 - the real required
// fields, confirmed against both the live create call and labels-list's/
// limits-list's own real response shape, are {category, typeId,
// maxToObjectIds}. Always use this shape, never the --help example.
function toRealLimitPayload(typeId, limit) {
  return { category: limit.category, typeId, maxToObjectIds: limit.maxToObjectIds };
}

// hubspot associations limits-create/limits-update go through the CLI's
// own local JSONL validator before ever reaching the API, confirmed live:
// it only accepts the --help example's shape ({associationTypeId,
// maxToObjectCount}), rejecting the real shape ({category, typeId,
// maxToObjectIds}) outright as "invalid JSON line" without even making a
// request. But the real API only accepts {category, typeId,
// maxToObjectIds} (confirmed live too - the --help shape reaches the API
// and gets rejected with "Some required fields were not set: [category,
// typeId, maxToObjectIds]"). The CLI only accepts the shape the API
// rejects, and rejects the shape the API accepts - no input makes
// `limits-create`/`limits-update` work through the CLI at all. Calling the
// real endpoint directly instead, found via the official SDK's own
// compiled request path (lib/codegen/crm/associations/v4/schema/apis/
// LimitsApi.js), since the SDK's main Client class doesn't expose this API
// group through its usual crm.associations.v4.* convenience path either.
// `batch/create` is not an upsert - confirmed live, calling it again on a
// typeId that already has a configuration fails with "A configuration
// already exists." `batch/update` is the separate endpoint for an existing
// one. Caller must know which applies (see `existingLimit` check below).
//
// from/to are resolved to numeric objectTypeIds before use - confirmed
// live this endpoint can't resolve a brand-new custom object's plain name
// (failed with "Unable to infer object type from: holdings" minutes after
// creation, while `schemas get --type holdings` by then already resolved
// it fine) - a third cache/index with its own propagation characteristics,
// on top of the two issue #3 already tracks. Resolving explicitly avoids
// depending on this one ever catching up.
async function applyLimitRaw(from, to, typeId, limit, env, verb) {
  const fromId = resolveObjectTypeId(from, env);
  const toId = resolveObjectTypeId(to, env);
  const res = await fetch(
    `https://api.hubapi.com/crm/associations/v4/definitions/configurations/${fromId}/${toId}/batch/${verb}`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.HUBSPOT_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputs: [toRealLimitPayload(typeId, limit)] }),
    },
  );
  const body = await res.json();
  if (!res.ok) throw new Error(body.message ?? `HTTP ${res.status}`);
  return body;
}

// A from->to pair's custom (USER_DEFINED) labels, each with its directional
// typeId. labels-list doesn't return a `name` field at all - confirmed
// live, only {typeId, label, category, fromObjectTypeId, toObjectTypeId} -
// `name` only exists because `labels-create` auto-derives it from `label`
// (upper-cased, spaces to underscores, confirmed in issue #1). Derived the
// same way here so a pulled file's `name` matches what push would create.
function deriveName(label) {
  return label.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

async function fetchLabels(from, to, env) {
  const result = tryRunHubspotJson(['associations', 'labels-list', '--from', from, '--to', to], { env });
  if (!result.ok) throw new Error(`Failed to list labels for ${from}->${to}: ${result.error?.message}`);
  return result.data;
}

// Paired labels (issue #21): a label can read differently in each
// direction ("Primary Contact Person" from accounts, "Account with Primary
// Contact" from contacts). The API returns no `inverseLabel` and no link
// between the two directions' typeIds, so the pairing is derived. Confirmed
// live on two portals: HubSpot creates the two directions of one label as
// adjacent typeIds (T and T+1), but which side gets the lower id depends on
// the side the label was created from, so +/-1 alone is ambiguous.
//
// Rule: a label is symmetric when the other direction has the same text at
// an adjacent typeId. Otherwise its inverse is the adjacent other-direction
// type whose text doesn't exist in this direction; leftover ambiguity is
// resolved by elimination, since each typeId belongs to exactly one pair.
// Returns Map(forward typeId -> inverse label text, or undefined when it
// can't be determined). Symmetric labels aren't in the map.
//
// Self pairs (contacts -> contacts) are different: both directions are in
// one list, and a paired label (T, T+1) looks exactly like two symmetric
// labels that happened to be created one after the other (confirmed live;
// no API version returns the pairing). There the local bundle is the hint:
// a label is paired only when the bundle gives it an inverseLabel and the
// type at T+1 isn't listed in the bundle as a label of its own (HubSpot
// gives the label text T and its inverse T+1, confirmed live twice).
// Without a hint, every self-pair label is treated as its own label.
// `consumed` returns the typeIds that are an inverse, not a label.
function deriveInverseLabels(forward, reverse, selfPair, local = null) {
  const custom = (list) => list.filter((l) => l.category === 'USER_DEFINED' && l.label != null);
  const fwd = custom(forward);
  const rev = custom(reverse);
  if (selfPair) return deriveSelfPairInverses(fwd, local);
  const fwdTexts = new Set(fwd.map((l) => l.label));
  const revById = new Map(rev.map((l) => [l.typeId, l]));
  const result = new Map();
  const candidates = new Map();

  for (const l of fwd) {
    const adjacent = [l.typeId - 1, l.typeId + 1].map((id) => revById.get(id)).filter(Boolean);
    if (adjacent.some((r) => r.label === l.label)) continue; // symmetric
    const options = adjacent.filter((r) => !fwdTexts.has(r.label));
    candidates.set(l.typeId, options.map((r) => r.typeId));
  }

  // Elimination: a candidate that is the only option of one label can't be
  // the inverse of another.
  let changed = true;
  while (changed) {
    changed = false;
    const settled = new Set([...candidates.values()].filter((o) => o.length === 1).map((o) => o[0]));
    for (const [id, options] of candidates) {
      if (options.length > 1) {
        const left = options.filter((o) => !settled.has(o));
        if (left.length < options.length && left.length > 0) {
          candidates.set(id, left);
          changed = true;
        }
      }
    }
  }

  for (const [id, options] of candidates) {
    result.set(id, options.length === 1 ? revById.get(options[0]).label : undefined);
  }
  result.consumed = new Set();
  return result;
}

function deriveSelfPairInverses(labels, local) {
  const result = new Map();
  result.consumed = new Set();
  const declaredPaired = new Set((local?.labels || []).filter((l) => l.inverseLabel != null).map((l) => l.label));
  const declaredStandalone = new Set((local?.labels || []).filter((l) => l.inverseLabel == null).map((l) => l.label));
  const byId = new Map(labels.map((l) => [l.typeId, l]));
  for (const l of labels) {
    if (!declaredPaired.has(l.label)) continue;
    const next = byId.get(l.typeId + 1);
    if (next && !declaredStandalone.has(next.label) && !declaredPaired.has(next.label)) {
      result.set(l.typeId, next.label);
      result.consumed.add(next.typeId);
    }
  }
  return result;
}

// Global, not scoped by from/to - confirmed live, limits-list's real
// response also doesn't include fromObjectTypeId/toObjectTypeId despite
// its own --help example showing them. Matching a limit back to a specific
// from->to pair means cross-referencing its typeId against that pair's
// labels-list results instead.
async function fetchAllLimits(env) {
  const result = tryRunHubspotJson(['associations', 'limits-list'], { env });
  if (!result.ok) throw new Error(`Failed to list limits: ${result.error?.message}`);
  return result.data;
}

function deriveCardinality(limit) {
  if (!limit) return 'M:M';
  return limit.maxToObjectIds === 1 ? 'M:1' : 'M:M';
}

// `local` (the bundle file, when there is one) is only used as the hint for
// paired labels on a self pair, see deriveInverseLabels.
export async function fetchAssociationBundle(from, to, env, local = null) {
  const labels = await fetchLabels(from, to, env);
  const selfPair = from === to;
  const reverseLabels = selfPair ? labels : await fetchLabels(to, from, env);
  const inverses = deriveInverseLabels(labels, reverseLabels, selfPair, local);
  // A USER_DEFINED label can have label: null - confirmed live two
  // different ways: an orphaned/legacy entry on one portal, and (issue
  // #10's follow-up work) the normal, expected outcome of declaring
  // `associatedObjects` at `schemas create` time, which creates a
  // USER_DEFINED type with no label text at all, not a HUBSPOT_DEFINED one
  // as its creation path might suggest. Skipped from `labels` either way
  // since there's no text to match it to a local bundle entry by - but see
  // `limits.typeId` below for targeting this kind of type regardless.
  const customLabels = labels.filter((l) => l.category === 'USER_DEFINED' && l.label != null);
  const allLimits = await fetchAllLimits(env);
  const pairTypeIds = new Set(labels.map((l) => l.typeId));
  const matchingLimit = allLimits.find((lim) => pairTypeIds.has(lim.typeId)) ?? null;
  // Included explicitly (not just relying on push's labels[0] fallback) so
  // a limit on a type other than the first custom label - including a
  // HUBSPOT_DEFINED one with no custom labels at all - round-trips
  // correctly through a pull -> push cycle.
  const limitLabelText = matchingLimit ? labels.find((l) => l.typeId === matchingLimit.typeId)?.label ?? null : null;

  return {
    from,
    to,
    cardinality: deriveCardinality(matchingLimit),
    labels: customLabels
      // On a self pair the inverse text is its own entry in the same list;
      // it's represented by the label's inverseLabel instead.
      .filter((l) => !inverses.consumed.has(l.typeId))
      .map((l) => {
        const entry = { label: l.label, name: deriveName(l.label) };
        if (inverses.has(l.typeId)) {
          const inverse = inverses.get(l.typeId);
          if (inverse === undefined) {
            console.warn(`Warning: ${from}->${to} label "${l.label}": reverse label couldn't be determined, inverseLabel left out`);
          } else {
            entry.inverseLabel = inverse;
          }
        }
        return entry;
      }),
    // typeId is only included when there's no label text to target by -
    // deliberately not unconditionally, so editing `limits.label` to
    // retarget a pulled bundle at a different (not-yet-existing) label
    // still works as intended on push, rather than a stale typeId from the
    // original pull silently overriding that intent.
    // Portable: the limit's association type is named by its label, `null`
    // for the unlabeled type, never by its typeId, which differs per portal
    // (e.g. the same accounts -> products type was 140 on one portal and 488
    // on another). The real typeId is kept as a non-enumerable `_typeId`, so
    // diff can still compare a bundle that has a raw typeId, without it ever
    // being written to the file.
    limits: matchingLimit
      ? Object.defineProperty({
          label: limitLabelText,
          category: matchingLimit.category,
          maxToObjectIds: matchingLimit.maxToObjectIds,
        }, '_typeId', { value: matchingLimit.typeId, enumerable: false })
      : null,
  };
}

// The API never returns a label's internal `name` (see deriveName), so a
// pull can only derive one from the label text. When the local file already
// has a name for the same label (often set by hand to avoid a name
// collision, issue #24), keep it instead of overwriting it with the derived
// one.
export function keepLocalNames(bundle, existing) {
  const localNames = new Map((existing?.labels || []).filter((l) => l.name).map((l) => [l.label, l.name]));
  for (const l of bundle.labels) {
    if (localNames.has(l.label)) l.name = localNames.get(l.label);
  }
  return bundle;
}

export function readAssociationBundle(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export function writeAssociationBundle(filePath, bundle) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(bundle, null, 2) + '\n');
}

export function diffAssociationBundle(local, remote) {
  const localByLabel = new Map((local.labels || []).map((l) => [l.label, l]));
  const remoteByLabel = new Map((remote.labels || []).map((l) => [l.label, l]));

  const labelsAdded = (local.labels || []).filter((l) => !remoteByLabel.has(l.label));
  const labelsRemoved = (remote.labels || []).filter((l) => !localByLabel.has(l.label));
  // Same "absent = no opinion" rule: only compared when the local entry
  // has an inverseLabel key at all.
  const labelsChanged = (local.labels || [])
    .filter((l) => 'inverseLabel' in l && remoteByLabel.has(l.label))
    .filter((l) => (l.inverseLabel ?? null) !== (remoteByLabel.get(l.label).inverseLabel ?? null))
    .map((l) => ({ label: l.label, field: 'inverseLabel', from: remoteByLabel.get(l.label).inverseLabel ?? null, to: l.inverseLabel ?? null }));

  // "absent = no opinion" convention, matching objects' own diff semantics
  // (lib/diff.js) - a local bundle that omits `limits` entirely shouldn't
  // diff as if it explicitly wants limits cleared. Applied at the field
  // level too, not just the whole `limits` object - confirmed live, a
  // pulled bundle's `limits.label` can be `null` (an unlabeled type, see
  // issue #10's follow-up) while a hand-trimmed local file simply omits
  // the field entirely; comparing the two objects wholesale would flag
  // that as a conflict even though the file has no opinion on `label` at
  // all. Uses stableStringify, not plain JSON.stringify, for the same
  // key-order-independence reason diff.js's property comparisons do.
  let limitsChange = null;
  if ('limits' in local) {
    if (local.limits === null || remote.limits == null) {
      if (stableStringify(local.limits ?? null) !== stableStringify(remote.limits ?? null)) {
        limitsChange = { from: remote.limits ?? null, to: local.limits ?? null };
      }
    } else {
      const remoteValue = (field) => (field === 'typeId' ? remote.limits._typeId : remote.limits[field]);
      const changedFields = Object.keys(local.limits).filter(
        (field) => stableStringify(local.limits[field] ?? null) !== stableStringify(remoteValue(field) ?? null),
      );
      if (changedFields.length > 0) limitsChange = { from: remote.limits, to: local.limits };
    }
  }

  return { labelsAdded, labelsRemoved, labelsChanged, limitsChange };
}

export function hasAssociationDifferences(diff) {
  return diff.labelsAdded.length > 0 || diff.labelsRemoved.length > 0 || diff.labelsChanged.length > 0 || diff.limitsChange !== null;
}

export function formatAssociationDiff(diff, label) {
  const lines = [label, ''];
  for (const l of diff.labelsAdded) lines.push(`  + label: ${l.label}`);
  for (const l of diff.labelsRemoved) lines.push(`  - label: ${l.label}`);
  for (const c of diff.labelsChanged) lines.push(`  ~ label "${c.label}": ${c.field} ${JSON.stringify(c.from)} -> ${JSON.stringify(c.to)}`);
  if (diff.limitsChange) {
    lines.push(`  ~ limits: ${JSON.stringify(diff.limitsChange.from)} -> ${JSON.stringify(diff.limitsChange.to)}`);
  }
  return lines.join('\n');
}

// Raw v4 labels API (issue #21/#24): `hubspot associations labels-create`
// only takes --label, so it can't set an explicit `name` (needed when the
// derived one collides, issue #24) or an `inverseLabel` (a paired label;
// without it HubSpot creates a symmetric one, issue #21).
async function labelsApi(method, from, to, body, env) {
  const fromId = resolveObjectTypeId(from, env);
  const toId = resolveObjectTypeId(to, env);
  const res = await fetch(`https://api.hubapi.com/crm/v4/associations/${fromId}/${toId}/labels`, {
    method,
    headers: { Authorization: `Bearer ${env.HUBSPOT_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    let message = text;
    try { message = JSON.parse(text).message ?? text; } catch { /* plain text */ }
    throw new Error(message || `HTTP ${res.status}`);
  }
  return text ? JSON.parse(text) : null;
}

// A label `name` must be unique per source object across all its
// destinations, not just per pair (issue #24, confirmed live twice). The API
// only says "Association definition named X already exists"; this says what
// to do about it.
function explainCreateError(err, entry, name) {
  if (/already exists/i.test(err.message)) {
    return `${err.message}. The internal name "${name}" is already used by another association label from this source object ` +
      '(names must be unique per source object across all destinations). Set an explicit, unique "name" on this labels[] entry, ' +
      'e.g. <SOURCE>_<LABEL>_<TARGET> such as "ACCOUNT_OWNER_COMPANY", and push again. The visible label text can stay the same.';
  }
  return err.message;
}

export async function pushAssociationBundle(filePath, { env, dryRun = false } = {}) {
  const local = readAssociationBundle(filePath);
  const messages = [];
  const log = (m) => messages.push(dryRun && /^[+~]/.test(m) ? `(dry-run) ${m}` : m);

  const remoteLabels = await fetchLabels(local.from, local.to, env);
  const remoteByLabel = new Map(remoteLabels.map((l) => [l.label, l]));
  const selfPair = local.from === local.to;
  const reverseLabels = selfPair ? remoteLabels : await fetchLabels(local.to, local.from, env);
  const remoteInverses = deriveInverseLabels(remoteLabels, reverseLabels, selfPair, local);

  // Created typeIds for this push, keyed by label text, so a limit
  // targeting a label created in this same run doesn't need a second
  // labels-list round-trip to resolve its typeId.
  const typeIdByLabel = new Map(remoteLabels.map((l) => [l.label, l.typeId]));
  let createdAny = false;

  for (const entry of local.labels || []) {
    const remote = remoteByLabel.get(entry.label);

    if (!remote) {
      const name = entry.name ?? deriveName(entry.label);
      const body = { label: entry.label, name };
      if (entry.inverseLabel != null) body.inverseLabel = entry.inverseLabel;
      if (dryRun) {
        log(`+ label: ${entry.label}${entry.inverseLabel != null ? ` / inverse "${entry.inverseLabel}"` : ''} (POST ${JSON.stringify(body)})`);
        continue;
      }
      try {
        await labelsApi('POST', local.from, local.to, body, env);
      } catch (err) {
        throw new Error(`Failed to create label "${entry.label}": ${explainCreateError(err, entry, name)}`);
      }
      createdAny = true;
      log(`+ label: ${entry.label}${entry.inverseLabel != null ? ` / inverse "${entry.inverseLabel}"` : ''}`);
      continue;
    }

    // Only an inverseLabel the bundle states is acted on ("absent = no
    // opinion"). The update always sends both texts: confirmed live, a PUT
    // without inverseLabel resets the reverse direction to the forward text
    // (issue #21).
    if (!('inverseLabel' in entry)) continue;
    const symmetric = !remoteInverses.has(remote.typeId);
    const remoteInverse = symmetric ? null : remoteInverses.get(remote.typeId);
    if (!symmetric && remoteInverse === undefined) {
      log(`! label "${entry.label}": the live reverse label couldn't be determined, inverseLabel not pushed`);
      continue;
    }
    const wanted = entry.inverseLabel ?? null;
    if (wanted === remoteInverse) continue;
    if (wanted === null) {
      log(`! label "${entry.label}": making a paired label symmetric again isn't supported, change it in HubSpot`);
      continue;
    }
    const body = { associationTypeId: remote.typeId, label: entry.label, inverseLabel: wanted };
    if (dryRun) {
      log(`~ label "${entry.label}": inverseLabel ${JSON.stringify(remoteInverse)} -> ${JSON.stringify(wanted)} (PUT ${JSON.stringify(body)})`);
      continue;
    }
    try {
      await labelsApi('PUT', local.from, local.to, body, env);
    } catch (err) {
      throw new Error(`Failed to update label "${entry.label}": ${err.message}`);
    }
    log(`~ label "${entry.label}": inverseLabel ${JSON.stringify(remoteInverse)} -> ${JSON.stringify(wanted)}`);
  }

  if (createdAny) {
    for (const l of await fetchLabels(local.from, local.to, env)) typeIdByLabel.set(l.label, l.typeId);
  }

  // Limits target one association type, resolved (in priority order) by:
  // an explicit `limits.typeId`, an explicit `limits.label`, or the
  // bundle's first custom label (matching the README's documented shape,
  // where a bundle with one label and one limit is the common case).
  // `limits.label` covers issue #1's standalone case, a limit on an
  // existing HUBSPOT_DEFINED type with no custom labels at all - resolved
  // via the labels-list lookup already done above (`typeIdByLabel`
  // includes every category, not just USER_DEFINED), not something that
  // needs creating. `limits.typeId` covers the case label-text can't cover
  // at all: an association type created via `schemas create`'s
  // `associatedObjects` turns out to be category USER_DEFINED but with
  // `label: null` (confirmed live), not HUBSPOT_DEFINED as its creation
  // path might suggest - there's no label text to resolve by, so the only
  // way to target it is its numeric typeId directly.
  if (local.limits) {
    const limits = local.limits;
    const currentLabels = createdAny ? await fetchLabels(local.from, local.to, env) : remoteLabels;
    let typeId = null;
    let target;

    if (limits.typeId != null) {
      typeId = limits.typeId;
      target = `typeId ${typeId}`;
      log(`! limits: typeId ${typeId} is a raw, per-portal id; use "label" (null for the unlabeled association) with "category" to keep the bundle portable`);
      // A typeId from another portal can belong to a completely different
      // association here (seen live: a bundle's typeId 140 was another
      // pair's label on the second portal), so it must belong to this pair.
      if (!currentLabels.some((l) => l.typeId === typeId)) {
        throw new Error(`limits: typeId ${typeId} isn't an association type of ${local.from} -> ${local.to} on this portal (probably copied from another portal); use "label" instead`);
      }
    } else {
      // An explicit "label" key, including label: null for the unlabeled
      // type, wins; without one, the bundle's first labels[] entry.
      const label = 'label' in limits ? limits.label : local.labels?.[0]?.label;
      if (label === undefined) {
        log('! limits: nothing to target (set limits.label, null for the unlabeled association, or add an entry to labels[]), skipping');
        return { messages };
      }
      target = label === null ? 'the unlabeled association' : `"${label}"`;
      const matches = currentLabels.filter(
        (l) => l.label === label && (limits.category == null || l.category === limits.category),
      );
      if (matches.length > 1) {
        throw new Error(`limits: ${matches.length} association types match ${target}${limits.category ? ` (${limits.category})` : ''}; set "category" to pick one`);
      }
      if (matches.length === 0) {
        if (dryRun && label !== null && (local.labels || []).some((l) => l.label === label)) {
          log(`~ limits (create, once ${target} exists): ${JSON.stringify(limits)}`);
          return { messages };
        }
        log(`! limits: no association type found for ${target}${limits.category ? ` (${limits.category})` : ''}, skipping`);
        return { messages };
      }
      typeId = matches[0].typeId;
    }

    const existing = (await fetchAllLimits(env)).find((lim) => lim.typeId === typeId);
    if (existing && existing.maxToObjectIds === limits.maxToObjectIds) return { messages };
    const verb = existing ? 'update' : 'create';
    const payload = { ...limits, category: limits.category ?? currentLabels.find((l) => l.typeId === typeId)?.category };
    if (dryRun) {
      log(`~ limits (${verb}) on ${target} (typeId ${typeId} here): maxToObjectIds ${existing?.maxToObjectIds ?? 'none'} -> ${limits.maxToObjectIds}`);
      return { messages };
    }
    try {
      await applyLimitRaw(local.from, local.to, typeId, payload, env, verb);
      log(`~ limits (${verb}) on ${target}: maxToObjectIds ${existing?.maxToObjectIds ?? 'none'} -> ${limits.maxToObjectIds}`);
    } catch (err) {
      throw new Error(`Failed to ${verb} limit for ${target}: ${err.message}`);
    }
  }

  return { messages };
}
