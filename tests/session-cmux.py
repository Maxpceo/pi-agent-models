"""Run with --test-cleanup offline, or from a local cmux surface after npm run build."""

import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import time

here = Path(__file__).resolve().parent
key = 'PI_AGENT_MODELS_SESSION_OVERLAY'
flags = ['--mode', 'rpc', '--no-session', '--no-tools', '--no-extensions', '--no-skills',
         '--no-prompt-templates', '--no-themes', '--approve']


def dispatch():
    # Bash has already checked the complete decision. Only its arguments travel
    # to the receiver, separately from the temporary assignments.
    client = os.environ.copy()
    control = client['LAB_CONTROL'] == '1'
    startup = {k: client[k] for k in ('LAB_PORT', 'LAB_NODE', 'PI_BIN', 'LAB_CONTROL')}
    startup['LAB_HOME'] = client['HOME']
    if control:
        assert key in client
    else:
        if key in client:
            startup[key] = client.pop(key)
        startup['LAB_ARGS'] = json.dumps(sys.stdin.read().split())
        startup['LAB_HAS_OVERLAY'] = 'yes' if key in startup else 'no'
    assert (key in client) == control
    payload = dict(workspace_id=client['CMUX_WORKSPACE_ID'], surface_id=client['CMUX_SURFACE_ID'],
                   direction='right', type='terminal', focus=False, working_directory=os.getcwd(),
                   initial_command=shlex.join([sys.executable, '-IB', str(here / 'session-cmux.py'), 'receive']),
                   startup_environment=startup)
    split = subprocess.run([client['LAB_CMUX'], '--id-format', 'both', 'rpc', 'surface.split', '-'],
                           input=json.dumps(payload), text=True, env=client, check=True, timeout=8,
                           stdout=subprocess.PIPE)
    if client.get('LAB_LOST') == '1':
        # The observer knows which surface to clean up, but the launcher gets no reply.
        os.write(3, (json.dumps({'surface': json.loads(split.stdout)['surface_id']}) + '\n').encode())
        sys.exit(1)
    print(split.stdout)


