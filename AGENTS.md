## Design for other projects

pi-agent-models is an open-source Pi extension that people install in
their own projects. Design, test and document it from their perspective.
Do not assume they share the maintainer's tools, project layout or workflow.
In particular, do not assume users start Pi at the project root. When
checking project discovery, test launches from both the root and a
subdirectory. A local workaround is not a reason to narrow support.

## Follow the BMad protocol

Follow the installed BMad workflow for the task. Use its instructions and
the recorded project state to determine the next step, including when
resuming work or handing it off to another session. Do not skip required
steps or present your own procedure as a BMad requirement.

Before introducing an extra step or departing from the workflow, explain
which BMad step applies, why the standard process cannot achieve the goal,
and what you propose instead. Wait for the user's explicit approval of
that specific proposal before acting on it. If the standard process can
continue, follow it without the proposed change.

## Subagents in BMad workflows

When the user requests a BMad workflow, you are authorized to use
subagents as directed by that workflow without asking for separate
permission. Stay within the approved task. All other approval requirements
still apply.

<!-- bmad:context -->
<!-- Verified 2026-12-13 against the initial working tree (no commits yet).
Managed by bmad-project-context. Refresh replaces this block. -->

## pi-agent-models

pi-agent-models is a Pi extension in development for choosing a model
and Thinking level for each agent's next launch in a project.
The design uses one strict TypeScript core for the `/agent-models` menu,
TypeScript API and Bash CLI.
Launchers opt in; installation must not intercept other launches or
change the main chat or running agents.
Private plans are not part of the public checkout.

## Policy

- Build and test from a clean clone using only public dependencies.
- Stay within the approved task. Report unrelated defects separately.
- Get explicit approval before changing architecture boundaries, agent
  rules or security policy, adding dependencies or expanding API scope.
- Use synthetic examples. Exclude secrets, personal paths, internal plans,
  private ticket IDs and session logs from commits, reports and releases.
- Scan staged content before committing and all outgoing commits before
  pushing. Stop on a failed or missing required scan; redact findings.
- Use task branches and one PR per task. Squash into main; never force-push.
- When acting for the maintainer, only the lead agent may push or open a PR.
  Get approval for the first push and PR together, then separate approval
  to merge the reviewed revision. Renew it if the revision changes.
  Obtain separate permission to publish a release.
- Maintainer override: when the maintainer explicitly requests
  changes without a PR, warn once about the standard workflow.
  If the maintainer insists, proceed without a PR, including
  committing and pushing directly to main when requested.
  Do not ask for repeated confirmation or refuse solely because
  of the default PR policy. The exception applies only to the
  requested changes. Keep all security scans and verification.

## Running and verifying

- See CONTRIBUTING.md for verified local check commands.
- Start domain, storage, recovery, public API and bug-fix work with a test
  that fails for the expected reason. Run it after the fix and after refactoring.
- Test modules independently through their interfaces and test their
  interactions. Use temporary directories and synthetic settings, not
  personal credentials, paid model calls or the working project.
- Compare preview, API, CLI and actual child arguments on the same inputs.
  Check both model and Thinking, their sources, omitted flags and refusals.
- Verify combined changes yourself. Report failures and skipped checks.
  Investigate flaky tests instead of relying on a passing retry.
- Block on architecture violations. Never disable, weaken or bypass
  architecture checks or tests. Until dependency checks are automated, list
  changed dependencies as author and report manual findings as reviewer.

## Conventions that differ from defaults

- Ship one modular monolith as one package. Identify affected modules and
  contracts before editing. Assign each business rule to one owner.
- Import only public module interfaces. Keep dependencies acyclic.
- Keep domain logic pure: depend only on domain interfaces, never on Pi,
  Git, files, environment variables, network access or processes.
- Coordinate use cases in the application layer. Depend only on the domain
  and inject external operations through application-owned interfaces.
- Limit infrastructure imports to application contracts and public domain types.
- Route UI, API and CLI through the same public application operations.
  Never import one entry point from another or duplicate selection rules.
- Wire implementations at startup. Keep other modules independent of
  startup code. Never import consumer code into the product.
- Validate file, environment and CLI input at the boundary.
- Update tests and docs with contract changes in the same PR. Document
  migration and rollback where relevant. Update the changelog for behavior
  changes and both English and Russian READMEs for instruction changes.

<!-- /bmad:context -->
