# pi-agent-models

[Русский](README.ru.md) · **In development — no installable release** · [Apache-2.0](LICENSE)

Compare models and Thinking levels for **each agent’s next Pi launch**.
In `/agent-models`, only Thinking differs from the group for `architect`,
and only the model for `code-reviewer`. ◆ compares values, not sources.
At 66 columns or more each source appears below its value. At 38–65 columns
both sources for the selected row stay at the bottom. PgUp/PgDn scroll
details without moving the selection. Below **38×16** in either dimension
the menu shows “Enlarge window” and ignores keys. Resize to resume.

```text
Agent models                                                Tab Sections
[ Agents 2 ]    Presets
⌕ Find an agent                                                        /
────────────────────────────────────────────────────────────────────────
Next launch · sources are shown below each value
  Groups and agents        Model                   Thinking
  ▾ strong · 2 agents      demo/alpha              low
                           Project · strong        Project · strong
›   architect              demo/alpha              high ◆
                           Project · strong        Project
    code-reviewer          demo/beta ◆             low
                           My settings             Project · strong
◆ Differs from group
↑↓ Move  Enter Open  Esc Exit                                  ←→ Group
```

The profile loader runs in every Pi project, but opens the menu only in a
connected, trusted project. It does not intercept launches or change the main
chat or running agents. Launching requires a compatible adapter. Only the
isolated example supplies verified child settings. No consumer checkout or
credentials are needed to run it.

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
--thinking high`. The Russian and English menu tests run in regular and fullscreen
Pi at 38×16, 66×20, 83×27, 104×36 and 160×49.
Enter opens details, Esc returns and Esc again closes the menu. These versions describe the test
setup, not a support matrix. For the full checks, including Git hooks, follow
[Contributing](CONTRIBUTING.md). See [architecture and integration boundaries](CONTRIBUTING.md#architecture).

## Rehearse the Git package

The `v0.1.0` candidate targets Pi 1.10.0 and Node.js 24 on macOS and Linux.
Verification is pending. The release is not published.

From a clean full clone of a trusted revision, after `npm ci`, use the tools
in [Contributing](CONTRIBUTING.md), including Gitleaks 8.30.1:

```sh
npm run rehearse:release
```

This runs both README examples with real Pi in disposable projects. It uses
the Git files and a fresh build, not your local `dist` or Pi profile. For a
candidate, the build must match the `dist` committed to Git. With `Unreleased`
and no tracked build it tests a **local fixture only**, not an installable commit.
It prints an unpublished draft or verifies an existing local tag. It never
publishes a release or establishes a support range.
Local rehearsal environment: Pi 1.10.0, Node.js 24.24.0, macOS 26.7.4 arm64.

The [terminal test](tests/install-terminal.py) sends the keys automatically.
For the role below, the project supplies `demo/alpha` from `strong` and
`high` from `architect`. In the [test adapter](tests/extension.mjs) the test
types `arch`, presses Enter twice, types `beta` and presses Enter. Under
**My settings** it sends `s`, Enter and checks the next launch forecast
before confirming with Enter. The test child runs `demo/beta` with `high`.
The test reopens the role, sends `r`, `s`, Enter and checks the forecast
before confirming the reset. Both forecast and child return to `demo/alpha`
and `high`. No keyboard input is needed.
The ordinary installed menu is read-only without child verification; the
example supplies synthetic settings only in its isolated editor and launchers.

## Test a local Git release

No public release exists yet. Run `npm test -- tests/installation.test.ts` to
try the [isolated installation](tests/installation.test.ts). It creates local
Git tags with compiled entries and redirects Git to that fixture. It uses a
temporary Pi profile, not yours. Do not point the installer at a live project.

In that fixture, `RELEASE` is the absolute path to the verified tag checkout
with `dist` already included. With Pi on PATH and persistent trust in the
main worktree, the test runs **one command at the project root**:

```sh
node "$RELEASE/dist/startup/install.js"
```

The test answers `yes` to pin the Git package in `.pi/settings.json` and add a loader
under `extensions/agent-models` in the Pi profile. Any other answer cancels
before Pi starts. This creates no assignments or rules. The profile contains
no fallback core. The project package supplies the menu, ESM export and bin.

The test starts `pi` normally and opens `/agent-models` from roots and subdirectories.
Linked worktrees need persistent trust too and the same declaration as the
main worktree. The loader checks active and saved trust, the project package
path, local Git tag, checkout and version. If verification fails, check those
before retrying. These local checks do not authenticate a publisher.
Without standard markers outside Git, a trusted adapter must provide the same
absolute project root and role directory before opening and launching; see
the [example](tests/installation.test.ts). A pin alone is not a root marker.

### Update just one test project

In the fixture, both projects keep `v0.1.0` when `v0.2.0` appears. Check
the current version in the `/agent-models` command description and confirm
with `pi list` that the package is project-local, not also a user package.
In the selected main worktree, change only `@v0.1.0` to `@v0.2.0` in
`.pi/settings.json`. From that root, run the targeted update with Pi online
against the local Git fixture. The command keeps the exact tag locally for
verification. Pi 1.10.0 can otherwise fetch it only into `FETCH_HEAD`.

```sh
GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.fetch \
GIT_CONFIG_VALUE_0=refs/tags/v0.2.0:refs/tags/v0.2.0 \
pi update git:github.com/Maxpceo/pi-agent-models@v0.2.0
```

Restart Pi and the adapter. An offline update can exit zero and leave the
old code installed. Check for one menu command with the new version, the
previous selection, matching API and CLI versions and an actual test launch.
After a confirmed edit, reopen and compare personal and shared assignments,
presets and the persistent choice. Check the other project still runs its
original version with unchanged settings before committing the pin.

In a fresh trusted linked worktree without a local package, offline starts
from the root and subdirectory used the verified main worktree package.
Without it the fixture had no menu and launched no child.

To remove the shared loader, close Pi and move just `extensions/agent-models`
out of the Pi profile. This removes the menu for **all** projects in that
profile. It leaves project packages, pins and saved settings in place.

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
outside the shared root and special files pause all integrated launches and
retries in every project session. Esc does not bypass this check.

Repair the file or restore access outside the menu, then press Enter on
**Retry reading the file**. If assignments also failed, their retry appears
first. Use ↓ to reach the rules warning. The menu refreshes the list without
launching anything, writing rules or restarting Pi. **Rules loaded** includes
valid files with empty lists; **No rules file** means absence was confirmed.
Availability and Thinking compatibility still apply. The next launch checks
the file again. No migration is required.

The warning above the agent list counts all affected launches, even when you
search or collapse a group. Use PgUp/PgDn for details. Open an agent to see
what is blocked now and what would change after saving. Locked choices stay
in search results but Enter cannot apply them, even under a stronger override.
Replace just the model to keep inherited Thinking, or leave the assignment in
place. Removing the rule externally lets the next attempt check it again.

A preview keeps known values and sources. Open details for the reason and fix.
**Pi default** means the field follows Pi even if the value is unknown.
If a settings read error hides the source, the list shows **Unknown** for
that source and keeps the other field’s confirmed source.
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
`demo/extended` mapping for `max` and `demo/advanced` for `xhigh`. Other
custom `thinkingLevelMap` data and
inexact model lists are refused rather than guessed. After Pi exits successfully,
the adapter simulates a failed first request for the observed model. It reports
the failure once without retry or fallback. This is not a request inside Pi;
no real provider is contacted. The example does not verify live credentials,
resumed child launches or atomicity between the check and Pi reading its settings.

## Menu language

From Agents or Presets, press Tab for **Sections · Settings**, then use ↓
and Enter on **Language / Язык**. If the rules check failed, **Recheck project
rules** is the last action, just below the language setting. It rereads both
personal and shared assignments as well as the rules.
From an agent, group or **One model for all** card, press Tab, Enter. Choose a mode
with ↑/↓ and review the current → future mode and profile scope. Enter applies it
immediately, without another dialog. Esc backs out one level. Changing language
never saves the assignment draft. Tab leaves a model or Thinking picker alone.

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
  before retrying. If another project changes this file, the menu
  keeps your selection but refuses to overwrite the file, even for the same
  mode. Reopen the menu to read the new settings before choosing again.
  Replacements keep the previous valid version in `settings.json.bak`.
  Older builds ignore the language file; rolling back need not touch assignments.

## Personal settings

In the offline editor (with model choices and child verification supplied),
↑/↓ moves between agents and group headings. Press Enter to edit
only the focused agent or the entire focused group, even when collapsed.
Use ← to collapse and → to expand. Type a name or press `/` to search.
Search includes hidden agents and shows matches / total. Enter on
**Ungrouped** only toggles expansion. Esc clears
search and restores the previous expansion state. Esc at the unfiltered list
closes the menu. Use PgUp/PgDn to read clipped names, values and sources.
If the selection is off screen, Enter brings it back without opening it.
In a single-agent preview, ↓ then Enter opens its named group (`g`).

The card opens on **Model**. Press ↑ for the destination or ↓ for **Thinking**.
Use Home/End for the first/last action and Enter to open it. Throughout the
menu, ↑/↓ only move focus. Rows stay in place unless the panel needs to
scroll to show the selection and its context.
PgUp/PgDn scroll details without changing focus. The narrow list pins both
sources below the selected record; wide lists put sources under the values.

- Open **Model** (`m`) or **Thinking** (`t`). `›` marks focus. Enter on `✓`
  keeps the current choice. If unavailable, it is focused without a check
  mark; Enter there does nothing. Inheriting
  `high` differs from setting `high` explicitly. Type part of a provider/model
  ID to filter. Esc clears a search first, then backs out. Agent and model
  filters are independent. Prohibited choices show the reason and cannot
  replace the draft. Correct incompatible pairs explicitly; no automatic downgrade.
- **Reset and Pi defaults…** lets you remove overrides or **Follow Pi** (omit
  the flag). **Reset both** (`r`) removes both. In a group use ←/→ on a member
  to choose the field to edit separately. With a group draft, choose:
  **Stay and keep editing** (default, also Esc), **Discard changes and switch**,
  or **Save and switch**. The last option opens the group summary. Only a
  confirmed, successful save opens the member. On failure the draft stays
  in the group. Returning rereads the group and restores your filter and focus.
  **Remove individual settings** resets the indicated member in the draft;
  **Undo reset** restores it. **Reset a member** (`u`) previews removal
  in the selected scope; Enter applies it to the group draft. Repeat to undo.
- Compare **Now** and **After saving**. The arrows and `s` only move focus:
  **Back** does not leave the card until you press Enter. On **Save changes**,
  press Enter to review the summary without writing. PgUp/PgDn scroll the
  details. A single confirmation action has no ↑/↓ hint. Esc keeps the draft and
  returns to **Save changes** on the card, or to the selected group member
  if you used **Save and switch**. In details, Enter just brings the summary
  back. Press Enter on the complete, current summary to save.
  For example, change Thinking from inherited `high` to supported `max`, then
  press End, ↑, Enter, review the summary and press Enter again. My settings
  apply only to your profile in this project until reset. Esc on a draft card
  offers **Stay and keep editing** or **Discard and leave**. Discard requires the full
  warning and both choices to be visible. It does not write assignments.
  Reading a valid shared file refreshes its private copy (see below).

Forecasts for groups, presets and **One model for all** show changed
assignments first. You can still see warnings, exceptions and changes of
source even when the values stay the same. When the menu shows **Unchanged**
with F2, press F2 to show or hide unchanged details. This does not change
your selection or what gets saved.

Only one editor can be open per project, including linked worktrees and
subdirectories. A member card uses the same editor. If the editor is busy,
close it in the other session and press Enter to retry. Closing Pi also
releases the editor. Other projects stay independent. Launches read saved
settings, not the draft, and see a successful save without restarting Pi.

For **My settings** and **Shared project settings**, a separate short write lock
covers validation and replacement. If the target file has changed since the
card opened, saving stops and the draft stays in the selected scope. Even
unrelated changes and identical choices are not merged. Note the draft,
discard it and reopen the card to review the current file before editing
again. If only another source changes the forecast, review the new result
and confirm again. Incompatible pairs cannot be saved.

Both protocol inputs locate `agent-models/projects/<id>.json` under the Pi
profile (`PI_CODING_AGENT_DIR`, normally `~/.pi/agent`) using `cwd`, not the
supplied project label. A different profile, independent clone or moved Git
common directory does not inherit the file. The old file is not moved.
The UTF-8 v1 file has exactly three keys. Fields can be omitted from a pair:

```json
{"version":1,"roles":{"architect":{"thinking":"off"}},"groups":{"strong":{"model":"pi"}}}
```

Only an absent file uses `assignments.personal`. The first save of a personal
assignment or preset keeps both supplied personal maps, including untouched
roles and groups. It does not import session or project assignments into these
maps. Once present, the file replaces that entire layer, even when both maps
are empty. A preview `draft` still replaces all layers for
`proposed` only. Unreadable or invalid data, including hidden entries, prevents
personal saves and dependent launches; a session supplying both fields does not
need this layer. There is no automatic recovery.

For damaged personal settings, retry reading after a manual repair, or choose
**Restore from backup** when available. Check the date, selection and details
(PgDn). **Cancel** is selected by default. Use ↑/↓ to switch between
**Cancel** and **Restore from backup**. Confirm only if you want to replace
all personal settings for this project. A changed file or backup stops the
replacement. End Pi sessions using temporary named presets (including this
one if necessary), then reopen the menu to retry.
The backup is never used directly for launches. Project rules still apply.

Keep the profile and `~/.pi/agent-models-locks/` outside Git. Saves on a local
filesystem recheck changes under a project lock, preserve the previous valid
bytes in `<id>.json.bak` before replacement, and rename a complete file.
If a save reply is lost, the editor rechecks the published bytes. Retry
from the card if the result could not be read. The backup covers the whole
file. Replacing it with an older copy can lose presets and assignments.

## Personal presets

From the editable **Agents** list, press Tab → ↓ → Enter for **Presets**.
Linked worktrees share your library for this project and Pi profile.
Choose **Create preset**:

- **From current settings** captures each agent’s effective model and Thinking,
  including session choices. A Pi default stays linked to Pi; an explicit
  value stays fixed even if it matches Pi today.
- **From another preset** makes an independent copy. The original stays intact.
- **From scratch** starts with no group or agent assignments.

Press Enter on the name field, type a unique, nonblank name and press Enter.
For each group or agent you change, choose **Apply to draft**.
If **Save changes** is unavailable, the editor explains why and Enter does
nothing. Fill in a missing name. If the model doesn’t support the selected
Thinking level, change either setting.

On **Save changes**, press Enter to compare the draft with the next-launch
forecast. Esc returns to **Save changes** with the draft intact. Press Enter
on the complete summary to save the entire preset, even when filtered.
Back in the editor, Esc lets you discard the draft. After a write error, fix
the cause and retry the same draft. If verification was interrupted, choose
**Recheck**, then review the new summary before saving. Conflicting edits
are not merged.

Use **Edit** to change a saved preset. **More actions** offers **Rename**,
**Make a copy** and **Delete**. Saving does not activate a preset.

You can delete even the last or active preset. Check the name and next launch.
If selected permanently (even if paused or hidden) or temporarily here, confirm
once more. Each step starts on **Cancel**. Use ←/→ or ↑/↓ to select an action
and Enter to perform it. **Cancel** or Esc at either step leaves everything intact.
Other sessions may use the preset. On the next launch or retry they use the
remaining selection or ordinary assignments. Running agents are unaffected.

With protocol 2, the preset card lists the permanent and temporary choices
in that order, before **Edit** and **More actions**. Choose **Activate** for
all your project sessions or **Activate for this session only**. Check the
affected count and per-field sources (PgDn for details). Enter confirms the
visible summary; Esc cancels. After activation, focus stays on the same
card, on **Disable permanent preset** or **Disable temporary preset**.
You can disable each selection separately.

In the library, **Skip persistent presets this session** appears between
**Create preset** and the first card. It keeps your session assignments.
Resume uses the latest permanent selection. **Clear all session settings**
clears temporary assignments, selection and pause.

With protocol 2, open **Tab → One model for all**. Use **Save to** or
Tab → **Where to save** to choose the scope before editing. Switching scope
with unsaved changes asks whether to stay or discard them. Choose a model
and optional Thinking. With **Pi default**, the card shows the child’s
verified level if known. This does not pin the level. The card also
explains what happens when you turn the preset off.

Open **Save changes** to review the forecast before confirming. Counts and
per-agent details include filtered and collapsed rows. This replaces the
preset in that scope. Unspecified Thinking follows Pi unless a session assignment
overrides the permanent choice. In Agents, press Home then Enter to preview
turning it off. Esc cancels; Enter confirms. Disabling never restores the
replaced preset. Removing a temporary choice can reveal a permanent one.
If paused or temporarily overridden, remove the permanent choice in **Presets**.

A temporary preset replaces both fields, even session overrides. Otherwise
each session assignment takes priority over a permanent preset. Within a preset,
agent beats group; explicit Pi or an unassigned field uses Pi without a flag,
never an underlying assignment. Only future launches change.

Only the first confirmed preset save upgrades the personal file from v1 to v2,
adding `presets` and `permanent` alongside the saved assignments. Viewing the
library does not rewrite it. Later saves preserve all other assignments, presets and
the permanent selection. Protocol 1 is unchanged: if the file already has a
permanent selection, preview and launch return `denied` rather than ignoring it.
The menu shows the refusal. You can still edit ordinary assignments separately
from the preset forecast.

## This session only

Agent and group cards start in **My settings**, even if another source wins.
Open **Save to** (`p`) or Tab → **Where to save**. Choose **This session only**
with ↑/↓ and Enter. `✓` marks the current destination; `›` marks the cursor.
Switching does not copy or save values. Esc or reselecting `✓` keeps the draft.
If switching would lose edits, only **Discard changes and switch** proceeds.

Confirm **Save changes** to apply a model or Thinking to new launches in this
live Pi session, project and profile. Closing the menu keeps confirmed choices
in memory, not drafts. Session assignments are not written to files or chat
history. Reloading Pi, switching sessions, quitting or reopening a chat clears
them. A preset saved **From current settings** keeps a separate copy of the
choices. No migration is needed. The standalone CLI ignores
`PI_AGENT_MODELS_SESSION_OVERLAY` and does not share the menu's memory.

The [offline launcher test](tests/launch.sh) passes confirmed assignments for
the target agent and its group to the connected CLI. Version 2 also carries
the temporary choice and pause, even without assignments. Each attempt replaces
any inherited snapshot or omits it when there is no selection. A retry rereads
current settings and checks the actual child pair, even for omitted flags.
The child does not inherit these choices as its own session settings. If the
previous start is uncertain, rule out a duplicate before retrying.

Optional: after `npm run build`, run `python3 tests/session-cmux.py` from a
local cmux terminal with room for a split (tested on macOS, cmux 0.65.2).
It opens and closes temporary test panels in that workspace using a synthetic
profile, without provider calls. This tests transport, not a consumer integration.

A session group beats even a personal agent assignment. Within the session,
the agent's own field wins. To return to permanent settings, reopen the same
agent or group, select **This session only** and remove just that field under
**Reset and Pi defaults…**. Check **After saving**: the latest inherited value
and source apply, not a copy from when the session began. **Follow Pi** instead
stops inheritance for that field. If the forecast changes at confirmation,
review it again; a conflicting destination revision cannot be merged.

## Shared project settings

In a card, open the current scope with Enter (or `p`), select **Shared project settings** with ↑/↓
and press Enter. The check mark identifies the current scope. With unsaved
edits, Enter or Esc keeps the draft; only **Discard changes and switch**
drops it. Switching never transfers assignments. Edit or remove individual
fields as above, or use `u` for a group member in the selected scope.
If the warning and selection do not fit, enlarge the panel before discarding.

A project rule can block a new shared model even when a personal override
hides it. Compatibility is checked for your own effective model and Thinking.
Compare the assignment with **After saving**, including exceptions. Personal
settings still win: remove the corresponding field under **My settings** for
the role or group shown as the source. Focus **Save changes** (`s`) and press
Enter to review the path, audience and forecast. `→` marks a changed result
(including a source change), `=` an unchanged result. The filter does not
reduce the group.

Confirmation needs at least **38 columns × 16 rows** and a complete visible
summary. If the result, full group coverage or consequences cannot fit,
you cannot save. Enlarge the window or press Esc to revise the draft.
The panel stops growing at 124 columns including the border and 44 rows
of content. If the summary still omits any group members or exceptions
at that size, you cannot confirm the change.
PgUp/PgDn details are optional and cannot unlock saving. Enter there only
restores the summary; press Enter again after it appears. After a resize,
error or forecast change, wait for the updated summary. Esc returns to the
card. Esc there asks whether to discard a draft; choose **Stay and keep
editing** to edit. On failure check the reason, then retry. Reopen to verify
the result.

Only `.pi/agent-models.json` in the verified **main worktree** changes, even
from a linked checkout or subdirectory. Outside Git it belongs to the project
root described above. The summary shows **File to change:** and the path,
without a publication step. All worktrees read the same file on each new attempt.

Shared assignments are saved locally. To share them through Git, include
`.pi/agent-models.json` in a published commit. Teammates receive the settings
when they pull those changes. If Git ignores the new file (for example, because
of `/.pi/` in `.gitignore`), it stays local in a normal commit and push.
`.gitignore` does not affect a file Git already tracks. The extension never
publishes or stages files, changes branches, writes rules or edits the copy
in another checkout.

For both protocol 1 inputs, the shared file still requires the UTF-8 v1 format above.
Only a missing file uses `assignments.project`; the first save imports that
layer, including untouched assignments. An empty role and group map replaces
it. An old `{}` marker is not a settings file: convert it to the v1 format
above with both maps, or use `.pi/agents/` as the marker and move it aside.

If the file is unreadable, `/agent-models` shows the path, cause, line when
known and affected agents. A personal model alone is not enough if Thinking
still depends on the file. Launches with **both fields independent** of all
damaged files still go through the usual checks. Unverified project rules
pause every integrated launch and retry.

Repair the reported file manually or restore a known good version with Git
in the main worktree, not a linked checkout. Choose **Retry reading the file**
to see the current values and sources without restarting Pi. The menu won't
overwrite the damaged file or use the copy instead. Esc exits without lifting
the pause. Tab still opens settings from Agents and Presets; if rules could
not be checked, you can retry there too.

Even viewing valid assignments refreshes `agent-models/shared/<id>.json` in
the Pi profile. The same private copy survives closing Pi and serves all
linked worktrees. It contains only shared assignments, not rules or presets.
Damaged or superseded data does not replace it. If copying fails but the
original still checks out unchanged, the menu warns and you can continue.

Keep this directory private (0700), outside Git and on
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

- For preset-aware callers, use `protocolVersion: 2` for both preview and launch.
  The same operations return `activePreset` (null or kind and scope, plus id and
  name for a named preset) on each description or decision. Each field's
  `preset` is null, `named` or `forceAllModel`. A connected v2 overlay includes
  `project`, `assignments`, `temporary` (null or a selection) and `pause` alongside
  the version. Omit the variable for empty state. Never downgrade on mismatch.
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
  `group-pi`, `unset` or in v2 `forceAllModel`), `scope` (`null` if unset) and in v1 `preset: null`.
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
