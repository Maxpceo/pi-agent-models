# Changelog

## 0.1.0

- After turning **One model for all** on or off, switching languages on
  **Agents** now updates both the save confirmation and the next launch
  result without reopening the menu.

- Use ←/→ as well as ↑/↓ to select an action when deleting a preset.
  Each step still defaults to **Cancel** and requires Enter to proceed.

- Keep focus on the matching disable command after activating a named
  preset permanently or for this session. Show ↑/↓ for backup choices,
  not for a single confirmation action. Group and preset forecasts show
  changed assignments first. Press F2 to show or hide unchanged details;
  warnings, exceptions and source changes stay visible.

- Keep menu rows in place when ↑/↓ move focus. Scroll only as needed to
  show the selected item and its context. In the preset editor, focusing
  **Save changes** no longer opens the summary. Press Enter to review, then
  Enter to save or Esc to return to the draft. When saving is unavailable,
  the editor explains why and Enter does nothing.

- Show all three sections and explain how preset activation works. In
  **One model for all**, Tab opens language and scope settings. The card
  shows the scope first, marks only unsaved edits as a draft and asks
  before discarding them on a scope change. It shows the verified child
  Thinking level above **Pi default** when known and explains what
  happens when you turn the preset off. If a new model does not
  support an explicitly selected Thinking level, the card keeps the
  draft and lists supported levels. Correct the choice to open the
  forecast with **Save changes**. A conflicting edit requires reopening
  the card.

- Rehearse a Git package without publishing. Check a fresh build, scan the
  unpacked files and try both README examples, including a personal model
  change, reset and targeted update. Print a draft of included pull requests.

- Verify a targeted Pi update between local Git tags in one of two projects.
  Both READMEs show how to retain the tag for verification, check saved
  settings after an edit and remove the shared loader without deleting data.

- Test a prebuilt Git package with one opt-in installer. A profile loader
  checks Pi trust, project paths and the main worktree's pinned release
  before opening `/agent-models` from a root or subdirectory. A trusted
  adapter can supply explicit paths outside Git. No release is published.

- Show which agents need unreadable shared assignments, separately from
  personal settings and rules errors. Keep unverified Pi defaults distinct
  from available choices. Retry after manual repair without
  restarting Pi. Preserve the last verified local copy across linked
  worktrees and keep independent launches available under the usual checks.

- Restore damaged personal settings from a verified backup after explicit
  confirmation. Protect temporary preset references across sessions and allow
  a session-wide model with Pi Thinking to run independently of damaged
  personal settings when all launch checks pass.
- Distinguish missing project rules from a valid file with empty lists.
  A single warning explains why launches and retries are paused, even with
  no agents. Retry the read after repairing the file outside the menu, without
  restarting Pi. Linked worktrees identify the main worktree in repair
  instructions. Assignment errors remain separate, even when a known model
  is blocked and only Thinking depends on the broken file.
- Keep prohibited inherited models disabled even when Thinking is invalid.
  At 38×16, keep keyboard hints visible when session Pi defaults override
  one model for all and the project blocks Pi’s model.

- Show project restrictions for every affected agent, including hidden rows,
  and distinguish the current launch from a replacement draft. Model pickers
  and resets explain and disable restricted choices without changing
  saved settings. Keep inherited values, sources and verification errors
  visible, and explain when a group default blocks saving. Check Pi’s latest
  forecast before accepting a choice and list affected members when a group
  replacement becomes restricted.
- If another edit changes the target while confirming one model for all,
  keep the draft and ask the user to reopen instead of retrying the save.

- In protocol 2, preset cards now list permanent and temporary choices before
  Edit and More actions. The pause command now follows Create preset,
  before the first card. The English session commands now read “Skip
  persistent presets this session” and “Clear all session settings”.
- Choose one model for all agents in protocol 2. Preview the full catalog
  before replacing a permanent or temporary preset or turning the mode off.
- Activate personal presets across a project or for one session, pause and
  resume the permanent selection, or reset the session. Protocol 2 reports
  effective preset and field sources for preview and launch. Protocol 1
  refuses choices it cannot represent rather than ignoring them.
