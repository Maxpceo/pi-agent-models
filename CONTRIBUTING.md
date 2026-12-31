# Contributing to pi-agent-models

This [independent Pi extension](README.md) is in development, not released.
[Русский](README.ru.md) · [Apache-2.0](LICENSE) · [Changelog](CHANGELOG.md) ·
[Questions and proposals](https://github.com/Maxpceo/pi-agent-models/issues) ·
[Conduct](CODE_OF_CONDUCT.md) · [Report a vulnerability privately](SECURITY.md)

## Local secret checks

Start from a full clone. Use Git, Node.js 24 and [Gitleaks 8.30.1](https://github.com/gitleaks/gitleaks/releases/tag/v8.30.1).
On macOS, `brew install gitleaks` installs the current Homebrew version.
If it differs from the version below, install the pinned release instead.

Git does not enable repository hooks on clone. From the root of a trusted clone,
inspect `.githooks/` and check for existing hooks and a configured hooks path.
If you already use hooks, integrate the checks without replacing those hooks.
Otherwise run:

```sh
gitleaks version  # 8.30.1
git config --local core.hooksPath .githooks
.githooks/pre-commit
```

- Before commit, scan staged changes (not the working files) and the message.
- Before push, scan outgoing commits and their messages for each updated branch
  or tag. A new ref scans all reachable history. Annotated tag messages are
  checked too. Deletions send no new objects.
- If the scanner is missing, has another version, or the range cannot be
  checked, stop. Restore the required tools, fetch missing history if necessary,
  and retry the same operation. Use a full clone for pushes.
- On a finding, remove sensitive material from the index **and** any outgoing
  history before retrying. Do not paste secrets into a report. If a real secret
  was exposed, revoke or rotate it and notify the maintainer privately.
  Review binary files and archives separately. Local hooks do not protect
  other clones or replace server-side checks.

## Development checks

Choose local checks based on the entire change, including all commits to push:

- **Documentation or instructions only:** review the text and run only checks
  relevant to the changed material, such as link, heading or example checks.
  Do not run the full suite just for prose edits. For example, check links
  after renaming a heading. If README commands change, build and test the
  examples with `npm test -- tests/readme.test.ts` after `npm ci`.
- **Code, configuration that affects behavior, or mixed changes:** run the
  full suite before pushing. If the impact is unclear, use the full suite.

The [secret checks](#local-secret-checks) apply in both cases. This local
rule does not change required CI or release checks.

### Full suite

Run `npm test -- tests/installation.test.ts` after `npm ci` for a local
Git installation with a temporary Pi profile. The test packs the locked
YAML dependency offline, redirects the release URL to local Git and starts
Pi without extension flags. The launcher checks the installed public export
and bin with no evidence first. Positive cases use synthetic child facts
only through the installed wiring in the test adapter.
The same suite runs the targeted update from both READMEs in one clone,
checks the other clone’s release and child arguments, and reopens the
[recovery fixture](tests/fixtures/shared-recovery.json) after an edit.
It also tests cold offline worktrees and removal of the shared loader.

Use Node.js 24, npm, Git, Bash and Python 3 (with POSIX PTY support). From
the repository root with Gitleaks 8.30.1 on PATH, run:

```sh
npm ci && npm run check
npm run test:launch
```

The first line runs the same project checks as CI: public lockfile sources,
integrity and license metadata, README examples and links, Biome, strict TypeScript,
the module graph check, the declaration build, all tests and coverage. No Pi
profile, provider access or other repositories are required. The Pi agent and
TUI are pinned development dependencies; the published code must not bundle
these or the development tools. Review the dependency change list, including
license and source changes, even when the version number stays the same.

The second line repeats the [offline example](README.md). Expect the local
menu, compiled package export and declared bin to report the manifest version
and agree on `architect`: `demo/alpha` from project group `strong`, `high`
from the project role. Without child facts the public API refuses, the CLI
returns `denied` and exits 1, and Pi never starts. Only the synthetic adapters
supply facts. They check the complete child arguments and Pi state, including
inherited settings (omitted flags) and explicit `--thinking off`.
No global package, provider key or private tools are needed.

- `npm run lint`, `npm run typecheck`, `npm run boundaries`, `npm run build`
- `npm test -- tests/domain.test.ts` (substitute `application`, `contracts`,
  `storage`, `boundaries`, `hooks`, `readme` or `coverage` for a focused run);
  `npm run test:launch` for offline Pi and PTY.
- `npm test` builds and runs all tests. `npm run check` also reports line and
  branch coverage for selection and restrictions independently (and the combined
  domain), application, API/CLI, storage (95% lines / 90% branches) and infrastructure (including
  startup), UI and the project. Unloaded product files count. Separate process
  runs do not count as in-process coverage. CI compares with the base revision
  when it has a suite. For local comparison set `BASE_REVISION` to its commit
  and `BASE_COVERAGE` to its saved `coverage-summary.json` outside `coverage/`.
  Keep the matching `coverage-final.json` alongside it for function deltas.
  Set `BASE_BUILD` to that revision’s separately built checkout root to measure
  the same first list render and launch resolution five times on each build.
  Without a prior report or build, that measurement is the initial baseline.
  Explain coverage drops or add tests. Investigate sustained slowdowns and
  resolve or justify analysis warnings before merge.
- Run only one coverage-producing check per working copy.
  Use separate checkouts for concurrent coverage runs.

## Release rehearsal

From a clean full clone of a **trusted** revision, after `npm ci` and the
full suite, run `npm run rehearse:release`. Keep the public npm cache from
`npm ci`: the test copies only the locked YAML tarball into its temporary
cache after checking integrity. The separate `main` job runs only after
`check` succeeds. It checks out that SHA again without persisted credentials,
scans it, installs locked dependencies and builds anew. No PR artifacts,
publication permissions, real tags or GitHub Releases are used.

- The script unpacks regular text files from Git, checks the package and
  license metadata, scans the unpacked contents with Gitleaks and compares
  the Git build with clean compiler output. Review the file inventory,
  provenance, notices and any attachments manually too. Missing or failed
  checks block release. Never paste scanner findings or raw session logs.
- With `## Unreleased` and no tracked `dist`, only the disposable Git fixture
  gets the build. **This does not make the source commit installable.** A
  candidate needs the complete matching `dist` in the checked commit itself
  and a first changelog heading `## X.Y.Z` matching the manifest and lock.
  A build on a runner or attached to a release does not count.
  If the candidate's version tag already exists locally, it must resolve to
  that commit. The report then identifies the existing tag instead of a draft.
- Each README gets a fresh profile and project. The terminal test checks
  the next launch forecast before confirming the edit and reset. Both
  launch paths and Pi state are checked before and after each change. The
  update uses a synthetic `0.0.0` starting fixture and substitutes the
  manifest version for the README's example target. It reopens assignments
  and presets after a save and checks the neighboring clone.
- Review the unpublished PR list against merged changes since the previous
  stable tag (initial history for the first release). It uses the repository's
  squash subject suffix `(#number)`. Check the changelog for user impact,
  incompatibilities, limitations and update instructions.

Before any publication, separately verify a real fork's isolated CI, the
private reporting form as an external user, and server-side release protection.
The local Git role fixture does not establish GitHub permissions. Only repository
admins may create version tags through the manual release process, and only
after the owner explicitly approves the version and the verified commit.
While the protection rules are active, no one, including repository admins,
can move or delete protected tags.
Test installation and the main journey on every proposed Pi/Node/OS combination,
including minimum and current versions. Obtain explicit owner approval for
the exact checked commit and version. After publication, match the immutable
`vX.Y.Z` tag, package, changelog and GitHub Release to that commit. Repeat both
READMEs and the update on the distributed version before recommending a pin
and runnable example to either integration.

## Architecture

`startup` wires the three independent entry points (menu, ESM API and JSON
CLI) to the same application operations. Infrastructure finds the project,
reads the catalog and rules, and manages personal files. It does not choose a model.
The pure domain builds membership, selects model and Thinking separately and
assesses restrictions, availability and compatibility. It reconciles edits
field by field, including removal. Application operations load one snapshot
for display or launch and recheck all affected pairs under the project lock
on save. Only the editor gets a model list; launch still requires fresh evidence.
See [personal settings](README.md#personal-settings) for the format and rollback.

Use `npm test -- tests/{domain,application,contracts,storage}.test.ts` in Bash
for focused checks. Storage tests use temporary profiles and Node 24’s built-in
SQLite exclusive transaction as a local interprocess lock keyed by project ID.
Check interruption before and after each rename and lock release after SIGKILL
on macOS and Ubuntu. Do not remove the lock file during use. The lock coordinates
local editors, not external tools or remote filesystems. Tests do not simulate
power loss; a killed process can leave private staging files outside Git.

To model another project, supply its role catalog or use discovery, and pass
the target working directory and context to the same operations. A launcher
must verify the actual child settings afresh, check protocol and build identity,
and start only on a complete `allowed` response. The package never imports
launcher code. See the [TypeScript harness](tests/launch.test.ts), [compiled
export probe](tests/compiled.mjs) and [Bash adapter](tests/launch.sh). These
are test examples, not an installed integration.

## Proposing a change

Identify the owning module and affected contracts before editing. The pure
domain owns selection; application operations own orchestration and ports.
Use public module interfaces only. API, CLI and menu depend on application,
not on each other. Wire implementations at startup. Do not copy rules into
adapters or bypass checks. Get agreement before changing boundaries, security,
dependencies or public scope. Use public dependencies with compatible licenses;
verify origin, notices and modification requirements before reusing material.

Start core, contract and bug fixes with a failing behavior test. Use synthetic
data in temporary directories, verify failures as well as success, and rerun
after refactoring. Update both READMEs for instructions, add tests and a
changelog entry for behavior changes, and document migration and rollback
where applicable. Contributions in English or Russian are welcome.

Use a task branch and one PR to `main`. Use English Conventional Commits:

```text
fix(selection): preserve explicit off
```

For an incompatible change, add `!` and explain migration in a footer:

```text
feat(api)!: change response format

BREAKING CHANGE: read the new response fields before upgrading the launcher.
```

Review the file list and select the [local checks](#development-checks) above.
Before committing, run the relevant checks, `git diff --cached --check` and
`.githooks/pre-commit`. Do not include private plans, paths, credentials or
session logs. Describe the change, compatibility, checks, skipped steps and
risks in the PR. Review the current revision and squash merge only after
successful checks and approval; never force-push. Failed, missing or cancelled
required checks are not success.
CI reruns on the resulting `main` commit. Branch protection, CodeQL, dependency
alerts and private reporting require separate verification on GitHub; local
checks do not prove those controls are active. Release publication is separate.
