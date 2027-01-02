# Paged validation and hosted tree transfer

Status: design, 2026-12-14. Part of v7 stable.

## Why

The "one design, two languages" feedback met three limits on a hosted
instance, all with a large tree (about 1,950 specs):

| Limit | Effect |
| --- | --- |
| `sdd_validate_tree` answers every finding at once | 68 kB on wairon's own tree, 148 kB on the feedback's: over an agent's tool-result limit, so the agent reads a saved file |
| `sdd_host_export_tree` and `sdd_host_import_tree` carry the archive as base64 inside the tool call | a 400 kB archive cannot be sent by an agent, and an export that large cannot be read back |
| A hosted import keeps the archive's project id | the Rust project imported from the C# export kept the C# id; a hosted project id cannot be renamed |

The human's CLI already moves a tree (`wairon remote push` / `pull`), so the
gap is the agent's. An agent cannot run curl with its bearer either: the
bearer sits in the MCP client's configuration, which the agent does not see.

Decided with the maintainer (2026-12-14):

* Validation answers counts plus the first page of findings by default.
* A large archive moves through a short-lived, single-use link the tool hands
  out; the server never fetches a URL a caller names.
* A hosted import always takes the hosted record's id.

## 1. Paged validation

`sdd_validate_tree` runs the same gate as before. What changes is how much of
the answer it sends.

New inputs:

| Input | Meaning |
| --- | --- |
| `codes` | Only findings with one of these codes |
| `severity` | Only findings of this severity (`error`, `warning`, `notice`) |
| `spec` | Only findings about this spec id |
| `limit` | Findings per page, 1 to 500; default 25 |
| `cursor` | The `nextCursor` of the page before |
| `all` | Every matching finding, unpaged; refused together with `limit` or `cursor` |

The answer keeps `valid`, `validatorVersion`, `hint` and `projects`, which
always describe the whole run. It adds:

* `totals`: the whole run's error, warning and notice counts.
* `byCode`: one entry per code and severity in the whole run, with its count,
  so an agent sees the shape of the run without reading a finding.
* `page`: how many findings matched the filters, the offset of this page, how
  many it returns, and `nextCursor` while more remain.

`errors`, `warnings` and `notices` hold only the page's findings. The page is
taken from one ordered list: errors, then warnings, then notices, each in the
order the run reports them.

A cursor is opaque. It holds the offset, a digest of the filters, and a digest
of the matched list. A cursor is refused when the filters differ from the ones
that made it, or when the matched findings changed since (the tree or the code
moved between two calls); the refusal says to ask again without a cursor.

Every page reruns the gate. The filters exist so an agent narrows the run
instead of reading many pages.

`all: true` is for callers that read the lists as the whole run: the web Specs
editor, the dev page, the legacy page the web portal serves, the static demo
builder and `wairon remote validate`. Each passes it.

### Rejected

* **Summary only, findings on request.** Two calls for the common case of a
  few findings.
* **Full answer by default, paging opt-in.** Every agent on a large tree still
  overflows first and learns the option second.
* **Cache the run between pages.** A cache keyed on the tree and code state is
  real work and a staleness risk; the filters make reruns rare. Measure first.

## 2. Hosted tree transfer by link

A link is a capability: a 256-bit random token in a path. It serves one
operation on one hosted project, once, within 15 minutes. The token is never
stored, only its SHA-256 digest.

### Export

`sdd_host_export_tree` gains `delivery`: `inline`, `link`, or unset.

* `inline`: as today, the archive as base64 in the answer.
* `link`: the archive is built now and kept; the answer carries the archive's
  details (roots, file count, state id, file name) and a download link instead
  of the bytes.
* unset: `inline` when the base64 archive is at most 32 KiB, `link` above it.
  The answer says which it chose and why. An agent's tool result was
  measured refusing answers of 68 kB and 80 kB, so the limit stays well below.
  `wairon remote pull` asks for `inline`: the CLI is bounded by the body cap,
  not by a tool result.

The kept archive is exactly the tree the answer describes: the link does not
rebuild it later. `GET /transfer/<token>` answers the archive bytes and
removes the link and the kept archive.

### Import

`sdd_host_import_tree` keeps `archiveBase64`. Without it, the tool hands out
an upload link instead of importing: its path, method `PUT`, the content type,
the size limit, the expiry, and a curl line to run with the archive file.