- Create, copy, edit and rename [personal presets](README.md#personal-presets)
  in the offline menu without activating them. The first confirmed preset save
  upgrades the personal file to v2 and keeps existing assignments, including
  supplied personal roles and groups when the file did not exist. Recheck
  interrupted verification without discarding the draft. The menu explains
  protocol 1 refusals for pre-existing permanent selections. Shared
  files and protocol 1 stay on v1.
- Delete personal presets without deactivating them first. Confirm again for
  permanent or local temporary selections. Other sessions refresh on next use.

- When project discovery fails in a live session, preview and launch refusals
  no longer show a stale model or Thinking level from the request.

- Isolate confirmed session assignments per launch in the offline Pi/Bash
  integration. Recheck the project, settings and child pair on retries and
  reject invalid snapshots before launch. The standalone CLI stays unchanged.

- Show the scroll range and PgUp/PgDn in light gray on the editor separator
  only. Highlight the warning about losing unsaved changes when switching
  scopes in amber.

- Add **This session only** to agent and group cards. Confirmed model and
  Thinking choices survive closing the menu, not reloads or session changes.
  Removing a temporary field previews its current replacement. Show which
  session override masks a permanent edit and recheck the forecast before saving.

- Group save summaries show where a member override is kept or removed,
  separately from the source of the next launch value. A personal override
  stays labeled personal even when a session assignment takes precedence.

- Pin both sources in a fixed-height block on narrow lists. Show group counts,
  separate differences and sources for the next launch. Filter folded groups
  without losing the previous list when returning from a card or language settings.
  Show unknown sources on settings read errors instead of assuming Pi defaults.
  Wrap source labels at word boundaries and show the next model and Thinking
  in the list after saving an agent.
  Below 38×16 the menu pauses and ignores all keys until resized.

- Ignore card shortcuts in the save summary and its details. Arrow keys no
  longer dismiss the summary, and `r` no longer resets the draft there.
- Use a centered, keyboard-driven assignment panel. Narrow lists pin both
  sources; wide lists align them under Model and Thinking. Tab opens sections
  or card settings. Home/End move focus and PgUp/PgDn scroll details.
- Show the current and proposed launch, destination, group impact and exceptions.
  Enter on ✓ preserves inheritance. Esc asks before discarding a draft.
- Keep the menu opaque and the selection visible during loading and resizing.
  Moving to **Back** or **Save changes** no longer replaces the card. Arrows
  and `s` only move focus. Enter opens the summary, a separate Enter confirms,
  and Esc returns to the draft.
- Require one visible summary for assignment and language writes. Details
  are optional and never unlock an incomplete summary. Resize, errors and
  changed forecasts require a fresh frame before confirmation.
- Show the actual shared file path. Only Git projects get the Git and
  publication notices.
- Keep one draft. Before editing a member, stay, discard the group changes
  or confirm a group save. Refresh the group on return. Preview member resets
  and undo them in the draft. Focus unavailable choices without a check mark.
  Show the scope explanation in narrow cards and pickers; put Pi defaults
  before inheritance in the field lists.
- Fix a false first-save conflict when a new profile has a symlinked parent.
- Navigate and fold groups, search agents and provider/model IDs independently
  and return to each cursor with the keyboard. The group editor now opens with
  Enter on its heading (or `g` in a single-agent preview), not →. Choose Auto,
  English or Русский from Settings without restarting Pi. The menu language
  is shared across projects in one profile, with conflict checks and atomic saves.

- Allow one editor per project across sessions and linked worktrees without
  blocking launches. Refuse stale assignment and language saves instead of
  merging or offering version choices. Keep drafts on failure and reread
  published settings after a lost response.

- Edit shared role and group assignments from any linked worktree. The menu
  previews the main checkout path and asks for confirmation. Both protocol 1
  inputs reread the same strict v1 file, refresh a private validated copy and
  refuse dependent launches on read errors. No automatic recovery or Git
  writes. See [format, marker migration and rollback](README.md#shared-project-settings).

- Edit and reset personal role and group assignments in the offline menu.
  Preview and launch now read the project file in the Pi profile for both
  protocol 1 inputs. Only absence uses supplied personal assignments; the
  assignment save imports them and the final reset clears those assignments.
  Saves recheck compatibility and concurrent edits, back up the previous valid
  version and replace it atomically. See [personal settings](README.md#personal-settings).

- Contributor checks now verify the local compiled example, installed Git
  hooks, README instructions, dependency changes and separate selection and
  restriction coverage. Compare first list render and launch resolution on
  matched builds. The launch protocol and selection behavior are unchanged.

- Recheck the child target, trust, model availability and Thinking support
  before each launch. Read optional `.pi/agent-models.rules.json` only from
  the verified shared root, including for supplied catalogs. Refuse uncertain
  or blocked launches without fallback and show recovery steps in English and
  Russian. Protocol 1 is unchanged; only the offline harness supplies proof.

- Reject copied worktree records outside Git's registry. A dangling default
  home link no longer blocks a supplied catalog outside Git with a separate
  profile. Preserve conflict, search and notice information on short panels.
  Backspace removes one displayed character, including joined emoji.

- Check linked worktree back-pointers and profile directories. Ignore an
  unused home link for explicit Git catalogs. Keep inherited Pi sources,
  filters, conflict indicators and notice counts visible on compact panels;
  replace control characters in displayed filenames.

- Added opt-in protocol 1 project discovery, verified Git worktree identity
  and a read-only searchable agent list with group previews in English and
  Russian. Duplicate launch names are refused. Existing explicit project and
  catalog requests and response shapes are unchanged.

- Refuse unregistered task worktrees, respect Git's filesystem boundary and
  keep supplied catalogs independent of unused personal directories. Correct
  marker error reporting and profile URL validation. Preserve active search,
  count hidden notices and shorten long labels in narrow agent lists.

- Added a read-only English and Russian next-launch example with independent
  model and Thinking sources, including explicit Pi inheritance and `off`.
- Added protocol 1 TypeScript and JSON CLI previews and launch decisions.
  The default build refuses launches without verification; only the offline
  example authorizes a synthetic child. No existing settings are migrated.
