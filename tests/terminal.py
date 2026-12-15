"""Exercise the visible narrow Pi terminal and two live sessions, never a prompt."""
import copy
import hashlib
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
            ({'project': shared}, project + (' · Группа: strong' if ru else ' · Group: strong'), 'demo/alpha'),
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
        rules = Path.cwd() / '.pi' / 'agent-models.rules.json'
        policy = json.dumps({'version': 1, 'deniedModels': ['demo/alpha'], 'deniedProviders': []})
        rules.write_text(policy)
        (home / 'view.json').write_text(json.dumps({'request':request, 'language':language}))
        command('agent-models')
        blocked = [label+': demo/alpha', project + (' · Группа: strong' if ru else ' · Group: strong'),
                   'Thinking: high', role_source, 'Модель запрещена' if ru else 'Model denied',
                   '.pi/agent-models.rules.json', 'Выберите разрешённую модель.' if ru else 'Choose an allowed model.']
        visible([title, '› architect', *blocked])
        os.write(master, b'\r')
        visible([('Агент' if ru else 'Agent') + ': architect', *blocked, 'Esc Назад' if ru else 'Esc Back'])
        os.write(master, b'\x1b')
        visible([title, '› architect', *blocked])
        os.write(master, b'\x1b')
        wait_for(lambda: title not in screen(terminal), 'closed refusal')
        assert rules.read_text() == policy
        rules.unlink()
    assert starts() == before


def verify_catalog():
    before = starts()
    root = Path.cwd()
    marker = root / '.pi' / 'agent-models.json'
    marker.parent.mkdir(exist_ok=True)
    directory = root / '.pi' / 'agents'
    directory.mkdir(exist_ok=True)
    base = {k: copy.deepcopy(v) for k, v in request.items() if k not in ('catalog', 'project', 'role', 'cwd')}
    base['discovery'] = True
    base['assignments']['project']['roles']['code-review'] = {'model': 'demo/beta', 'thinking': 'low'}
    source = json.dumps({'version': 1, **base['assignments']['project']})
    marker.write_text(source)
    def key(seq):
        os.write(master, seq)
    def close():
        key(b'\x1b')
        wait_for(lambda: title not in screen(terminal), 'closed list')
    for language in ('ru', 'en'):
        ru = language == 'ru'
        title = 'Агенты · Следующий запуск' if ru else 'Agents · Next launch'
        label = 'Модель' if ru else 'Model'
        scope = 'Проект' if ru else 'Project'
        group = scope + (' · Группа: strong' if ru else ' · Group: strong')
        warning = 'Запуск не подтверждён' if ru else 'Launch not verified'
        dismiss = 'Esc Закрыть' if ru else 'Esc Close'
        role = scope + ' · ' + ('Роль' if ru else 'Role')
        (home / 'view.json').write_text(json.dumps({'request':base,'language':language}))
        command('agent-models')
        visible(['Агенты не найдены' if ru else 'No agents found'])
        visible([dismiss])
        close()
        for file, name in [('helper', 'architect'), ('second', 'code-review')]:
            (directory / (file+'.md')).write_text('---\nname: '+name+'\ndescription: test\ngroup: strong\n---')
        (directory / 'broken.md').write_text('no frontmatter')
        expected = {p:p.read_bytes() for p in directory.iterdir()}
        command('agent-models')
        visible(['Ошибка описания: broken.md' if ru else 'Invalid description: broken.md'])
        header = [label+': demo/alpha', group, 'Thinking: low', group, warning]
        visible(['strong · 2', *header, '› architect', label+': demo/alpha', group, 'Thinking: high ◆', role, warning])
        key(b'zzz')
        visible(['Нет совпадений' if ru else 'No matches', dismiss])
        key(b'\x15')
        visible(['strong · 2', *header])
        key(b'rev co')
        filtered = ['strong · 1 / 2', *header, '› code-review', label+': demo/beta ◆', role, 'Thinking: low', role, warning]
        visible(filtered)
        assert not any('architect' in line for line in screen(terminal))
        key(b'\r')
        visible([('Агент' if ru else 'Agent') + ': code-review', label+': demo/beta', role, 'Thinking: low', role, warning,
                 'Проверьте модель и Thinking агента.' if ru else 'Verify the child model and Thinking.',
                 'Esc Назад' if ru else 'Esc Back'])
        key(b'\x1b')
        visible(filtered)
        key(b'\x15')
        visible(['strong · 2', *header])
        close()
        assert {p:p.read_bytes() for p in directory.iterdir()} == expected
        for path in expected: path.unlink()
        directory.rmdir()
        directory.write_text('unreadable as directory')
        command('agent-models')
        visible(['Ошибка чтения каталога' if ru else 'Catalog read failed', dismiss])
        key(b'\x1b')
        wait_for(lambda: not any('каталога' in line or 'Catalog read failed' in line for line in screen(terminal)), 'closed error')
        directory.unlink()
        directory.mkdir()
        assert marker.read_text() == source
    assert starts() == before
    local = home / 'profile' / 'agent-models'
    digest = hashlib.sha256(str(root.resolve()).encode('utf-8')).hexdigest()
    assert list(local.iterdir()) == [local / 'shared']
    assert (local / 'shared' / (digest+'.json')).read_text() == source
    marker.unlink()


