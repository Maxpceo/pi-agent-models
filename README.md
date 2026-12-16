# pi-agent-models

[Русский](README.ru.md) · **In development — no installable release** · [Apache-2.0](LICENSE)

Compare models and Thinking levels for **each agent’s next Pi launch**.
The `/agent-models` list shows the source below each value. In this example,
only Thinking differs from the group for `architect`, and only the model for
`code-reviewer`. In narrow panes names move above the values.

```text
Agents · Next launch                                               ⚙ Tab Settings ▾
Search: …
◆ Differs from group
Agent                Model                           Thinking
▾ strong · 2         demo/alpha                      low
                     Project · Group: strong         Project · Group: strong
  › architect        demo/alpha                      high ◆
                     Project · Group: strong         Project · Role
    code-reviewer    demo/beta ◆                     low
                     Personal · Role                 Project · Group: strong
───────────────────────────────────────────────────────────────────────────────────
↑↓ Select · ← Collapse · Enter Agent · Esc Close
```

This is a development example, not an installer or a real launcher integration.
Only the isolated test harness registers the menu and supplies verified child
settings. It doesn't intercept launches or change the main chat or running agents.
Agent discovery is opt-in. No consumer checkout or credentials
are needed. The planned profile loader would expose the menu only in connected
projects. A compatible launcher adapter would still be required. There is no
installer or preset support in this checkout.

## Try it

From this checkout, using Node.js 24, npm, Git, Bash and Python 3 with a PTY:

```sh
npm ci
npm run test:launch
node dist/startup/bin.js preview < tests/fixtures/architect.json
node dist/startup/bin.js resolve-launch < tests/fixtures/architect.json
```