`PUT /transfer/<token>` with the archive as the raw body imports it and
answers the import result, the same answer the tool gives for an inline
import. `replaceExisting` is decided when the link is handed out. The `/transfer` route bypasses the data plane's per-call audit, so a
successful upload records its own `project.tree_imported` event and a download
its own `project.tree_downloaded` event.

### Stage versions

The same links move one released version of a stage: a stage version file,
the version's record and its design archive as YAML (see
[stages-and-versioning.md](stages-and-versioning.md) §3.5).

`sdd_host_stage_export` takes the stage, the number and `delivery`, with the
same three choices and the same 32 KiB limit as the tree export. The answer
names the stage, the number, the version's release key, the file name
(`<project>.<stage>.<number>.yaml`), the delivery and why. A download link is
redeemed on the same `GET /transfer/<token>` route; it answers the file as
`application/yaml` instead of `application/zip`, and records
`stage.version_downloaded` instead of `project.tree_downloaded`.

`sdd_host_stage_import` takes the file as `bundleBase64`. Without it the tool
hands out an upload link on a route of its own, `PUT /transfer/stage/<token>`
(content type `application/yaml`, the same body cap). The PUT puts the
version back into the project's stage store, holding the project's tree write
lock, and answers the version's record. A refusal of the import itself (no
stage version file, another project's, a version the stage never released)
answers 400. A tree upload token is no stage upload token, and the reverse: on
the other route it is not found, and it stays usable on its own. Each import,
inline or by link, records a security-level `stage.imported` event naming the
stage and the number.

### Authority

The tool call is authorized as today: `project:read` to export,
`project:admin` to import, `approval:decide` to keep approval records. A stage
version needs `project:read` to export and `stage:promote` to import, resolved
yes (`approval` is refused: an import runs no approval request), both when the
upload link is handed out and when it is redeemed.

At redemption the link's holder is not asked for a credential, but the
authority is checked again: the subject that asked for the link is resolved
as a bearer token's owner is (its current user record, or a service
principal's assignments), and the same permissions are evaluated now. A
subject that left, or lost the permission, gets a refusal. A revoked bearer
token alone does not stop a link inside its 15 minutes.

The redemption is refused, and the link removed, when the project no longer
exists.

### Where state lives

A new Store keeps the open links: token digest, operation, project id, the
asking subject (and an API key's project narrowing), the options decided at
issue, the expiry, and the kept download's file (a tree archive, or a stage
version file with its media type). Redemption removes the
record first, so a link never runs twice, also when two requests race.
Expired links and their files are pruned whenever a link is issued or
redeemed.

### Rejected

* **The server fetches a URL** (the feedback's literal ask). It turns the
  server into a client of any address a caller names, and a private host needs
  credentials the server does not hold. The upload link covers "from a file".
* **Point agents at `wairon remote push`.** The agent would need a stored
  login and the CLI; the hosted door would still fail for large trees.
* **A signed token with no state** (like the diagram view token). It cannot be
  single-use, and the export would have to rebuild the archive later.

## 3. A hosted import takes the record's id

A hosted record's id is the project's identity on the instance. Every hosted
import (the tool, the upload link, the web import, the admin API) sets the
imported root's project id to the record's id when they differ:

* the staged root's effective id is its declared id, else the one its name
  defaults to; when it already equals the record's id nothing is written and
  its approval stands;
* otherwise `.wai/project.yaml` gets the record's id as its declared id; the
  old id is not kept in `previousIds`, because nothing on the instance ever
  answered to it;
* an archive whose top root has no `.wai/project.yaml` is refused: it is no
  project tree to give an id;
* the staged root's approval record is left out, because it approved the
  design under the other id;
* the result names `renamedFrom`.

Members inside the archive keep their own ids.

`wairon remote pull` into a folder that already holds a project keeps that
project's own id the same way: the hosted copy's different id is replaced,
its top-root approval left out, and the pull names `renamedFrom`. So a push
and a later pull never rename the local project. A pull into an empty folder
keeps the archive's id.

## Known limits

* Every validation page reruns the gate.
* A link's authority follows the subject, not the bearer it was issued under.
* The upload body has the data plane's 8 MB cap.
* A refused redemption uses up the link without an audit event; only a
  successful download or import is audited.
* The token sits in the URL path, so a reverse proxy's access log records it;
  anyone reading that log within 15 minutes could redeem an unused link.
