#!/usr/bin/env bash
# Synthetic launcher: JSON request on stdin, RPC get_state on stdout.
set -euo pipefail
[[ "$MODEL_CLI" = /* ]] || { echo 'Expected an absolute CLI path.' >&2; exit 1; }
service=(--mode rpc --no-session --no-tools --no-extensions --no-skills --no-prompt-templates --no-themes --approve)
connected=no
if [[ ${1:-} == --connected ]]; then
    [[ $# == 1 ]] || exit 1
    connected=yes
else
    # Legacy callers supply the RPC service arguments, never per-attempt overrides.
    [[ "$*" == "${service[*]}" ]] || exit 1
fi
set -- "${service[@]}"
# Keep the request and decision in pipes/memory. FD 3 reports observations to the test only.
flags=$(python3 - "$MODEL_CLI" "$connected" "$MODEL_VERSION" 4<&0 <<'PY'
import json, os, re, subprocess, sys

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

with open(4, 'rb') as stream:
    request = stream.read()
connected = sys.argv[2] == 'yes'
args = ['--connected'] if connected else []
result = subprocess.run([os.environ.get('LAB_NODE', 'node'), sys.argv[1], *args, 'resolve-launch'],
                        input=request, stdout=subprocess.PIPE, timeout=12)
status = result.returncode
if connected:
    os.write(3, result.stdout)
else:
    # Legacy protocol tests inspect the exact bytes, including malformed replies.
    with open(os.path.join(os.environ['HOME'], 'reply'), 'wb') as stream:
        stream.write(result.stdout)
try:
    response = json.loads(result.stdout, object_pairs_hook=unique)
    role = json.loads(request, object_pairs_hook=unique)['role']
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
)
# Count reaching the panel boundary even in the local, panel-free lab.
if [[ $connected == yes ]]; then printf 'panel\n' >> "$HOME/panels"; fi
if [[ $connected == yes && -n ${LAB_CMUX:-} ]]; then
    printf '%s\n' "$flags" | python3 -B "${BASH_SOURCE[0]%/*}/session-cmux.py" dispatch
    exit
fi
args=()
if [[ -n $flags ]]; then
    while IFS= read -r item; do args+=("$item"); done < <(printf '%s\n' "$flags")
fi
if [[ $connected == yes ]]; then export LAB_OBSERVE=3; fi
if [[ "${FIRST_REQUEST:-}" == fail ]]; then
    state=$(node "$PI_BIN" "$@" ${args[@]+"${args[@]}"} <<<'{"type":"get_state"}') || exit $?
    node "$MODEL_CLI" first-request <<<"$state" || exit $?
else
    node "$PI_BIN" "$@" ${args[@]+"${args[@]}"} <<<'{"type":"get_state"}'
fi
