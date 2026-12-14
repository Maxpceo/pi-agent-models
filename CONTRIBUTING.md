# Contributing to pi-agent-models

## Local secret checks

Use Git, Node.js and [Gitleaks 8.30.1](https://github.com/gitleaks/gitleaks/releases/tag/v8.30.1).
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

Use Node.js 24, npm, Git, Bash and Python 3 (with POSIX PTY support). From
this checkout run `npm ci && npm run check`. This runs Biome, strict TypeScript,
the module graph check, the declaration build, all tests and coverage. No Pi
profile, provider access or other repositories are required. The Pi agent and
TUI are pinned development dependencies; the published code must not bundle
these or the development tools.

- `npm run lint`, `npm run typecheck`, `npm run boundaries`, `npm run build`
- `npm test -- tests/domain.test.ts` (substitute `application`, `contracts` or
  `boundaries` for a focused run); `npm run test:launch` for offline Pi and PTY.
- `npm test` builds and runs all tests. `npm run check` also reports line and
  branch coverage for selection, application, API/CLI, infrastructure (including
  startup), UI and the project. Unloaded product files count. Separate process
  runs do not count as in-process coverage. CI compares with the base revision
  when it has a suite. For local comparison set `BASE_REVISION` to its commit
  and `BASE_COVERAGE` to its saved `coverage-summary.json` outside `coverage/`.
  Without a prior report this run is the baseline. Explain any regression or
  add tests. Compare repeated render and resolution samples on the same host.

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

Use a task branch and one PR to `main`. Use English Conventional Commits,
for example `fix(selection): preserve explicit off` or `feat(api)!: change
response format` with a `BREAKING CHANGE:` footer explaining the migration.
Review the file list, run the checks above, `git diff --cached --check` and
`.githooks/pre-commit` before committing. Do not include private plans, paths,
credentials or session logs. Run the full suite before pushing. Describe the
change, compatibility, checks, skipped steps and risks in the PR. Review the
current revision and squash merge only after successful checks and approval;
never force-push. Release publication is separate.