def receive():
    # Loopback carries observations back, never launch data to the terminal.
    home = Path(os.environ['LAB_HOME'])
    with socket.create_connection(('127.0.0.1', int(os.environ['LAB_PORT'])), timeout=30) as conn:
        report = dict(surface=os.environ['CMUX_SURFACE_ID'], workspace=os.environ['CMUX_WORKSPACE_ID'],
                      cwd=Path.cwd() == home / 'project', overlay=os.environ.get(key))
        def send():
            conn.sendall((json.dumps(report) + '\n').encode())
        if os.environ.get('LAB_CONTROL') == '1':
            send()
            conn.recv(1)
            return
        if not report['cwd']:
            raise RuntimeError('Unexpected receiver directory; refusing to start Pi')
        assert (key in os.environ) == (os.environ['LAB_HAS_OVERLAY'] == 'yes')
        if key in os.environ:
            raw = json.loads(os.environ[key])
            assert raw['protocolVersion'] in (1, 2) and raw['project'] == hashlib.sha256(os.fsencode(Path.cwd())).hexdigest()
        read, write = os.pipe()
        env = dict(HOME=str(home), TMPDIR=str(home), PATH='/usr/bin:/bin', GIT_CONFIG_NOSYSTEM='1',
                   PI_CODING_AGENT_DIR=str(home / 'profile'), PI_OFFLINE='1', PI_BIN=os.environ['PI_BIN'],
                   LAB_OBSERVE=str(write))
        if key in os.environ:
            env[key] = os.environ[key]
        args = [os.environ['LAB_NODE'], '--import', (here / 'offline.mjs').as_uri(), env['PI_BIN'],
                *flags, *json.loads(os.environ['LAB_ARGS'])]
        proc = subprocess.Popen(args, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, text=True, pass_fds=(write,))
        os.close(write)
        try:
            with os.fdopen(read) as stream:
                report['child'] = json.loads(stream.readline())
            while True:
                proc.stdin.write('{"type":"get_state"}\n')
                proc.stdin.flush()
                reply = json.loads(proc.stdout.readline())
                assert reply['success'] and reply['command'] == 'get_state'
                data = reply['data']
                report['pair'] = [data['model']['provider'] + '/' + data['model']['id'], data['thinkingLevel']]
                send()
                if conn.recv(1) != b'?':
                    break
        finally:
            proc.terminate()
            try:
                proc.wait(3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


def cleanup_surface(workspace, surface, surfaces):
    def wait_for_close():
        for _ in range(15):
            if surface not in surfaces():
                return True
            time.sleep(0.1)
        return surface not in surfaces()

    if not wait_for_close():
        subprocess.run([os.environ['LAB_CMUX'], 'close-surface', '--workspace', workspace,
                        '--surface', surface], check=True, timeout=5, stdout=subprocess.DEVNULL)
    assert wait_for_close(), f'Test surface {surface} did not close'


def test_cleanup():
    from unittest import TestCase
    from unittest.mock import Mock, patch

    present = {'target', 'unrelated'}
    for stuck in (False, True):
        before = Mock(side_effect=[present] * 16)
        after = Mock(side_effect=[present] * 16 if stuck else [present, present, {'unrelated'}])
        with patch.dict(os.environ, LAB_CMUX='cmux'), patch('subprocess.run') as close, patch('time.sleep'):
            def surfaces():
                return after() if close.called else before()

            if stuck:
                with TestCase().assertRaisesRegex(AssertionError, 'Test surface target did not close'):
                    cleanup_surface('lab', 'target', surfaces)
            else:
                cleanup_surface('lab', 'target', surfaces)
            assert before.call_count == 16 and after.call_count == (16 if stuck else 3)
            close.assert_called_once_with(['cmux', 'close-surface', '--workspace', 'lab', '--surface', 'target'],
                                          check=True, timeout=5, stdout=subprocess.DEVNULL)


def exercise(t):
    workspace = os.environ['CMUX_WORKSPACE_ID']
    def surfaces():
        raw = subprocess.check_output([os.environ['LAB_CMUX'], '--id-format', 'both', 'list-panes',
                                       '--workspace', workspace, '--json'], timeout=5)
        return {s.lower() for p in json.loads(raw)['panes'] for s in p['surface_ids']}
    original = surfaces()
    assert os.environ['CMUX_SURFACE_ID'].lower() in original
    server = socket.socket(fileno=int(os.environ['LAB_LISTENER']))
    server.settimeout(12)
    project = hashlib.sha256(os.fsencode(Path.cwd())).hexdigest()
    t.discovered({k: v for k, v in t.request.items() if k != 'role'}, project)
    t.write_agents(Path.cwd())
    t.set_language('en')

    def choose(model, level, other=False):
        t.command('agent-models')
        t.key(None, '›   architect')
        if other:
            t.key(t.down, '›   code-reviewer')
        t.session_target(t.key)
        t.key(b'm', '› ✓')
        t.key(model.encode(), '› demo/' + model)
        t.key(t.enter, 'Draft')
        t.key(b't', '› ✓')
        if level == 'high':
            t.key(t.end, '› high')
        if level == 'medium':
            t.key(t.up, '› medium')
        t.key(t.enter, 'Draft')
        t.confirm_session(t.key, 'demo/' + model, level)
        t.close()

    def split(mode, model, thinking, during=None):
        result = t.launch_report(mode=mode)
        assert result['status'] == (1 if mode == 'lost' else 0) and result['unchanged'], result
        if mode == 'lost':
            assert 'surface' not in result
            surface = result['observation']['surface'].lower()
        else:
            surface = result['surface'].lower()
        assert surface not in original
        try:
            answer = result['answer']
            assert answer == result['reply'] and answer['kind'] == 'allowed'
            fields = ('model', 'thinking', 'activePreset') if mode in ('named', 'paused') else ('model', 'thinking')
            assert result['preview']['current'] == {k: answer[k] for k in fields}
            assert [answer['model']['value'], answer['thinking']['value']] == [model, thinking]
            with server.accept()[0] as conn, conn.makefile() as stream:
                conn.settimeout(15)
                report = json.loads(stream.readline())
                assert report['surface'].lower() == surface and report['workspace'].lower() == workspace.lower()
                assert report['cwd'] and surface in surfaces()
                if mode == 'control':
                    assert report['overlay'] is None
                    return
                if mode == 'empty':
                    assert report['overlay'] is None and report['child'] == {'argv': flags}
                elif mode in ('named', 'paused'):
                    named = mode == 'named'
                    expected = dict(protocolVersion=2, project=project, assignments={}, pause=not named,
                                    temporary=dict(kind='named', id='p') if named else None)
                    assert json.loads(report['overlay']) == expected
                    expected_args = ['--model', model, '--thinking', thinking] if named else []
                    assert report['child'] == dict(overlay=report['overlay'], argv=flags + expected_args)
                    assert answer['activePreset'] == (dict(kind='named', scope='session', id='p', name='Atlas') if named else None)
                else:
                    selected = dict(roles={'architect': dict(model=model, thinking=thinking)},
                                    groups={'strong': {'model': 'demo/beta'}})
                    assert json.loads(report['overlay']) == dict(protocolVersion=1, project=project, assignments=selected)
                    assert report['child'] == dict(overlay=report['overlay'], argv=flags + ['--model', model, '--thinking', thinking])
                assert report['pair'] == [model, thinking]
                if during:
                    during()
                before = t.starts(), surfaces()
                assert t.launch_report() == {'blocked': True}
                assert (t.starts(), surfaces()) == before
                conn.sendall(b'?')
                assert json.loads(stream.readline()) == report
        finally:
            cleanup_surface(workspace, surface, surfaces)

    try:
        data = {k: v for k, v in t.request.items() if k != 'role'}
        t.discovered(dict(data, protocolVersion=2), project)
        path = t.language_file.parent / 'projects' / (project + '.json')
        path.parent.mkdir(parents=True, exist_ok=True)
        preset = dict(name='Atlas', roles={}, groups={'strong': dict(model='demo/claude', thinking='high')})
        path.write_text(json.dumps(dict(version=2, roles={}, groups={}, presets={'p': preset}, permanent=None)))

        def switch(*keys):
            t.command('agent-models')
            t.key(None, '›   architect')
            t.key(b'\t', '› Agents')
            t.key(t.down, '› Presets')
            t.key(t.enter, 'Create preset')
            for seq in keys:
                t.key(seq, '›')
            t.key(t.enter, '› Confirm')
            t.key(t.enter, 'Saved')
            t.key(t.esc, 'architect')
            t.close()

        switch(t.down, t.down, t.down, t.down)
        split('named', 'demo/claude', 'high')
        switch(t.end, t.up)
        switch(t.down, t.down, t.down, t.down)
        split('paused', 'demo/alpha', 'low')
        switch(t.end)
        assert json.loads(path.read_text())['permanent'] is None
        path.unlink()
        t.discovered(data, project)
        print('v2: named and pause-only snapshots in separate panels, reset verified', flush=True)
        choose('gpt', 'high', other=True)
        split('empty', 'demo/alpha', 'low')
        t.command('agent-models')
        t.key(None, '›   architect')
        t.key(t.up, '› ▾ strong')
        t.session_target(t.key)
        t.key(b'm', '› ✓')
        t.key(b'beta', '› demo/beta')
        t.key(t.enter, 'Draft')
        t.confirm_session(t.key, 'demo/beta')
        t.close()
        choose('claude', 'high')
        split('control', 'demo/claude', 'high')
        print('Client-only control: no overlay in receiver', flush=True)
        split('', 'demo/claude', 'high', lambda: choose('gpt', 'medium'))
        rules = Path('.pi/agent-models.rules.json')
        rules.write_text(json.dumps(dict(version=1, deniedProviders=[], deniedModels=['demo/gpt'])))
        before = t.starts(), surfaces()
        refusal = t.launch_report()
        assert refusal['status'] == 1 and refusal['answer'] == refusal['reply']
        assert refusal['answer']['kind'] == 'denied' and 'actions' not in refusal['answer']
        assert (t.starts(), surfaces()) == before
        rules.unlink()
        split('lost', 'demo/gpt', 'medium')
        assert len(t.starts()) == 6 and surfaces() == original
        assert (t.home / 'panels').read_text() == 'panel\n' * 6
        print('Claude/high unchanged; denied retry: zero starts; GPT/medium verified; unknown outcome blocked; no test surfaces left')
    finally:
        server.close()


def main():
    node = Path(shutil.which('node')).resolve()
    package = here.parent / 'node_modules/@earendil-works/pi-coding-agent'
    pi = (package / json.loads((package / 'package.json').read_text())['bin']['pi']).resolve(strict=True)
    cmux = shutil.which('cmux')
    if not cmux or not os.environ.get('CMUX_SURFACE_ID'):
        sys.exit('Run from a local cmux surface.')
    with tempfile.TemporaryDirectory(prefix='session-check-') as name, socket.socket() as server:
        home = Path(name).resolve()
        profile = home / 'profile'
        profile.mkdir()
        cwd = home / 'project'
        (cwd / '.pi/agents').mkdir(parents=True)
        for file in ('attempts', 'requests', 'argv', 'checks'):
            (home / file).touch()
        (home / 'request.json').write_text(json.dumps(dict(protocolVersion=1, discovery=True, session='sample', user='demo', assignments={})))
        (profile / 'settings.json').write_text(json.dumps(dict(lastChangelogVersion='1.10.0', defaultProvider='demo', defaultModel='alpha', defaultThinkingLevel='low')))
        provider = dict(api='openai-completions', apiKey='synthetic', baseUrl='http://127.0.0.1:1/v1',
                        models=[dict(id=model, reasoning=True) for model in ('alpha', 'beta', 'claude', 'gpt')])
        (profile / 'models.json').write_text(json.dumps({'providers': {'demo': provider}}))
        server.bind(('127.0.0.1', 0))
        server.listen()
        env = {k: os.environ[k] for k in ('CMUX_SURFACE_ID', 'CMUX_WORKSPACE_ID', 'CMUX_SOCKET_PATH')}
        env.update(HOME=str(home), TMPDIR=str(home), PATH=f'{node.parent}:/usr/bin:/bin', PI_OFFLINE='1',
                   PI_BIN=str(pi), CHILD_TRUST='confirmed', PI_CODING_AGENT_DIR=str(profile), GIT_CONFIG_NOSYSTEM='1',
                   NODE_OPTIONS='--import=' + (here / 'offline.mjs').as_uri(), LAB_CMUX=cmux,
                   LAB_PORT=str(server.getsockname()[1]), LAB_LISTENER=str(server.fileno()))
        subprocess.run([sys.executable, '-B', here / 'terminal.py', 'regular', '83', here / 'extension.mjs',
                        here / 'launch.sh', *flags], env=env, cwd=cwd, pass_fds=(server.fileno(),), check=True, timeout=120)
        assert not (home / 'attempts').read_bytes() and not (home / 'requests').read_bytes()


if __name__ == '__main__':
    if sys.argv[1:] == ['dispatch']:
        dispatch()
    elif sys.argv[1:] == ['receive']:
        receive()
    else:
        test_cleanup()
        if sys.argv[1:] != ['--test-cleanup']:
            main()
