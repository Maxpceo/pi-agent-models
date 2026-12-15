#!/usr/bin/env bash
# Synthetic launcher: JSON request on stdin, RPC get_state on stdout.
set -euo pipefail
reply="$HOME/reply"
status=0
input=$(mktemp "$HOME/launch-input.XXXXXXXX")
trap 'rm -f -- "$input"' EXIT
cat > "$input"
node "$MODEL_CLI" resolve-launch < "$input" > "$reply" || status=$?
python3 - "$reply" "$status" "$MODEL_VERSION" 3< "$input" > "$HOME/flags" <<'PY'
import json, re, sys

def require(valid):
    if not valid:
        raise ValueError()

def unique(items):
    result = {}
    for key, value in items:
        require(key not in result)
        result[key] = value
    return result

def keys(obj, *names):
    require(isinstance(obj, dict) and set(obj) == set(names))

status = int(sys.argv[2])
try:
    with open(sys.argv[1], encoding='utf8') as stream:
        response = json.load(stream, object_pairs_hook=unique)
    with open(3, encoding='utf8') as stream:
        role = json.load(stream, object_pairs_hook=unique)['role']
    if status:
        if isinstance(response, dict) and response.get('kind') == 'denied' and role in ('architect','code-reviewer') and response.get('role') == role:
            model = response['model']['value'] or '?'
            thinking = response['thinking']['value'] or '?'
            if re.fullmatch(r'[A-Za-z0-9._/?-]+', model) and re.fullmatch(r'[a-z?]+', thinking):
                print(f'{role}: Model={model}, Thinking={thinking}', file=sys.stderr)
                sources = []
                for field in (response['model'], response['thinking']):
                    require(field['scope'] in (None, 'session', 'personal', 'project'))
                    require(field['source'] in ('role', 'group', 'role-pi', 'group-pi', 'unset'))
                    sources.append((field['scope'] or '-') + '/' + field['source'])
                print('Sources: ' + ', '.join(sources), file=sys.stderr)
        sys.exit(status)
    keys(response, 'protocolVersion', 'packageVersion', 'kind', 'role', 'model', 'thinking', 'actions')
    require(response['kind'] == 'allowed' and role in ('architect','code-reviewer') and response['role'] == role)
    require(type(response['protocolVersion']) is int and response['protocolVersion'] == 1)
    require(response['packageVersion'] == sys.argv[3])
    keys(response['actions'], 'model', 'thinking')
    for name in ('model', 'thinking'):
        field = response[name]
        keys(field, 'value', 'source', 'scope', 'preset')
        value, source, scope = field['value'], field['source'], field['scope']
        require(field['preset'] is None and isinstance(value, str))
        if name == 'model':
            require(re.fullmatch(r'[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)+', value))
        else:
            require(value in ('off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'))
        if source == 'unset':
            require(scope is None)
        else:
            require(source in ('group', 'role', 'group-pi', 'role-pi'))
            require(scope in ('session', 'personal', 'project'))
        action = response['actions'][name]
        if source in ('role', 'group'):
            keys(action, 'action', 'value')
            require(action['action'] == 'send' and action['value'] == value)
            print('--' + name)
            print(value)
        else:
            require(action == {'action':'omit'})
except (KeyError, TypeError, ValueError, OSError):
    if status: sys.exit(status)
    sys.exit('Invalid launch response; verify the package and protocol versions.')
PY
args=()
while IFS= read -r item; do args+=("$item"); done < "$HOME/flags"
if [[ "${FIRST_REQUEST:-}" == fail ]]; then
    state=$(node "$PI_BIN" "$@" ${args[@]+"${args[@]}"} <<<'{"type":"get_state"}') || exit $?
    node "$MODEL_CLI" first-request <<<"$state" || exit $?
else
    node "$PI_BIN" "$@" ${args[@]+"${args[@]}"} <<<'{"type":"get_state"}'
fi
