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
