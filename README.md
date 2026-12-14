# pi-agent-models

[Русский](README.ru.md)

Preview the model and Thinking level for **one agent's next Pi launch**. The
read-only `/agent-models` example shows where each choice came from:

```text
Agents · Next launch
› architect
Model: demo/alpha
  Project · strong
Thinking: high
  Project · Role
```

This is a development example, not an installer or a real launcher integration.
Only the isolated test harness registers the menu and supplies verified child
settings. It doesn't intercept launches, change the main chat or running agents,
write assignments or discover projects. No consumer checkout or credentials
are needed.

## Try it

From this checkout, using Node.js 24, npm, Git, Bash and Python 3 with a PTY:

```sh
npm ci
npm run test:launch
node dist/startup/bin.js preview < tests/fixtures/architect.json
node dist/startup/bin.js resolve-launch < tests/fixtures/architect.json
```

The last command **must fail** with `denied` and exit 1. The ordinary build
has no child verification source. The offline test alone supplies facts for two
synthetic profiles. It runs Pi 1.10.0, checks the entire argument list and reads
`get_state` before any model request. The example sends `--model demo/alpha
--thinking high`. The narrow Russian and English menu tests use Enter to open
details, Esc to return and Esc again to close. These versions describe the test
setup, not a support matrix.

## Protocol 1

The ESM package exports asynchronous `preview(input)` and `resolveLaunch(input)`.
The corresponding `pi-agent-models preview` and `pi-agent-models resolve-launch`
commands read one JSON document from stdin. The commands above run the local
binary without installing it. See the [complete input](tests/fixtures/architect.json),
[TypeScript example](tests/launch.test.ts) and [Bash adapter](tests/launch.sh).

- Supply `protocolVersion: 1`, string identifiers `project`, `user`, `session`,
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

[Contributing](CONTRIBUTING.md) · [Changes](CHANGELOG.md) · [Apache-2.0](LICENSE)