def verify_personal():
    root = Path.cwd().resolve()
    digest = hashlib.sha256(str(root).encode('utf-8')).hexdigest()
    path = home / 'profile' / 'agent-models' / 'projects' / (digest+'.json')
    data = {**request, 'catalog': {'architect':'strong', 'code-reviewer':'strong'},
            'assignments': {'project': {'groups': {'strong': {'model':'demo/extended', 'thinking':'max'}},
                                         'roles': {'architect': {'thinking':'max'}}}}}
    def key(seq, *expected):
        os.write(master, seq)
        visible(list(expected))
    def choose(field, options):
        key(field, '› '+options[0])
        for option in options[1:]: key(b'\x1b[B', '› '+option)
    for language, role in [('ru','architect'), ('en','code-reviewer')]:
        ru = language == 'ru'
        title = 'Агенты · Следующий запуск' if ru else 'Agents · Next launch'
        label = 'Модель' if ru else 'Model'
        mine = 'Мои настройки' if ru else 'My settings'
        save = 's Сохранить · Esc Отмена' if ru else 's Save · Esc Cancel'
        previous = path.read_bytes() if path.exists() else None
        view = {'request': {**data,'role':role},'language':language,'edit':True}
        (home / 'view.json').write_text(json.dumps(view))
        command('agent-models')
        visible([title,'› '+role,label+': demo/extended'])
        key(b'\r', ('Агент' if ru else 'Agent')+': '+role, 'Сейчас' if ru else 'Current')
        visible([mine])
        choose(b'm',['demo/alpha'])
        key(b'\r','Несовместимый Thinking' if ru else 'Incompatible Thinking')
        visible(['Сохранение недоступно · Esc Отмена' if ru else 'Save disabled · Esc Cancel'])
        visible([label+': demo/alpha'])
        visible(['Thinking: max'])
        assert 'high' in ''.join(screen(terminal))
        key(b's',mine)
        assert (path.read_bytes() if path.exists() else None) == previous
        if ru:
            choose(b't',['off','minimal','low','medium','high'])
            assert not any(line.strip()=='max' for line in screen(terminal))
        else:
            choose(b'm',['demo/alpha','demo/beta','demo/extended'])
        key(b'\r',save)
        key(b's',('Сохранено' if ru else 'Saved')+' · '+mine)
        key(b'\x1b',title)
        os.write(master,b'\x1b')
        wait_for(lambda: title not in screen(terminal), 'closed personal card')
        expected = ['demo/alpha','high'] if ru else ['demo/extended','max']
        previous_count = len(starts())
        result = subprocess.run(['/bin/bash',launcher,*flags],input=json.dumps(view['request']),text=True,
                                capture_output=True,timeout=12,check=True)
        reply = json.loads((home / 'reply').read_text())
        assert reply['role']==role and reply['model']['scope']=='personal'
        assert reply['thinking']['source']==('role' if ru else 'group')
        assert starts()[previous_count:]==[flags+['--model',expected[0],'--thinking',expected[1]]]
        state = next(v['data'] for v in map(json.loads,result.stdout.splitlines()) if v.get('command')=='get_state')
        assert [state['model']['provider']+'/'+state['model']['id'],state['thinkingLevel']]==expected
    assert json.loads(path.read_text()) == {'version':1,'groups':{},'roles':{
        'architect':{'model':'demo/alpha','thinking':'high'},'code-reviewer':{'model':'demo/extended'}}}
    # A filtered list still opens the full group. Cancel without rotating either version.
    snapshot = path.read_bytes()
    backup = Path(str(path)+'.bak')
    previous_copy = backup.read_bytes()
    del data['role']
    (home / 'view.json').write_text(json.dumps({'request':data,'language':'en','edit':True}))
    command('agent-models')
    visible(['strong · 2'])
    key(b'arch','strong · 1 / 2')
    key(b'\x1b[C','Group: strong','Current')
    visible(['code-reviewer'])
    choose(b'm',['demo/alpha'])
    key(b'\r','Incompatible Thinking')
    key(b'\x1b','strong · 1 / 2')
    os.write(master,b'\x1b')
    wait_for(lambda: title not in screen(terminal),'closed group')
    assert path.read_bytes()==snapshot
    assert backup.read_bytes()==previous_copy
    unchanged()


