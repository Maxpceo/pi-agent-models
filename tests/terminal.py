"""Exercise the visible narrow Pi terminal and two live sessions, never a prompt."""
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import subprocess
import sys
import termios
import time
from pathlib import Path


home = Path.home()
extension, launcher, *flags = sys.argv[1:]
pi = ['node', os.environ['PI_BIN']]
request = json.loads((home / 'request.json').read_text())
rows, cols = 30, 38
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))


def starts():
    return [json.loads(row) for row in (home / 'argv').read_text().splitlines()]


# Interpret Pi's cursor movements and erases, not historical scrollback or events.
def screen(raw):
    grid = [[' '] * cols for _ in range(rows)]
    y = x = 0
    data = re.sub(r'\x1b\].*?(?:\x07|\x1b\\)', '', raw.decode('utf8', 'ignore'), flags=re.S)
    for match in re.finditer(r'\x1b\[([?0-9;:]*)([a-zA-Z~])|.', data, re.S):
        ch, args, op = match.group(0), match.group(1), match.group(2)
        if op:
            params = [int(n) if n.isdigit() else 0 for n in args.split(';')]
            n = params[0] or 1
            if op == 'A': y = max(0, y-n)
            if op == 'B': y = min(rows-1, y+n)
            if op == 'C': x = min(cols-1, x+n)
            if op == 'D': x = max(0, x-n)
            if op == 'G': x = n-1
            if op in 'Hf': y, x = n-1, (params[1] or 1)-1 if len(params)>1 else 0
            if op == 'K':
                start = 0 if args == '2' else x
                grid[y][start:] = [' '] * (cols-start)
            if op == 'J' and args == '2': grid = [[' '] * cols for _ in range(rows)]
        elif ch == '\r': x = 0
        elif ch == '\n':
            if y+1 == rows:
                grid.pop(0)
                grid.append([' '] * cols)
            else: y += 1
        elif ch >= ' ' and x < cols:
            grid[y][x] = ch
            x += 1
    return [''.join(row).strip() for row in grid]


def wait_for(predicate, label):
    end = time.monotonic() + 10
    while time.monotonic() < end:
        if select.select([master], [], [], .05)[0]:
            terminal.extend(os.read(master, 65536))
        if predicate(): return
    raise RuntimeError('Terminal did not show ' + label)


def command(name):
    os.write(master, ('/' + name).encode())
    time.sleep(.12)
    os.write(master, b'\r')


def visible(expected):
    def contains():
        lines = screen(terminal)
        return any(lines[i:i+len(expected)] == expected for i in range(len(lines)))
    wait_for(contains, expected[0])


def verify_menu():
    before = starts()
    model = {'model': 'demo/alpha'}
    shared = request['assignments']['project']
    assigned = {**shared, 'roles': {'architect': {**model, 'thinking': 'high'}}}
    for language in ('ru', 'en'):
        ru = language == 'ru'
        title = 'Агенты · Следующий запуск' if ru else 'Agents · Next launch'
        role = 'Роль' if ru else 'Role'
        project = 'Проект' if ru else 'Project'
        personal = 'Мои настройки' if ru else 'Personal'
        label = 'Модель' if ru else 'Model'
        role_source = project + ' · ' + role
        for assignments, owner, value in [
            ({'project': assigned}, role_source, 'demo/alpha'),
            ({'project': shared}, project + ' · strong', 'demo/alpha'),
            ({'project': assigned, 'personal': {'roles': {'architect': model}}}, personal+' · '+role, 'demo/alpha'),
            ({'project': assigned}, role_source, 'demo/alpha'),
            ({'project': shared, 'personal': {'roles': {'architect': {'model':'pi'}}}},
             personal+' · '+role+' · Pi', 'Неизвестно' if ru else 'Unknown'),
        ]:
            view = {'request': {**request, 'assignments': assignments}, 'language': language}
            (home / 'view.json').write_text(json.dumps(view))
            command('agent-models')
            expected = [title, '› architect', label+': '+value, owner, 'Thinking: high', role_source]
            visible(expected)
            os.write(master, b'\r')
            visible([('Агент' if ru else 'Agent') + ': architect'])
            os.write(master, b'\x1b')
            visible(expected)
            os.write(master, b'\x1b')
            wait_for(lambda: title not in screen(terminal), 'closed menu')
    assert starts() == before


def state_timeout(_signum, _frame):
    raise TimeoutError('Live agent did not answer get_state')


def state(proc):
    # Interrupt even a partial line; leave time to reap both Pi processes.
    signal.setitimer(signal.ITIMER_REAL, max(.01, min(10, deadline - time.monotonic())))
    try:
        proc.stdin.write('{"type":"get_state"}\n')
        proc.stdin.flush()
        while True:
            reply = json.loads(proc.stdout.readline())
            if reply.get('command') == 'get_state':
                assert reply['success']
                data = reply['data']
                return [data['model']['provider'], data['model']['id'], data['thinkingLevel']]
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)


def unchanged():
    path = home / 'state'
    path.unlink(missing_ok=True)
    command('sample-state')
    wait_for(lambda: path.exists() and path.stat().st_size, 'main state')
    assert json.loads(path.read_text()) == ['demo', 'beta', 'off']
    assert state(agent) == ['demo', 'alpha', 'low']
    unrelated = [*flags, '--model', 'demo/beta', '--thinking', 'high']
    previous = len(starts())
    subprocess.run(pi + unrelated, input=b'{"type":"get_state"}\n', capture_output=True, timeout=12, check=True)
    assert starts()[previous:] == [unrelated]


def attempt(allowed):
    previous = len(starts())
    data = request if allowed else {**request, 'session': 'unknown'}
    result = subprocess.run(['/bin/bash', launcher, *flags], input=json.dumps(data), text=True,
                            capture_output=True, timeout=12)
    assert result.returncode == (0 if allowed else 1)
    extra = [flags + ['--model', 'demo/alpha', '--thinking', 'high']] if allowed else []
    assert starts()[previous:] == extra
    unchanged()


signal.signal(signal.SIGALRM, state_timeout)
deadline = time.monotonic() + 55
terminal = bytearray()
children = []
try:
    main = subprocess.Popen(pi + ['--no-session', '--no-tools', '--approve', '--model', 'demo/beta',
                                 '--thinking', 'off', '-e', extension],
                            stdin=slave, stdout=slave, stderr=slave, start_new_session=True,
                            env=dict(os.environ, TERM='xterm-256color'))
    children.append(main)
    wait_for(lambda: (home / 'ready').exists(), 'extension ready')
    time.sleep(.5)
    agent = subprocess.Popen(pi + flags, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, text=True)
    children.append(agent)
    unchanged()
    verify_menu()
    attempt(True)
    attempt(False)
    assert (home / 'checks').read_text() == 'verify\nverify\n'
    print('38 columns: RU/EN sources, back, close, main, agent and unrelated argv unchanged')
finally:
    for child in children:
        child.terminate()
        try: child.wait(3)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
    os.close(master)
    os.close(slave)
