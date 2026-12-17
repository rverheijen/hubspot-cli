# hubspot-cli

A custom wrapper around the official [`hubspot`](https://developers.hubspot.com/docs/guides/other/agent-integrations/agent-cli) Agent CLI that adds config-as-code commands — pull/push/diff to local files, multi-environment sync, and a deployment manifest — on top of it, the same way [`n8n-cli`](https://github.com/rverheijen/n8n-cli) wraps the official n8n CLI.

All official `hubspot` commands and flags pass through unchanged. This wrapper only adds new verbs on top of a handful of them. (Bulk record import/export/diff is a separate, planned concern — see [issue #2](https://github.com/rverheijen/hubspot-cli/issues/2).)

## Install

```bash
npm install -g github:rverheijen/hubspot-cli
```

The official `hubspot` binary is **not** an npm package, so it can't be declared as a normal `dependency` — instead, a `postinstall` script handles it automatically: if `hubspot` is already on your `PATH` (e.g. installed via the Claude Code skill, `npx skills add hubspot/agent-cli-skills`), it runs `hubspot upgrade` to make sure you're current; otherwise it installs it fresh via the official installer. Either way never fails the wrapper's own install — if it can't reach the network, `hubspot-cli` still gives a clear error at runtime pointing at the manual install command:

```bash
curl -fsSL https://api.hubapi.com/hub/cli/backend/hub-cli/latest/install.sh | sh
```

`hubspot-cli` looks for `hubspot` on your `PATH` at runtime.

The install command above installs the latest code on `main`. To install a released version instead, append a tag or a semver range:

```bash
npm install -g github:rverheijen/hubspot-cli#v0.1.1        # exact version
npm install -g github:rverheijen/hubspot-cli#semver:^0.1   # latest 0.1.x release
```

Releases are listed under [Tags](https://github.com/rverheijen/hubspot-cli/tags). To update, run the install command again.

## Uninstall

```bash
npm uninstall -g hubspot-cli
```

## Use as skill with your coding agent

```bash
hubspot-cli skill install          # install to the current project (.claude/skills/hubspot-cli/)
hubspot-cli skill install --global # install globally to ~/.claude/skills/hubspot-cli/
```

This installs a standalone `hubspot-cli` skill (`lib/skill-content.md`) that sits next to HubSpot's own `hubspot/agent-cli-skills` rather than extending them, because the official `hubspot` binary has no `skill install` command of its own to hook into (unlike `n8n-cli`, which passes through to `@n8n/cli`'s own `skill install` and appends a wrapper-extension file onto the same generated `SKILL.md` — see [issue #7](https://github.com/rverheijen/hubspot-cli/issues/7)). It teaches your coding agent this wrapper's actually-implemented commands (`objects`, `associations`, `properties validations`), the manifest, `.env` handling, and the known push caveats — deliberately scoped to what's real today, not the richer task-oriented skillset issue #7 also describes (drift audits across portals, sandbox→production promotion, bulk object migration), which stays deferred until more of the five planned config-as-code resources exist. Install HubSpot's own official skills separately with `npx skills add hubspot/agent-cli-skills`.

---

## Command overview

| Command | Description |
|---|---|
| `objects pull <type>` / `--all` | Save an object type's schema + property groups + properties as one bundle to `hubspot/objects/<type>.json`. `--all` covers every discoverable type (via `objects types`) |
| `objects push <file>` / `--all` `[--dry-run]` | Create the schema if custom and missing, then create/update groups and properties. Standard objects: schema fields are never touched, only groups/properties. Sync/rollup/calculation properties go through HubSpot's 2027-03-beta API. `--dry-run` prints what would change and sends nothing |
| `objects diff <file>` / `--all` | Compare local bundle against remote |
| `associations pull [--from <type> --to <type>]` / `--all` | Save custom labels + limits to `hubspot/associations/<from>-<to>.json` |
| `associations push <file>` | Create/update labels and limits |
| `associations diff <file>` / `--all` | Compare local associations against remote |
| `properties validations list/get/set` | Wraps the Property Validations API directly (no official CLI equivalent at all) |

**Planned, not implemented yet** (roadmap only — no code exists behind any of these; don't attempt them):

| Command | Description |
|---|---|
| `pipelines pull --type <type>` / `--all` | Save pipelines + stages to `hubspot/pipelines/<type>/<slug>.json` |
| `pipelines push <file>` | Create/update a pipeline and its stages |
| `pipelines diff <file>` / `--all` | Compare local pipeline+stages against remote |
| `views pull --type <type>` / `--all` | Save saved CRM views to `hubspot/views/<type>/<slug>.json` |
| `views push <file>` | Create/update a view's columns |
| `views diff <file>` / `--all` | Compare local view against remote |
| `workflows pull <id>` / `--all` | Save a v4 flow to `hubspot/workflows/<slug>.json` |
| `workflows push <file>` | Create a workflow, or update (full replace) an existing one |
| `workflows diff <file>` / `--all` | Compare local workflow against remote |
| `workflows activate <file\|id>` / `deactivate` | Sugar over `workflows update` flipping `isEnabled` |

Everything else under these same command names — `hubspot-cli objects list`, `hubspot-cli objects create`, `hubspot-cli objects get`, and every other resource's native subcommands (`hubspot-cli whoami`, `hubspot-cli segments create`, `hubspot-cli imports start`, etc.) — passes straight through to the real `hubspot` binary untouched. Only `pull`/`push`/`diff` (plus `activate`/`deactivate` on workflows) are new verbs this wrapper adds; everything else, including live CRM record commands under `objects`, is native `hubspot` behavior. See "Two things named `objects`" below.

---

## Configuration

### Authentication

Because `hubspot-cli` wraps the official `hubspot` binary directly, it inherits that binary's own login flow for free. For interactive use, run `hubspot auth login` once (a normal browser-based OAuth login) and no private app or API key ever needs to be created at all. For CI or any scripted use, set `HUBSPOT_ACCESS_TOKEN` instead, as described below.

### Environment variables

| Variable | Description |
|---|---|
| `HUBSPOT_ACCESS_TOKEN` | Private App / service key access token. Same variable name the official `hubspot` binary itself reads — this wrapper does not rename or translate it. |
| `HUBSPOT_PORTAL_ID` | Optional. The portal ID (Hub ID) the token must belong to. When set, every command except `--help` and `skill install` first looks up the token's portal (`GET /account-info/v3/details`) and warns if it doesn't match, before anything is pulled, diffed or pushed. In a terminal it then asks whether to continue (default no); without a terminal, as in CI, it stops unless `--ignore-portal-mismatch` is passed. If the check itself can't run (no token, lookup fails), it warns and continues. This catches a `.env.<name>` that holds another portal's token, which would otherwise apply that environment's manifest IDs to the wrong portal. Needs `HUBSPOT_ACCESS_TOKEN`; leave it unset to skip the check. |

### .env files

```bash
# .env
HUBSPOT_ACCESS_TOKEN=pat-na1-...
HUBSPOT_PORTAL_ID=12345678   # optional, see above
```

Copy `.env.example` to get started.

```bash
hubspot-cli objects pull --all --env-path .env.staging
hubspot-cli objects pull --all --env production        # loads .env.production if present
```

In CI, set `HUBSPOT_ACCESS_TOKEN` directly as a secret, and `HUBSPOT_PORTAL_ID` as a variable if you want the portal check; no `.env` file needed.

---

## Global flags

| Flag | Description |
|---|---|
| `--env <name>` | Environment name (manifest key, loads `.env.<name>` if present) |
| `--env-path <path>` | Load a specific `.env` file |
| `--dir <path>` | Override the default source/target directory |
| `--ignore-portal-mismatch` | Continue when the token belongs to another portal than `HUBSPOT_PORTAL_ID` (still prints the warning, never asks) |
| `--all` | Operate on all items of that resource type. For `diff`/`push` (and `associations pull`), every bundle file under the resource folder **including subfolders** (e.g. `hubspot/objects/customers/contacts.json`); an empty folder is an error, not a silent success. One file that can't be read or resolved is reported and the rest still run (exit `1`) |
| `--full` | On `objects pull`, include HubSpot-defined properties too (default: custom-only) |
| `--both` | On `objects pull`, write both the tailored sparse bundle and a `<type>.full.json` full reference in one run |

---

## Two things named `objects`

Worth being explicit about this, since the same command name covers two very different concerns:

- **`hubspot-cli objects pull/push/diff`** (this wrapper's added verbs) = the object *type's* config bundle: its schema (name, labels, primary display property, required properties, associated object types — only meaningful for **custom** types), its property groups, and its properties. This is the shape of the type, like a database's `CREATE TABLE` plus its columns. Rare, deliberate changes. Config-as-code.
- **`hubspot-cli objects list/get/create/update/upsert/merge/delete/...`** (native `hubspot` passthrough, everything except pull/push/diff) = the actual data records — rows, not columns. Live CRM data, changes constantly, never git-tracked by this wrapper. (Bulk record import/export/diff is planned separately — [issue #2](https://github.com/rverheijen/hubspot-cli/issues/2).)

Same top-level command name, disambiguated entirely by verb — same pattern as every other resource in this wrapper, just applied to a command name that happens to also carry live-data meaning natively.

## Standard vs. custom objects

`hubspot schemas list` only enumerates **custom** schemas. To discover everything (standard + custom), `objects pull --all` uses `hubspot objects types` first, then `hubspot schemas get --type <name>` per type (which returns properties embedded, for both kinds — `metaType: HUBSPOT` for standard, `PORTAL_SPECIFIC` for custom).

`objects push` **never applies schema-level fields (labels, primary display property, required properties) on a `metaType: HUBSPOT` target** by default — those are skipped silently unless `--force` is passed, in which case they're at least *reported* (see below; nothing can actually be applied there either way, for a separate reason). Property groups and properties are still fully created/updated for standard objects regardless — adding/updating your own custom fields on `contacts` is the common case and isn't destructive to HubSpot's own fields.

For a **custom** object type, `objects push` creates the schema (with only its primary display property, every other property added individually right after — see below) if it doesn't exist yet, otherwise reconciles groups and properties, and *reports* (does not apply) any schema-metadata drift — see below.

---

## Push safety, and a real limitation: schema metadata can't currently be pushed to an existing object

Several mutating `hubspot` commands (`schemas update/delete`, `properties update/delete`, `pipelines update/delete`, `associations labels-update/delete`, `views delete`, ...) are *documented* as gating real execution behind a two-step confirm: run with `--dry-run` to get a `digest`, then re-run with `--digest <hash> --confirm <exact-name>`. In practice this varies a lot by command, confirmed by testing directly:

- **`properties update`** isn't actually gated at all, despite its own `--help` text implying it is — it executes immediately, no dry-run/digest/confirm needed. `objects push` calls it directly.
- **`schemas create`** isn't gated either, and separately its `--dry-run` doesn't validate anything (always reports success, even for an empty body) — `objects push` never relies on it for validation, just lets the real call fail and surfaces the error.
- **`schemas update`**'s confirm step is gated for real (a genuine API round-trip, real digest) — but the confirm call itself is **broken**: it returns `ok: true` with what looks like the updated schema, but the change is never actually persisted. Confirmed by testing directly and waiting well past any plausible propagation delay. See [rverheijen/hubspot-cli#4](https://github.com/rverheijen/hubspot-cli/issues/4) (filed upstream: [HubSpot/agent-cli#7](https://github.com/HubSpot/agent-cli/issues/7)).

Because of that last one, **`objects push` does not attempt `schemas update` at all** for an existing custom object — attempting a call known to silently no-op while reporting success would be worse than not attempting it. Instead, if a local bundle's `labels`/`primaryDisplayProperty`/`requiredProperties` differ from what's live, `push` prints a `!` line naming exactly which fields differ and why it can't apply them, and leaves the manifest/exit code unaffected (this alone doesn't count as a failure). Use the HubSpot UI to make that kind of change until the upstream bug is fixed. `objects diff` is unaffected by any of this and will always correctly show the drift either way.

---

## Object commands

`hubspot/objects/<type>.json` bundles everything about one object type's shape:

```json
{
  "name": "equipment",
  "objectTypeId": "2-12345678",
  "metaType": "PORTAL_SPECIFIC",
  "labels": { "singular": "Equipment", "plural": "Equipment" },
  "primaryDisplayProperty": "equipment_name",
  "requiredProperties": ["equipment_name"],
  "full": false,
  "groups": [
    { "name": "warranty", "label": "Warranty", "displayOrder": 0 }
  ],
  "properties": [
    { "name": "equipment_name", "label": "Name", "type": "string", "fieldType": "text", "groupName": "equipment_information" },
    { "name": "serial_number", "label": "Serial Number", "type": "string", "fieldType": "text", "groupName": "equipment_information" }
  ]
}
```

`objectTypeId` and `full` are bookkeeping `pull` writes for itself — `full` records which mode a bundle was pulled in, so `diff` compares against a remote fetch in the same mode (otherwise a sparse local file would show hundreds of false "removed" entries for HubSpot's own boilerplate properties). Neither is meant to be hand-edited.

Standard objects (`contacts`, `companies`, ...) use the same shape with `metaType: "HUBSPOT"` — the schema-level fields (`labels`, `primaryDisplayProperty`, `requiredProperties`) are included for reference but `push` never acts on them (see "Standard vs. custom objects" above).

`secondaryDisplayProperties` (shown alongside the primary one wherever a record's title appears, e.g. HubSpot's own `line_items` shows `name` as primary with `quantity`/`price` as secondary) works the same way `primaryDisplayProperty` does at creation time — each entry's own property definition must be bundled into the same `schemas create` call too, confirmed live (`schemas create` rejects it outright, `"doesn't have a valid secondaryDisplayProperty set"`, unless the property already exists in that same call). Like `primaryDisplayProperty`, this means every `secondaryDisplayProperties` entry's property also gets the permanent `OBJECT_REQUIREMENT` archive/delete lock described above — there's no way around it, it's not optional the way bundling an ordinary property into the initial create call is.

`associatedObjects` (the list of object types a *new* custom schema should be associable with) is a write-only field for `schemas create` — `pull` doesn't populate it, since what `schemas get` actually returns is the full, portal-specific list of every association *type* already set up for that object (hundreds of entries even for a small custom object), not the simple list `associatedObjects` expects as input. Add it by hand to a bundle you're authoring for a brand-new custom object; there's nothing to round-trip for an object that already exists.

List each entry by plain type name (`"accounts"`, `"contacts"`), not a numeric `objectTypeId` — `push` resolves each one to this portal's own id right before the `schemas create` call (the real API rejects a custom object's plain name outright here, same as every other custom-object-by-name gap this project works around). Keeping the bundle itself name-based, not id-based, matters for portability: a custom object's `objectTypeId` is assigned per portal, so a hardcoded id in a bundle meant to deploy to multiple portals would silently reference the wrong object (or nothing at all) anywhere else.

Declaring `associatedObjects` for a custom-to-custom pair does **not** produce a `HUBSPOT_DEFINED` association type the way its name might suggest — confirmed live, it produces a `USER_DEFINED` one with `label: null`. Target that kind of type with `limits.label: null` (see the associations section below).

**Authoring a bundle for a brand-new custom object** (one `objects push` needs to create from scratch): only `name` and `labels` are actually required — confirmed directly against the API (an empty body is rejected with `required fields were not set: [name, labels]`; `name` alone still fails on `[labels]`). Everything else (`primaryDisplayProperty`, `requiredProperties`, `associatedObjects`, initial `properties`) is optional at creation time. For an object that already exists, none of the schema-level fields are required in the file at all — omit `labels` (or anything else) to mean "leave it alone," `objects push` only acts on what's present.

By default, `properties` is **sparse** — only non-`hubspotDefined` properties and the groups that contain them. This applies to every object type, not just standard ones: even a freshly created custom object carries ~30 HubSpot-managed boilerplate properties (`hs_object_id`, `hs_createdate`, `hubspot_owner_id`, ...), all marked `hubspotDefined: true` — confirmed by pulling one live. Pass `--full` to also pull those, for reference — they're never pushed either way.

A group kept in a sparse pull isn't necessarily something the portal created — it's just wherever a surviving custom property happens to live, which can be an existing HubSpot default group (`contactinformation`, say) that a custom field was later dropped into. HubSpot's groups API has no equivalent of `hubspotDefined` for groups themselves to tell the two apart directly (confirmed live, a raw `groupsApi.getAll()` response only has `name`/`label`/`displayOrder`/`archived`). The closest available signal: a kept group gets an informational `"sharedWithStandard": true` field (sparse mode only, never pushed) when it also contains at least one `hubspotDefined` property, found by cross-referencing against the full property list fetched either way before the sparse filter is applied.

`--full` and the tailored sparse output are otherwise mutually exclusive per run, both written to the same path — getting both meant running `pull` twice and juggling `--dir` by hand to avoid the second run clobbering the first (issue #8). `--both` writes both from a single schema/groups fetch instead: the tailored bundle at the normal path (`hubspot/objects/<type>.json`, what `diff`/`push`/`--all` actually track) and the full reference alongside it at `hubspot/objects/<type>.full.json`. The `.full.json` file is deliberately excluded from `listLocalObjectFiles` (so `objects diff --all`/`objects push --all` never pick it up) — it's a point-in-time reference, not a bundle meant to be pushed. `--full` and `--both` are mutually exclusive (`--both` already covers what `--full` would give you).

**Email subscription-type opt-out properties** (`hs_email_optout_<numeric id>` on `contacts`, one per Email Subscription Type under Settings → Marketing → Email → Types) are hubspotDefined, so they only ever appear in a `--full`/`--both` pull, never the sparse default. The numeric `<id>` is auto-assigned per portal when the subscription type is created and isn't portable (issue #10) — confirmed on a real migration, the same subscription types (matched by name) had completely different ids between two portals. `pull`/`diff`/`push` resolve these live against the portal's real Communication Preferences definitions instead, so a bundle references `hs_email_optout:<Subscription Type Name>` (e.g. `hs_email_optout:JOUW`) rather than a raw id that'd be silently wrong on any other portal. `push` resolves the portable name back to the real one before the actual API call — confirmed live, a subscription type that doesn't exist on the target portal fails with a clear message rather than attempting (and confusingly failing) a `properties create` call, since these properties are a side effect of creating the subscription type in Settings, never something `properties create` can produce directly. Also confirmed live: these properties are read-only even for `label` — HubSpot rejects any mutation attempt outright (`"has a read-only definition, and can't be mutated"`), so in practice this is read/diff visibility more than something you'd ever successfully push a change through.

### `objects pull <type>`

```bash
hubspot-cli objects pull equipment                # sparse by default, same as any object type
hubspot-cli objects pull contacts                  # sparse (custom properties only)
hubspot-cli objects pull contacts --full           # + every HubSpot-defined property, for reference
hubspot-cli objects pull contacts --both           # writes contacts.json (sparse) + contacts.full.json (full), one fetch
hubspot-cli objects pull equipment --env sandbox
```

### `objects pull --all`

Discovers every object type via `objects types`, fetches each with `schemas get --type <name>` plus its property groups, and writes one bundle per type.

Bundles can be organised in subfolders (`hubspot/objects/customers/contacts.json`, `hubspot/objects/portfolios/accounts.json`, ...). A pull, with or without `--all`, updates an existing `<type>.json` wherever it already lives under `hubspot/objects/` (the `--both` reference file goes next to it); only a type with no file yet gets a new one at the top level. The same applies to `associations pull` and `<from>-<to>.json`. Before issue #20, `--all` only looked at the top level, so on a nested layout `diff --all` found nothing and exited `0`.

```bash
hubspot-cli objects pull --all
hubspot-cli objects pull --all --full --env sandbox
hubspot-cli objects pull --all --both --env sandbox
```

### `objects push <file>`

```bash
hubspot-cli objects push hubspot/objects/equipment.json
hubspot-cli objects push hubspot/objects/equipment.json --env production
hubspot-cli objects push hubspot/objects/contacts.json   # standard: only groups/properties are applied
hubspot-cli objects push hubspot/objects/equipment.json --dry-run   # print what would change, send nothing
```

`--dry-run` reads the portal as usual but makes no changes and doesn't update the deployment manifest: each create/update it would make is printed with a `(dry-run)` prefix (for sync/rollup/calculation properties including the exact request body). For a custom object that doesn't exist yet it only reports that the schema would be created, since there's nothing to compare against.

Creates the schema (custom types only) if it doesn't exist yet, with only the primary display property's own definition in that call — not every property in the bundle. Confirmed live: every property bundled into the initial `schemas create` call gets an automatic, immediate `OBJECT_REQUIREMENT` lock, blocking any later archive/delete attempt (a fresh, random lock id each time the object is recreated, not specific to a property type or a deliberately-configured rule). A property added individually via its own `properties batch-create` call doesn't get this lock, so every other property in the bundle is created that way instead, right after schema creation, via the same per-property path described below. Otherwise (the schema already exists) reconciles, in order: property groups (create missing; update label/order changes — no deletion yet) → properties (create missing via `properties batch-create`; update changed `label`/`groupName` via the official `hubspot properties update` subcommand, the only two fields it supports) → schema metadata drift is *reported*, not applied (see "Push safety" above).

`properties batch-create` is confirmed all-or-nothing on the real API: one invalid property in a single call fails the entire call, with no way to tell which one was the problem versus just caught in the blast radius. So each new property gets its own individual `batch-create` call rather than bundling the whole batch into one, trading some API-call efficiency for one failure not blocking every other unrelated property in the same push. Same reasoning applies to updates: a property update failure is collected and reported rather than stopping the whole push immediately, so every property that *can* be created or updated in a run still is, even when one specific property fails. All failures are thrown together at the end (after everything that could be attempted was), with the full list of what succeeded still printed first — even on a partial failure, nothing that did succeed is hidden behind the final error.

For every other changed field, `objects push` checks the remote property's `modificationMetadata.readOnlyDefinition`. If it's `false`, `type`/`fieldType`/`options`/`description`/`numberDisplayHint` changes are applied directly via a raw `PATCH` to the Properties API, bypassing the official CLI subcommand entirely (confirmed live converting a native `gender` property from `string`/`text` to `enumeration`/`select` with real options, and `date_of_birth` from `string`/`text` to `type: date`, both on a real portal). If `readOnlyDefinition` is `true`, or the field isn't one of those, it's reported but not applied, the same as before. `objects diff` compares `numberDisplayHint` (how a number is shown: `formatted`, `unformatted`, `currency`, `percentage`, ...) too; a bundle without it has no opinion.

`dataSensitivity` and `hasUniqueValue` are always reported, never applied, even when `readOnlyDefinition` is `false` — confirmed unchangeable post-creation regardless. `dataSensitivity` is **create-time-only**, matching HubSpot's own docs ("Ensure the dataSensitivity field is set to indicate sensitivity during the property creation process") — HubSpot rejects any attempt to change it on an existing property outright, even archiving and recreating one under the same name. `hasUniqueValue` is worse: a raw `PATCH` returns `200 OK` but silently leaves the value unchanged, confirmed live on a property that already had data, no error at all. Changing either on an existing property for real means archiving it and creating a differently-named replacement, a real migration, not something this update path attempts.

**Re-creating an archived property** (issue #22, confirmed live on both the regular and the beta create path): HubSpot's property delete is an archive, and creating a property under an archived name doesn't make a new one. HubSpot restores the archived property (same `createdAt`, `archived: false`) and applies the pushed definition (label, description, display settings) to it, so its old values come back too. `objects push` checks for an archived property with that name first and says `restores the property archived at <date>` instead of a plain create, in dry-run as well.

**A property's default value can't be managed from code** (issue #34): the v3 Properties API has no default value field, so it's a UI-only setting that `pull`/`diff`/`push` don't see. The 2027-03-beta API does have `defaultValue`, but it isn't used here yet: it's beta, it isn't checked against an enumeration's options, and a default set in the UI was seen not to apply to records created by a workflow or the API.

**Products don't support `hasUniqueValue: true` at all** (confirmed live, issue #35): HubSpot rejects it on every Products property, brand-new names included. `objects push` refuses such a property before calling the API and reports it as a failure; set it to `false` or leave it out.

(Earlier versions of this README claimed `schemas get` never returns `dataSensitivity`, excluding it entirely from `diff`/`push`'s drift reporting to avoid permanent false noise. Re-confirmed live, 2026-10-24: that's no longer true, every property on both a production and a sandbox portal now includes a real `dataSensitivity` value. Drift on it is tracked normally again.)

### Sync, rollup and calculation properties (beta API)

A **sync property** copies a value from an associated record (e.g. a Product's `name` onto an Account), a **rollup** aggregates over associated records (e.g. count the Contacts linked with the `Owner` label), and a **calculation** is a formula over the record's own properties. Their configuration can't be read or written through the stable v3 Properties API: a v3 read only shows `calculated: true`, and a v3 `PATCH` on a sync property is rejected even for a plain `description` change (`"SYNC_MIN_BY is an invalid rollup operator"`, confirmed live). [Issue #37](https://github.com/rverheijen/hubspot-cli/issues/37).

`objects pull`/`diff`/`push` handle them through HubSpot's **2027-03-beta Properties schemas API** (`/crm/schemas/2027-03-beta/objects/{objectTypeId}/properties`, [docs](https://developers.hubspot.com/docs/api-reference/2027-03-beta/crm/schemas/properties/guide)). HubSpot marks it as beta and "subject to change"; all calls to it live in `lib/calculated.js`.

- **pull** adds `syncConfig`, `rollupConfig` or `calculationFormula` to each such property (one list call per object). A v3 `calculationFormula` is replaced by the beta one, which uses a different syntax (`if(...)`, `is_known`).
- **diff** compares these configs like any other property field.
- **push** sends every property that has one of these fields through the beta API instead of the v3 path: `POST` for a new property, `PATCH` with only the changed fields (`label`, `groupName`, `description`, `options`, the config) for an existing one. Other fields aren't sent on this path and are reported if they're set or differ.
- An existing **plain** property can't be turned into a sync/rollup/calculation property in place. Push reports it as a failure and does nothing; archive the property in HubSpot (its values are lost) and push again to recreate it.

**Portable form.** The raw config points at objects and associations by id, and custom ids differ per portal (the same products→accounts association was typeId 141 on one portal and 489 on another, confirmed live). The bundle stores names instead, resolved per portal on push:

```json
{
  "name": "num_associated_account_owner_contacts",
  "label": "Number of Associated Account Owner Contacts",
  "type": "number",
  "fieldType": "calculation_rollup",
  "groupName": "accounts_information",
  "rollupConfig": {
    "associatedRecordType": "0-1",
    "associatedRecordProperty": "hs_object_id",
    "rollupType": "COUNT",
    "associationSpec": { "label": "Owner", "category": "USER_DEFINED" }
  }
}
```

- `associatedRecordType`: a custom object by its name (`accounts`), a standard object by its id (`0-1`, `0-7`), which is the same on every portal.
- `associationSpec.label`: the association label, `null` for the unlabeled (default) association. `category` is optional and only needed when two associations match the same label. The direction is implied: HubSpot's `typeId` here always describes the association **from the associated record to this object** (the Owner rollup above uses contacts→accounts, not accounts→contacts, confirmed live), so there's no direction to get wrong.
- A raw `"associationSpec": { "typeId": 330, "category": "USER_DEFINED" }` still works, with a warning that it only fits the portal it came from. `diff` shows it as different from the pulled (portable) form even when it points at the same association.

```bash
hubspot-cli objects push hubspot/objects/accounts.json --dry-run   # prints each beta POST/PATCH body, sends nothing
```

Not covered yet: `syncPreference: SYNC_VALUE` hasn't been tried live (`FIRST_CREATED`/`MOST_RECENTLY_CREATED` have), and `calculationFormula` goes through the same code path but hasn't been pushed against a live portal.

### `objects diff <file>` / `--all`

```bash
hubspot-cli objects diff hubspot/objects/equipment.json
hubspot-cli objects diff --all --env production
```

Exits `1` if differences are found, `0` if up to date. Shows differences across the whole bundle (schema, groups, properties) regardless of standard/custom — `diff` is purely informational; `push` decides what it actually acts on.

Example output:

```text
equipment.json vs remote (env: production)

  labels.singular: "Equipment" -> "Asset"
  + requiredProperty: warranty_expiry
  + group: warranty
  + acd_form_tag (enumeration)
  ~ serial_number: label "Serial Number" -> "Serial #"
```

---

## Pipeline commands

> **Planned, not implemented yet.** No code exists behind any of this section — documented ahead of time as the intended shape, same as the View and Workflow command sections below.

`hubspot/pipelines/<type>/<slug>.json` holds one pipeline and its full stage list together (pushing a pipeline without its stages isn't meaningful).

### `pipelines pull --type <type>` / `--all`

```bash
hubspot-cli pipelines pull --type deals
hubspot-cli pipelines pull --all --env sandbox   # every pipeline-supporting object type
```

### `pipelines push <file>`

```bash
hubspot-cli pipelines push hubspot/pipelines/deals/sales_pipeline.json
hubspot-cli pipelines push hubspot/pipelines/deals/sales_pipeline.json --env production
```

Creates the pipeline (with initial stages) if missing from the manifest, otherwise updates the pipeline label and diffs/reconciles stages individually (add/update/reorder) via the confirm handshake.

### `pipelines diff <file>` / `--all`

```bash
hubspot-cli pipelines diff hubspot/pipelines/deals/sales_pipeline.json
```

Example output:

```text
sales_pipeline.json vs remote (env: production)

  label: "Sales Pipeline" -> "Enterprise Sales Pipeline"
  + stage: Waiting on legal (order: 3)
  ~ stage "Qualified": label "Qualified" -> "SQL"
```

---

## Association commands

`hubspot/associations/<from>-<to>.json` holds custom labels and limit configs for one object-type pair. `push` resolves each label's `typeId` **live** rather than trusting a value in the file — `typeId` is assigned per portal, not stable across environments (see [issue #1](https://github.com/rverheijen/hubspot-cli/issues/1) for the concrete case that surfaced this).

These commands are implemented directly against the raw API in `lib/associations.js`, not by shelling out to the official `hubspot associations labels-create`/`limits-create`/`limits-update` subcommands for every step. Confirmed live: `limits-create`/`limits-update`'s own local input validator only accepts the shape their `--help` text documents (`{associationTypeId, maxToObjectCount}`), but the real API only accepts a different shape (`{category, typeId, maxToObjectIds}`) - the CLI only accepts the shape the API rejects, and rejects the shape the API accepts, so no input makes those two subcommands work at all (see [issue #17](https://github.com/rverheijen/hubspot-cli/issues/17)). Limits are applied via the real endpoint directly instead (`POST /crm/associations/v4/definitions/configurations/{from}/{to}/batch/create` or `.../batch/update`, found in the official SDK's own compiled request code since the SDK's `Client` class doesn't expose this API group through its usual `crm.associations.v4.*` path). `labels-list` and `labels-delete` work fine through the CLI and are used as-is. Labels are created and updated through the raw v4 labels API (`POST`/`PUT /crm/v4/associations/{from}/{to}/labels`) instead of `labels-create`, which only takes `--label` and so can't set an explicit `name` or an `inverseLabel` (issues #21 and #24).

### `associations pull --from <type> --to <type>` / `--all`

```bash
hubspot-cli associations pull --from contacts --to companies
hubspot-cli associations pull --all   # re-pulls every pair already present in hubspot/associations/, by its own from/to
```

`--all` doesn't discover new pairs on its own (there's no endpoint to enumerate "every object-type pair with custom associations" on a portal) - it just refreshes every file already in the directory using that file's own `from`/`to`. Pull a new pair for the first time with `--from`/`--to` directly.

### `associations push <file>`

```bash
hubspot-cli associations push hubspot/associations/contacts-companies.json --env production
hubspot-cli associations push hubspot/associations/contacts-companies.json --dry-run   # print each label/limit request, send nothing
```

Config shape:

```json
{
  "from": "contacts",
  "to": "companies",
  "cardinality": "M:M",
  "labels": [{ "label": "Decision Maker", "name": "DECISION_MAKER" }],
  "limits": { "label": "Decision Maker", "category": "USER_DEFINED", "maxToObjectIds": 1 }
}
```

`cardinality` is a descriptive, human-readable summary (`M:1` or `M:M`, derived from whether `limits.maxToObjectIds` is `1`) - it isn't itself a HubSpot API field, and `push` doesn't read it; it's there so the relationship's shape is obvious at a glance without mentally decoding `maxToObjectIds`. `limits` carries one object per pair, not one per label, so a bundle with more than one custom label and a meaningful per-label cap isn't representable yet.

`limits.label` names which association type the limit applies to, and falls back to the bundle's first `labels[]` entry if omitted (the common case, one label and one limit together). It's also how to cap an existing `HUBSPOT_DEFINED` association type with `labels: []` and no custom labels at all - e.g. a built-in default association type between two standard objects:

```json
{ "from": "equipment", "to": "contacts", "cardinality": "M:1", "labels": [], "limits": { "label": "Equipment to Contact", "category": "HUBSPOT_DEFINED", "maxToObjectIds": 1 } }
```

**`limits.label: null`** targets the unlabeled association type of the pair, the one case label text can't name. Confirmed live, declaring `associatedObjects` at `schemas create` time for a brand-new custom object does **not** create a `HUBSPOT_DEFINED` type the way its own name suggests: it creates a `USER_DEFINED` one with `label: null`. Add `category` when a pair has more than one unlabeled type (e.g. a `HUBSPOT_DEFINED` and a `USER_DEFINED` one); push refuses an ambiguous target instead of picking one:

```json
{ "from": "holdings", "to": "accounts", "cardinality": "M:1", "labels": [], "limits": { "label": null, "category": "USER_DEFINED", "maxToObjectIds": 1 } }
```

Limits are **portable**: `pull` always names the type by its label (`null` included) and never writes a `typeId`, because typeIds differ per portal. Confirmed live: the same accounts → products type was `140` on one portal and `488` on another, and on that second portal `140` was a different pair's label, so a copied `typeId` would have capped the wrong association. An older bundle with `limits.typeId` still works on the portal it came from, with a warning; on any other portal push refuses it when the `typeId` isn't an association type of that pair. `push` only creates or updates a limit when `maxToObjectIds` actually differs.

`from`/`to` in the bundle itself can stay as plain type names either way (`"holdings"`, `"accounts"`) - resolved to numeric `objectTypeId`s internally before the raw limits API call, since that endpoint can't resolve a brand-new custom object's plain name reliably (confirmed live: failed by name minutes after creation, while `schemas get` by then already resolved the same name fine - a third cache/index with its own propagation lag, on top of the two issue #3 already tracks).

**`name`** is a label's internal name. The API never returns it (`labels-list` only gives `{typeId, label, category, fromObjectTypeId, toObjectTypeId}`), so `pull` derives it from the label text (upper-cased, non-alphanumeric runs collapsed to `_`), but keeps the `name` already in the local file for the same label. `push` sends the bundle's `name` when creating a label, or the derived one when there is none.

A `name` must be unique **per source object across all its destinations**, not just per pair (issue #24, confirmed live twice): an `OWNER` label from `contacts` to one object blocks another `OWNER` from `contacts` to any other object. The visible label text may repeat; only the `name` can't. `push` explains this when HubSpot rejects a name (`Association definition named X already exists`): set an explicit, unique `name` on that `labels[]` entry, e.g. `<SOURCE>_<LABEL>_<TARGET>` like `ACCOUNT_OWNER_COMPANY`, keeping the same `label`.

**`inverseLabel`** makes a paired label: different text in each direction, e.g. "Primary Contact Person" on the Account side and "Account with Primary Contact" on the Contact side. Without it a label is symmetric (same text both ways).

```json
{ "label": "Primary Contact Person", "name": "PRIMARY_CONTACT_PERSON", "inverseLabel": "Account with Primary Contact" }
```

- `push` creates a new paired label with both texts, and changes the `inverseLabel` of an existing one with a `PUT` that always sends both texts. Confirmed live: a `PUT` without `inverseLabel` silently resets the reverse direction to the forward text (issue #21), so this tool never sends one without it. An entry without an `inverseLabel` key is "no opinion" and is never updated. Turning a paired label back into a symmetric one isn't supported; do that in HubSpot.
- `pull`/`diff` read the reverse text back. The API doesn't link the two directions of a label, so it's derived: HubSpot creates them as adjacent typeIds (T and T+1, confirmed on two portals), and a label is symmetric when the other direction has the same text next to it, paired when the neighbour's text only exists in the reverse direction. If that can't be decided, `pull` leaves `inverseLabel` out with a warning and `push` leaves it alone.
- **Self pairs** (`contacts` → `contacts`) work differently: both directions are in one list, and a paired label (the label at typeId T, its reverse text at T+1) can't be told apart from two symmetric labels created one after the other (confirmed live; no API version returns the pairing). There the local bundle decides: a label is treated as paired when the bundle gives it an `inverseLabel` and the type at T+1 isn't listed in the bundle as a label of its own. A pull without a local file lists every self-pair label separately; add the `inverseLabel` by hand once and later pulls, diffs and pushes keep it. Tested live: create, change the `inverseLabel`, and delete (deleting the label also removes its reverse text).

### `associations diff <file>` / `--all`

```bash
hubspot-cli associations diff hubspot/associations/contacts-companies.json
```

Example output:

```text
contacts-companies.json vs remote (env: production)

  + label: Gatekeeper
  ~ label "Primary Contact Person": inverseLabel "Contact" -> "Account with Primary Contact"
  ~ limits: {"category":"USER_DEFINED","maxToObjectIds":1} -> {"category":"USER_DEFINED","maxToObjectIds":2}
```

### The unlabeled association type: never remove it

Every custom-object association that carries a custom label also carries a second, **unlabeled** type (`category: USER_DEFINED`, `label: null`) on every record pair. HubSpot adds it itself, it can't be opted out of, and it isn't leftover data ([issue #33](https://github.com/rverheijen/hubspot-cli/issues/33), confirmed live on sandbox and production):

- Creating an association with only a custom label still gets the unlabeled type attached.
- Removing only the unlabeled type from a record pair (`POST /crm/v4/associations/{from}/{to}/batch/labels/archive`, which is what `hubspot associations batch-delete-labels` calls) deletes the **entire** association, custom labels included.

How hubspot-cli handles it:

- `associations pull`/`diff` leave it out of `labels[]`, so it never shows up as drift. It can still be targeted by `limits.label: null` (see above), and it's what `associationSpec: { "label": null }` points at in a sync or rollup property.
- The native `associations batch-delete-labels` and `associations labels-delete` commands, which hubspot-cli otherwise passes straight through, are checked first: if a `labelId`/`--label-id` is the unlabeled type of that pair, the command is refused with an explanation. To remove only a custom label, use that label's typeId; to remove an association completely, use `batch-delete`. `--force` skips the check.

---

## Property validation commands

Property-level validation rules (regex/format/length constraints enforced on data entry) live in a separate, newer API entirely (`/crm/property-validations/2026-03/...`), not the standard property-read endpoints — confirmed live, `GET /crm/v3/properties/{type}/{name}` and the legacy `/properties/v2/.../named/{name}` both omit validation rules completely, and the official hubspot CLI has no flag or subcommand for them at all (see issue #15). These commands wrap that API directly with raw `fetch` calls, same pattern as `objects push`'s raw-API property updates and `associations push`'s limits handling.

`--type` accepts a standard object's plain name directly (confirmed live, e.g. `companies`) — a custom object needs its numeric `objectTypeId` instead (confirmed live, a custom object's plain name is rejected outright with `"Unable to infer object type from: <name>"`); either form is resolved automatically from `objects types` if you pass a name, numeric IDs are passed through unchanged.

There's no delete — confirmed live, `DELETE` on a rule's URL returns `405 Method Not Allowed`. Removing a rule for real isn't something this API supports.

A validation rule on an archived property isn't cleared by archiving it — confirmed live, `properties validations list` continued showing a rule for a property that had already been archived via `properties delete`. Worth knowing if a property gets archived and recreated under the same name later.

### `properties validations list --type <object> [--name <property>]`

Without `--name`, lists every property on the object that has at least one rule. With `--name`, lists just that property's rules (an empty array if it has none — confirmed live this is a normal `200`, not a `404`).

```bash
hubspot-cli properties validations list --type companies
hubspot-cli properties validations list --type companies --name vat_number
```

### `properties validations get --type <object> --name <property> --rule-type <TYPE>`

Shows one rule. Exits non-zero with a plain message (not a stack trace) if that rule type isn't set on the property — confirmed live this case is a `404` with an HTML body, not JSON, so it's treated as "not set" rather than surfaced as a raw fetch error.

```bash
hubspot-cli properties validations get --type companies --name vat_number --rule-type REGEX
```

### `properties validations set --type <object> --name <property> --rule-type <TYPE> --args <v> [--args <v> ...]`

Creates or replaces one rule (confirmed live: `204 No Content` on success, same call either way — there's no separate create vs. update). For `REGEX`, the real response shape is `[pattern, short error message, longer multi-line guidance text]` — confirmed live this is 3 arguments, not the 2 (pattern + one message) HubSpot's own docs example shows.

```bash
hubspot-cli properties validations set --type companies --name vat_number --rule-type REGEX \
  --args '^(?:AE|AT|...)(?:[0-9A-Z]{2,20})$' \
  --args 'Starts with a country code followed by 2-20 alphanumeric characters.'
```

Not yet folded into `objects pull`/`diff`/`push` bundles — a bundle can still silently drift from what's actually enforced on the portal with no way for `objects diff` to catch it. Worth a follow-up if validation rules turn out to matter for more than one or two properties at a time.

---

## View commands

> **Planned, not implemented yet.** No code exists behind this section either — see the Pipeline commands note above.

`hubspot/views/<type>/<slug>.json` holds one saved CRM view's columns, filters, and sort.

### `views pull --type <type>` / `--all`

```bash
hubspot-cli views pull --type deals
hubspot-cli views pull --all --env sandbox
```

### `views push <file>`

```bash
hubspot-cli views push hubspot/views/deals/all_open_deals.json
```

`views update` only touches columns (add/remove/reorder) — filters and sort are preserved from whatever currently exists remotely, matching the underlying `hubspot views update` behavior. There's no confirm handshake for view updates (not gated the same way as the destructive resources above), but `views delete` is.

### `views diff <file>` / `--all`

```bash
hubspot-cli views diff hubspot/views/deals/all_open_deals.json
```

---

## Workflow commands

> **Planned, not implemented yet.** No code exists behind this section either — see the Pipeline commands note above.

`hubspot/workflows/<slug>.json` holds one v4 flow. `hubspot workflows list` only returns v4 flows — classic v3 contact-based workflows aren't covered by `hubspot` and aren't pulled by this wrapper either.

### `workflows pull <id>` / `--all`

```bash
hubspot-cli workflows pull 12345678
hubspot-cli workflows pull --all --env sandbox
```

### `workflows push <file>`

```bash
hubspot-cli workflows push hubspot/workflows/lead_routing.json --env production
```

`workflows update` is a **full replace** requiring the latest `revisionId` — `push` fetches the current remote state first to get it, strips the read-only fields (`createdAt`, `updatedAt`, `dataSources`) the API rejects on write, then runs the confirm handshake. Requires `HUBSPOT_ACCESS_TOKEN`; OAuth user tokens aren't accepted by this endpoint at all.

### `workflows diff <file>` / `--all`

```bash
hubspot-cli workflows diff hubspot/workflows/lead_routing.json
```

### `workflows activate <file|id>` / `workflows deactivate <file|id>`

Sugar over `workflows update` flipping `isEnabled`, resolving a local filename to its remote flow ID via the manifest first (or accepting a raw ID directly).

```bash
hubspot-cli workflows activate hubspot/workflows/lead_routing.json
hubspot-cli workflows deactivate hubspot/workflows/lead_routing.json --env sandbox
hubspot-cli workflows activate 12345678   # raw ID
```

---

## Deployment manifest

`.hubspot_cli/manifest.json` maps local filename → remote ID/objectTypeId, per environment, so `push` knows create-vs-update instead of duplicating on every run:

```json
{
  "sandbox": {
    "objects": { "equipment.json": "2-12345678" },
    "pipelines": { "deals/sales_pipeline.json": "default" }
  },
  "production": {
    "objects": { "equipment.json": "2-98765432" },
    "pipelines": { "deals/sales_pipeline.json": "55f2a1b0" }
  }
}
```

**Commit this file to git.** Association `typeId`s in particular are assigned per-portal, not stable across environments — confirmed by rotating a token mid-session and seeing the exact same conceptual label get a different `typeId` (see [issue #1](https://github.com/rverheijen/hubspot-cli/issues/1)) — so the manifest (and `associations push` resolving `typeId` live rather than trusting a value baked into the file) is what makes sandbox → production promotion actually portable.

---

## Working directory layout

```text
hubspot/
  objects/
    contacts.json
    equipment.json
  pipelines/
    deals/
      sales_pipeline.json
  associations/
    contacts-companies.json
  views/
    deals/
      all_open_deals.json
  workflows/
    lead_routing.json
```

`--dir` can nest these however you prefer (e.g. grouping object bundles by business domain) — the flat layout above is just the default.

---

## CI/CD with GitHub Actions

See [docs/github-actions.md](./docs/github-actions.md) for a full guide including:
- Recommended repo structure
- Setting up GitHub Secrets
- CI workflow (validate + diff on pull request)
- CD workflow (deploy on merge to main)
- Multi-portal deployment with GitHub Environments
- Promotion pipeline (sandbox → quality_assurance → production)
- Troubleshooting

---

## License

See [LICENSE.md](./LICENSE.md).