def verify_shared():
    root = Path.cwd().resolve()
    path = root / '.pi' / 'agent-models.json'
    local = home / 'profile' / 'agent-models'
    personal = {p:p.read_bytes() for p in (local / 'projects').iterdir()}
    before = starts()
    def key(seq, *expected):
        os.write(master, seq)
        visible(list(expected))
    for language in ('ru', 'en'):
        ru = language == 'ru'
        title = 'Агенты · Следующий запуск' if ru else 'Agents · Next launch'
        mine = 'Мои настройки' if ru else 'My settings'
        shared = 'Общие настройки проекта' if ru else 'Project settings'
        audience = 'Все участники проекта' if ru else 'All project participants'
        git = 'Git может показать изменение файла.' if ru else 'Git may show this file as changed.'
        publication = 'Коллеги получат его после публикации.' if ru else 'Others receive it after publication.'
        confirm = 'Enter Сохранить изменения · Esc Назад' if ru else 'Enter Save changes · Esc Back'
        previous = path.read_bytes() if path.exists() else None
        view = {'request':request, 'language':language, 'edit':True}
        (home / 'view.json').write_text(json.dumps(view))
        command('agent-models')
        visible([title, '› architect'])
        key(b'\r' if ru else b'\x1b[C', mine)
        key(b'm', '› demo/alpha')
        key(b'\x1b[B', '› demo/beta')
        key(b'\r', 's Сохранить · Esc Отмена' if ru else 's Save · Esc Cancel')
        key(b'p', '› ✓ '+mine)
        key(b'\x1b[B', '› '+shared)
        key(b'\r', mine, '→ '+shared, 'Несохранённые правки будут потеряны.' if ru else 'Unsaved changes will be lost.')
        visible(['› Остаться и продолжить правку' if ru else '› Keep editing'])
        key(b'\x1b[B', '› Отменить правки и перейти' if ru else '› Discard changes and switch')
        key(b'\r', shared, audience, git, publication)
        key(b't', '› off')
        key(b'\r', 's Сохранить · Esc Отмена' if ru else 's Save · Esc Cancel')
        key(b's', confirm)
        visible([shared, audience, git, publication])
        assert str(path) in ''.join(screen(terminal))
        key(b'\x1b', 'Сейчас' if ru else 'Current')
        assert (path.read_bytes() if path.exists() else None) == previous
        key(b's', confirm)
        key(b'\r', ('Сохранено' if ru else 'Saved')+' · '+shared)
        key(b'\x1b', title)
        os.write(master,b'\x1b')
        wait_for(lambda: title not in screen(terminal), 'closed shared card')
        data = json.loads(path.read_text())
        assert data['roles']['architect'] == {'thinking':'off'}
        assert data['groups']['strong'] == {'model':'demo/alpha', 'thinking':'low' if ru else 'off'}
        assert {p:p.read_bytes() for p in (local / 'projects').iterdir()} == personal
    assert starts() == before
    unchanged()


def verify_conflicts():
    digest = hashlib.sha256(str(Path.cwd().resolve()).encode('utf-8')).hexdigest()
    path = home / 'profile' / 'agent-models' / 'projects' / (digest+'.json')
    before = starts()
    def key(seq, *expected):
        os.write(master, seq)
        visible(list(expected))
    for language in ('ru', 'en'):
        ru = language == 'ru'
        title = 'Агенты · Следующий запуск' if ru else 'Agents · Next launch'
        mine = 'Мои настройки' if ru else 'My settings'
        agent = 'Агент: architect · Модель' if ru else 'Agent: architect · Model'
        saved = '› Уже сохранено: Следовать Pi' if ru else '› Already saved: Follow Pi'
        draft = 'Мой черновик: demo/beta' if ru else 'My draft: demo/alpha'
        edit = 's Сохранить · Esc Отмена' if ru else 's Save · Esc Cancel'
        view = {'request':request, 'language':language, 'edit':True}
        (home / 'view.json').write_text(json.dumps(view))
        command('agent-models')
        visible([title, '› architect'])
        key(b'\r', mine)
        key(b'm', '› demo/alpha')
        if ru: key(b'\x1b[B', '› demo/beta')
        key(b'\r', edit)
        external = json.loads(path.read_text())
        external['roles']['architect']['model'] = 'pi'
        path.write_text(json.dumps(external))
        current = path.read_bytes()
        key(b's', mine, agent, saved, draft)
        key(b'\x1b', edit)
        assert path.read_bytes() == current
        key(b's', mine, agent, saved, draft)
        if ru: key(b'\x1b[B', '› '+draft)
        key(b'\r', ('Сохранено' if ru else 'Saved')+' · '+mine)
        if ru: external['roles']['architect']['model'] = 'demo/beta'
        assert json.loads(path.read_text()) == external
        key(b'\x1b', title)
        os.write(master, b'\x1b')
        wait_for(lambda: title not in screen(terminal), 'closed conflict card')
    assert starts() == before
    unchanged()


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
    verify_catalog()
    unchanged()
    attempt(True)
    attempt(False)
    assert (home / 'requests').read_text() == ''
    assert json.loads((home / 'request.json').read_text()) == request
    assert (home / 'checks').read_text() == 'verify\nverify\n'
    verify_personal()
    verify_shared()
    verify_conflicts()
    assert (home / 'requests').read_text() == ''
    print('38 columns: RU/EN sources, catalog, keyboard, errors, personal saves, shared scope and confirmation, group cancellation, conflict choices, high/max repairs; main, agent and unrelated argv unchanged')
finally:
    for child in children:
        child.terminate()
        try: child.wait(3)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
    os.close(master)
    os.close(slave)