The last command **must fail** with `denied` and exit 1. The ordinary build
has no child verification source. Only the offline test supplies facts from
synthetic profiles. It runs Pi 1.10.0, checks the entire argument list and reads
`get_state` before any model request. The example sends `--model demo/alpha
--thinking high`. The Russian and English menu tests run at 38 and 83 columns.
Enter opens details, Esc returns and Esc again closes the menu. These versions describe the test
setup, not a support matrix. For the full checks, including Git hooks, follow
[Contributing](CONTRIBUTING.md). See [architecture and integration boundaries](CONTRIBUTING.md#architecture).

## Find project agents

Protocol 1 still accepts the original `project` and `catalog` together. To
look up roles from the child’s working directory, replace `project` with
`"discovery": true` and omit `catalog`. For example, with this frontmatter in
`.pi/agents/helper.md`:

```yaml
---
name: architect
description: Review a design
group: strong
---
```

Send this JSON to `preview` (replace `cwd` with an absolute project or
subdirectory path):

```json
{"protocolVersion":1,"discovery":true,"cwd":"/example/src","user":"demo","session":"sample","role":"architect","assignments":{}}
```

- The launch name is `architect`, not `helper`. Each `.md` needs a name and a
  description. `group` is optional. Assignments never add agents. An explicit
  `catalog` map replaces all discovered roles, even when empty.
- Discovery requires Git on PATH even outside a repository. Git must support
  `rev-parse --path-format=absolute` and `worktree list --porcelain -z` for
  worktrees. Missing or incompatible Git stops discovery; it does not switch
  to a non-Git project.
- Git worktrees share one project ID: SHA-256 of the canonical absolute Git
  common directory path in UTF-8. Roles come from the task worktree; the
  shared root must be the verified main worktree. Git errors or an uncertain
  main worktree stop discovery. The child keeps its original `cwd`.
  The task worktree must appear exactly once in Git's worktree list. A folder
  copied from a linked worktree is not a registered checkout.
  A linked checkout must point to its own record in Git's shared `worktrees`
  directory, not a copy of that record elsewhere.
- Only outside Git, the nearest `.pi/agents/` directory or `.pi/agent-models.json`
  file marks a project. Personal Pi directories do not count. If Git stops
  at a filesystem boundary, discovery stays on the searched side. Without markers,
  pass both `projectRoot` and `catalogDir` as absolute paths instead of a map.
  The root must contain the working directory and catalog. The canonical root
  is hashed instead of the Git directory.
- In the list, type to filter names, Ctrl+U to clear, ↑/↓ to select,
  Enter for details and Esc to return or close. Group counts retain the total;
  ◆ marks a difference only when both values are known, regardless of source.
  A group and an agent can have separate verification warnings. Ungrouped
  agents come last. No matches, no agents and a catalog read error are distinct.
  Fix malformed descriptions listed in the menu; valid ones remain available.
  On short panels the menu counts hidden notices and shortens long labels
  with an ellipsis without changing the selected launch name.
  Duplicate names are reported, never resolved by file order. Unknown or
  ambiguous names and discovery errors return `denied` without actions.

## Why a launch can be blocked

The core verifies the project root from the child’s absolute `cwd` on every
attempt, **even with a supplied catalog**. `project` is an identifier, not a
path. The original `project` + `catalog` form also requires Git on PATH. Outside
a repository it needs a project marker (`.pi/agents/` or `.pi/agent-models.json`)
in `cwd` or an ancestor. Without a marker, switch to discovery with `projectRoot`
and `catalogDir` as described above.

In linked worktrees, only the verified main worktree supplies the optional
`.pi/agent-models.rules.json`. For example:

```json
{"version":1,"deniedProviders":["other"],"deniedModels":["demo/beta"]}
```

All three fields are required. A provider ID is one segment. A full model ID
is a provider ID followed by `/` and one or more `/`-separated model segments.
Each segment must match `[A-Za-z0-9._-]+`; empty segments are invalid.
Provider IDs and full model IDs match exactly:
`other` blocks all its models, while `demo/beta` does not block `demo/beta-plus`.
The rules apply to inherited values too, not to Thinking levels. A missing file
means no restrictions only when absence can be verified. Invalid JSON, missing,
extra or repeated keys, wrong versions, unreadable files, broken links, targets
outside the shared root and special files block launches. Repair the file or
restore access, then retry. The core never writes rules or reuses a previous
permission. No migration is required.

A preview keeps known values and sources. Open details for the reason and fix.
Unverified trust, missing evidence for the actual Pi version, profile, target or
flags, and unknown or unavailable models stop the launch even without rules.
Restore access and retry, or explicitly choose another model. Choose one of the
listed Thinking levels if incompatible; there is no automatic downgrade.

The offline example covers new Pi 1.10.0 sessions without extensions, using
synthetic availability and exact `enabledModels` entries. For example,
`demo/beta:high` can yield `high` when inherited but `low` with an explicit
`--model demo/beta`. An automatic selection without a saved model is distinct
from replacing a missing saved model. RPC `get_state` is an independent check,
not the source of permission. The harness recognizes only the synthetic
`demo/extended` mapping for `max`. Other custom `thinkingLevelMap` data and
inexact model lists are refused rather than guessed. After Pi exits successfully,
the adapter simulates a failed first request for the observed model. It reports
the failure once without retry or fallback. This is not a request inside Pi;
no real provider is contacted. The example does not verify live credentials,
resumed sessions or atomicity between the check and Pi reading its settings.

## Menu language

From the agent list or an assignment card, press Tab to focus **Settings**,
Enter to open it and Enter on **Language / Язык**. Use ↑/↓ and Enter to
apply the mode immediately. Esc returns focus to Settings; Tab returns to
the list or card. This does not save the assignment draft.

- **Auto** (default) shows the detected language. The first nonempty value of
  `LC_ALL`, `LC_MESSAGES`, `LANG` determines the locale. Russian locales use
  Russian; English, unsupported or missing locales use English.
- **English** and **Русский** ignore the locale. The next menu opened in any
  project with this Pi profile uses the saved mode. Choose Auto to follow the
  environment again. Agent names, provider/model IDs and Thinking levels do
  not change.
- The profile file is `agent-models/settings.json` under Pi's `getAgentDir()`
  outside Git, e.g. `{"version":1,"language":"auto"}` (`auto`, `en` or `ru`).
  No migration is needed. A missing file means Auto. Repair an invalid file
  before retrying. Concurrent edits compare **modes**, not detected languages.
  If they differ, choose which to keep or press Esc to return to the draft.
  Replacements keep the previous valid version in `settings.json.bak`.
  Older builds ignore the language file; rolling back need not touch assignments.

## Personal settings

In the offline editor (with model choices and child verification supplied),
↑/↓ moves between agents and named group headings. Press Enter to edit
only the focused agent or the entire focused group, even when collapsed.
Use ← to collapse and → to expand. Search includes hidden agents and shows
matches / total. Clearing the search restores the previous expansion state.
In a single-agent preview, ↓ then Enter opens its named group (`g`).

The card opens on **Model**. Press Enter to open it, ↓ then Enter for
**Thinking**, or ↑ to reach the save scope. On long cards you may need to
press ↑ several times. Use ↑/↓ to move between controls and scroll long
sections. Enter acts on the focused control; choosing an
option or pressing Esc in a picker returns to that control. Changes appear
in an unsaved forecast below the current settings. Group forecasts include
members hidden by search. Letter shortcuts are optional.

- Choose **Model** (`m`) or **Thinking** (`t`), then ↑/↓ and Enter. Only supported
  levels are offered. Type part of a provider/model ID to filter, Ctrl+U to
  clear. Use ←/→ to scroll a name taller than the picker. `›` marks focus and
  `✓` the assignment. Esc returns without applying;
  the agent and model lists remember their filters and cursors independently.
  **Follow Pi** omits the flag even if the group sets it.
  **Remove override** resumes lookup; **Reset both** (`r`) removes both overrides.
- In a group, **Reset a member** (`u`) previews removing one member’s overrides
  in the selected scope. Use ←/→ to read a long preview. Enter applies it to
  the draft; Esc cancels just that step. Esc on the card discards
  the draft. Preview, navigation and cancellation never edit assignments.
  Reading a valid shared file does refresh its private copy (see below).
- Select **Save changes** and press Enter (or press `s`) to save for your profile in this project
  until reset. Fix incompatible pairs explicitly by changing the level or model. No downgrade
  is automatic. On failure you can keep editing the draft.
  Reopening the menu and every new launch read the file again, without restart.

In both **My settings** and **Project settings**, saves briefly wait for
other editors in the same project, including linked worktrees. Independent
changes and identical choices merge automatically. If two edits disagree
on one field, compare **Already saved** and **My draft**. Removing an
override is different from following Pi. Use ↑/↓ and Enter to keep a value
and retry the save, or Esc to keep editing the entire draft without writing.
If the names do not fit, use ←/→ to scroll through them together.
The question holds no lock. The editor rereads both files, asks again if
there is a new conflict and checks compatibility before writing.

Both protocol inputs locate `agent-models/projects/<id>.json` under the Pi
profile (`PI_CODING_AGENT_DIR`, normally `~/.pi/agent`) using `cwd`, not the
supplied project label. A different profile, independent clone or moved Git
common directory does not inherit the file. The old file is not moved.
The UTF-8 JSON has exactly these three keys, with sparse pairs, for example:

```json
{"version":1,"roles":{"architect":{"thinking":"off"}},"groups":{"strong":{"model":"pi"}}}
```

Only an absent file uses `assignments.personal`. The first save carries over
untouched explicit assignments. Thereafter the file replaces that entire layer,
even when both maps are empty. A preview `draft` still replaces all layers for
`proposed` only. Unreadable or invalid data, including hidden entries, prevents
personal saves and dependent launches; a session supplying both fields does not
need this layer. There is no automatic recovery.

Keep the profile and `~/.pi/agent-models-locks/` outside Git. Saves on a local
filesystem recheck changes under a project lock, preserve the previous valid
bytes in `<id>.json.bak` before replacement, and rename a complete file.
If confirmation is lost, retry from the card to recheck disk first. To roll
back, stop all editors, keep the current file separately and restore the checked
backup for the same project and profile. To return to input-only behavior, move
the file aside instead; old input overrides will apply again.

## Shared project settings

In a card, open the current scope with Enter (or `p`), select **Project settings** with ↑/↓
and press Enter. The check mark identifies the current scope. With unsaved
edits, Enter or Esc keeps the draft; only **Discard changes and switch**
drops it. Switching never transfers assignments. Edit or remove individual
fields as above, or use `u` for a group member in the selected scope.
If the warning and selection do not fit, enlarge the panel before discarding.

A project rule can block a new shared model even when a personal override
hides it. Compatibility is checked for your own effective model and Thinking.
Compare the assignment with **After saving**, including exceptions. Personal
settings still win: remove the corresponding field under **My settings** for
the role or group shown as the source. Choose **Save changes** (`s`) to review
the path, audience and forecast. Scroll with ↑/↓ until the confirmation appears.
If the full path and Git notice do not fit, enlarge the panel. Esc returns to
editing; a separate Enter confirms the shared write.

Only `.pi/agent-models.json` in the verified **main worktree** changes, even
from a linked checkout or subdirectory. Outside Git it belongs to the project
root described above. All worktrees read this same file on each new attempt.
In a Git project, check the main checkout for changes. Commit and publish
the file to share it. Saving never stages files, changes branches,
writes rules or edits the copy in another checkout.

Both protocol 1 inputs use the same strict UTF-8 v1 format as personal settings.
Only a missing file uses `assignments.project`; the first save imports that
layer, including untouched assignments. An empty role and group map replaces
it. An old `{}` marker is not a settings file: convert it to the v1 format
above with both maps, or use `.pi/agents/` as the marker and move it aside.
Invalid or unreadable data prevents shared saves and launches needing either
unknown field. Repair the reported file, not a linked checkout's version.

Even viewing valid assignments refreshes `agent-models/shared/<id>.json` in
the Pi profile. This private copy excludes rules and is never applied
automatically. A copy failure is reported in the menu without invalidating a
verified original. Keep this directory private (0700), outside Git and on
the destination filesystem. Saves check directory and existing file access
separately, then install a verified file by atomic rename under the project
lock. Git and external editors do not take this lock; avoid editing the file
during a save. No safe staging location or rename means no overwrite. Correct the
problem and retry the draft. To roll back, stop editing and restore a known
good project version in the main checkout, or move the file aside to resume
input-based assignments. Keep a project marker for non-Git discovery.

## Protocol 1

The ESM package exports asynchronous `preview(input)` and `resolveLaunch(input)`.
The corresponding `pi-agent-models preview` and `pi-agent-models resolve-launch`
commands read one JSON document from stdin. The commands above run the local
binary without installing it. See the [complete input](tests/fixtures/architect.json),
[TypeScript example](tests/launch.test.ts) and [Bash adapter](tests/launch.sh).

- For the original explicit input, supply `protocolVersion: 1`, string identifiers `project`, `user`, `session`,
  the child `cwd`, one `role`, a `catalog` mapping launch names to group names
  or `null`, and `assignments`. No secrets. Only preview accepts `draft`, a
  complete proposed replacement for `assignments`.
- Each field looks in `session`, `personal`, then `project`; within each scope,
  `roles` precede `groups`. Missing fields continue independently. `"pi"` stops
  lookup and omits the flag; no assignment also omits it. `"off"` sends a real
  Thinking level. Use `provider/model` identifiers.
- Each response has `protocolVersion`, `packageVersion`, `kind` and `role`.
  Fields have `value` (`null` if unknown), `source` (`role`, `group`, `role-pi`,
  `group-pi` or `unset`), `scope` (`null` if unset) and `preset: null`.
  `preview` describes `current` and optional `proposed` (`null` without draft).
  A blocked description or `denied` response explains `reason` and `fix`.
- Only `allowed` provides a verified pair and `actions` for both fields:
  `{"action":"omit"}` or `{"action":"send","value":"…"}`. Resolve anew for
  every attempt. Never use a preview to launch. Require exit 0, one unambiguous
  JSON response, compatible versions (example: protocol 1 and package 0.1.0),
  and a complete `allowed`. Diagnostics go to stderr. On failure stop, check the
  input and package, and never substitute another model.

## Help

Ask questions, report bugs or suggest changes in [Issues](https://github.com/Maxpceo/pi-agent-models/issues)
in English or Russian. For vulnerabilities use [private reporting](SECURITY.md),
not Issues. See the [code of conduct](CODE_OF_CONDUCT.md) and [changelog](CHANGELOG.md).
