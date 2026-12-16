"""Exercise the visible Pi terminal and two live sessions, never a prompt."""
import copy
import hashlib
from functools import lru_cache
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
width, extension, launcher, *flags = sys.argv[1:]
pi = ['node', os.environ['PI_BIN']]
request = json.loads((home / 'request.json').read_text())
rows, cols = 30, int(width)
wide = cols == 83
rule = "─" * cols
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))


def starts():
    return [json.loads(row) for row in (home / 'argv').read_text().splitlines()]


# Interpret Pi's cursor movements and erases, not historical scrollback or events.
def screen(raw, indent=False):
    lines = frame(bytes(raw))
    return lines if indent else [line.lstrip() for line in lines]


@lru_cache(maxsize=2)
def frame(raw):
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
    return [''.join(row).rstrip() for row in grid]


def wait_for(predicate, label, fd=master, output=None):
    if output is None: output = terminal
    end = time.monotonic() + 10
    while time.monotonic() < end:
        if select.select([fd], [], [], .05)[0]:
            output.extend(os.read(fd, 65536))
            # A single redraw can span several PTY reads, even inside an escape sequence.
            while select.select([fd], [], [], .005)[0] and time.monotonic() < end:
                output.extend(os.read(fd, 65536))
        if predicate(): return
    raise RuntimeError('Terminal did not show ' + label)


def command(name, fd=master):
    os.write(fd, ('/' + name).encode())
    time.sleep(.12)
    os.write(fd, b'\r')


def visible(expected, indent=False):
    def contains():
        lines = screen(terminal, indent)
        return any(lines[i:i+len(expected)] == expected for i in range(len(lines)))
    wait_for(contains, expected[0])


def has_row(output, name):
    return any(line.startswith(name.ljust(21)) if wide else line == name for line in screen(output, True))


def title_bar(ru):
    title = 'Агенты · Следующий запуск' if ru else 'Agents · Next launch'
    button = ('⚙ Tab Настройки ▾' if wide else 'Tab ⚙ ▾') if ru else '⚙ Tab Settings ▾'
    return title.ljust(cols-len(button)) + button


def search_bar(ru, query):
    clear = 'Ctrl+U Очистить' if ru else 'Ctrl+U Clear'
    return (('Поиск: ' if ru else 'Search: ') + query).ljust(cols-len(clear)) + clear


def field(label, source):
    return [label.ljust(cols-len(source))+source] if wide else [label, source]


def record(name, model, thinking, model_source, thinking_source):
    if wide:
        return [name.ljust(21) + model.ljust(32) + thinking,
                ' '*21 + model_source.ljust(32) + thinking_source]
    return [name, model.ljust(20) + 'Thinking: ' + thinking,
            model_source.ljust(20) + thinking_source]


language_file = home / 'profile' / 'agent-models' / 'settings.json'


def set_language(mode):
    language_file.parent.mkdir(exist_ok=True)
    language_file.write_text(json.dumps({'version': 1, 'language': mode}))


def verify_menu():
    before = starts()
    model = {'model': 'demo/alpha'}
    shared = request['assignments']['project']
    assigned = {**shared, 'roles': {'architect': {**model, 'thinking': 'high'}}}
    for language in ('ru', 'en'):
        set_language(language)
        ru = language == 'ru'
        title = title_bar(ru)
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
            view = {'request': {**request, 'assignments': assignments}}
            (home / 'view.json').write_text(json.dumps(view))
            command('agent-models')
            expected = [title, '› architect', *field(label+': '+value, owner), *field('Thinking: high', role_source)]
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
        (home / 'view.json').write_text(json.dumps({'request':request}))
        command('agent-models')
        blocked = [*field(label+': demo/alpha', project + (' · Группа: strong' if ru else ' · Group: strong')),
                   *field('Thinking: high', role_source), 'Модель запрещена' if ru else 'Model denied',
                   '.pi/agent-models.rules.json', 'Выберите разрешённую модель.' if ru else 'Choose an allowed model.']
        visible([title, '› architect', *blocked])
        os.write(master, b'\r')
        visible([('Агент' if ru else 'Agent') + ': architect', *blocked, rule, 'Esc Назад' if ru else 'Esc Back'])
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
        set_language(language)
        ru = language == 'ru'
        title = title_bar(ru)
        label = 'Модель' if ru else 'Model'
        scope = 'Проект' if ru else 'Project'
        group = scope + (' · Группа: strong' if ru else ' · Group: strong')
        warning = 'Запуск не подтверждён' if ru else 'Launch not verified'
        dismiss = 'Esc Закрыть' if ru else 'Esc Close'
        role = scope + ' · ' + ('Роль' if ru else 'Role')
        (home / 'view.json').write_text(json.dumps({'request':base}))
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
        origin = group if wide else scope + ' · strong'
        def heading(count):
            return [*record('▾ strong · '+count, 'demo/alpha', 'low', origin, origin), warning]
        if wide:
            visible([('Агент' if ru else 'Agent').ljust(21)+label.ljust(32)+'Thinking', *heading('2')], True)
        visible([*heading('2'), *record('  › architect', 'demo/alpha', 'high ◆', origin, role), warning,
                 *record('    code-review', 'demo/beta ◆', 'low', role, role), warning, rule], True)
        key(b'zzz')
        visible(['Нет совпадений' if ru else 'No matches', dismiss])
        key(b'\x15')
        visible(heading('2'), True)
        key(b'rev co')
        filtered = [*heading('1 / 2'), *record('  › code-review', 'demo/beta ◆', 'low', role, role), warning]
        visible([title, search_bar(ru, 'rev co')])
        visible(filtered, True)
        assert not any('architect' in line for line in screen(terminal))
        key(b'\r')
        visible([('Агент' if ru else 'Agent') + ': code-review', *field(label+': demo/beta', role), *field('Thinking: low', role), warning,
                 'Проверьте модель и Thinking агента.' if ru else 'Verify the child model and Thinking.',
                 rule, 'Esc Назад' if ru else 'Esc Back'])
        key(b'\x1b')
        visible(filtered, True)
        key(b'\x15')
        visible(heading('2'), True)
        close()
        assert {p:p.read_bytes() for p in directory.iterdir()} == expected
        for path in expected: path.unlink()
        directory.rmdir()
        directory.write_text('unreadable as directory')
        command('agent-models')
        visible(['Ошибка чтения каталога' if ru else 'Catalog read failed'])
        visible(['Enter Прочитать снова' if ru else 'Enter Reload', dismiss])
        key(b'\x1b')
        wait_for(lambda: not any('каталога' in line or 'Catalog read failed' in line for line in screen(terminal)), 'closed error')
        directory.unlink()
        directory.mkdir()
        assert marker.read_text() == source
    assert starts() == before
    local = home / 'profile' / 'agent-models'
    digest = hashlib.sha256(str(root.resolve()).encode('utf-8')).hexdigest()
    assert set(local.iterdir()) == {local / 'shared', language_file}
    assert (local / 'shared' / (digest+'.json')).read_text() == source
    marker.unlink()


def verify_long_write_errors():
    before = starts()
    folder = language_file.parent / 'projects'
    previous = {p:p.read_bytes() for p in folder.iterdir()}
    role = 'review-' + 'x'*91 + '-last'
    model = 'provider-' + 'a'*52 + '/model-' + 'b'*85 + '-last'
    data = {**request, 'role':role, 'catalog':{role:None}, 'assignments':{}}
    (home / 'view.json').write_text(json.dumps({'request':data, 'longModel':model}))
    for language in ('ru', 'en'):
        set_language(language)
        ru = language == 'ru'
        title = title_bar(ru)
        mine = 'Мои настройки' if ru else 'My settings'
        save = 's Сохранить изменения · Esc Отмена' if ru else 's Save changes · Esc Cancel'
        denied = 'Нет права записи' if ru else 'No write access'
        command('agent-models')
        visible([title])
        os.write(master, b'\r')
        visible([mine+' · p'])
        os.write(master, b'm')
        wait_for(lambda: '› '+model in ''.join(screen(terminal)), 'long model option')
        os.write(master, b'\r')
        visible([save])
        draft = ''.join(screen(terminal))
        assert role in draft and model in draft and mine in draft
        mode = folder.stat().st_mode & 0o777
        folder.chmod(0o500)
        try:
            os.write(master, b's')
            wait_for(lambda: denied in ''.join(screen(terminal)) and save in screen(terminal), denied)
            failed = ''.join(screen(terminal))
            assert ('Сохранено' if ru else 'Saved') not in failed
            assert save in failed and mine in failed and role in failed and model in failed
            assert {p:p.read_bytes() for p in folder.iterdir()} == previous
        finally:
            folder.chmod(mode)
        os.write(master, b'\x1b')
        visible([title])
        os.write(master, b'\x1b')
        wait_for(lambda: title not in screen(terminal), 'closed long name view')
    assert starts() == before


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
        set_language(language)
        ru = language == 'ru'
        title = title_bar(ru)
        label = 'Модель' if ru else 'Model'
        mine = 'Мои настройки' if ru else 'My settings'
        save = 's Сохранить изменения · Esc Отмена' if ru else 's Save changes · Esc Cancel'
        previous = path.read_bytes() if path.exists() else None
        view = {'request': {**data,'role':role},'edit':True}
        (home / 'view.json').write_text(json.dumps(view))
        command('agent-models')
        group_source = 'Проект · Группа: strong' if ru else 'Project · Group: strong'
        owner = 'Проект · Роль' if ru else group_source
        visible([title,'› '+role,*field(label+': demo/extended', group_source), *field('Thinking: max', owner)])
        key(b'\r', ('Агент' if ru else 'Agent')+': '+role, 'Сейчас' if ru else 'Current')
        visible([mine+' · p'])
        enter, esc, up, down = (b'\x1b[13u', b'\x1b[27u', b'\x1bOA', b'\x1bOB') if ru else (b'\r', b'\x1b', b'\x1b[A', b'\x1b[B')
        empty = 'Не задано' if ru else 'Not set'
        visible(['› '+label+': '+empty+' · m'])
        key(down, '› Thinking: '+empty+' · t')
        key(enter, '› off')
        key(esc, '› Thinking: '+empty+' · t')
        key(up, '› '+label+': '+empty+' · m')
        key(enter, '› demo/alpha')
        key(esc, '› '+label+': '+empty+' · m')
        choose(b'm',['demo/alpha'])
        key(b'\r','Несовместимый Thinking' if ru else 'Incompatible Thinking')
        visible(['Сохранение недоступно · Esc Отмена' if ru else 'Save disabled · Esc Cancel'])
        visible(['› '+label+': demo/alpha · m'])
        visible(field(label+': demo/alpha','Мои настройки · Роль' if ru else 'Personal · Role'))
        visible(field('Thinking: max', owner))
        assert 'high' in ''.join(screen(terminal))
        key(b's',mine+' · p')
        assert (path.read_bytes() if path.exists() else None) == previous
        if ru:
            choose(b't',['off','minimal','low','medium','high'])
            assert not any(line.strip()=='max' for line in screen(terminal))
        else:
            choose(b'm',['demo/alpha ✓','demo/beta','demo/extended'])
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
    (home / 'view.json').write_text(json.dumps({'request':data,'edit':True}))
    command('agent-models')
    def focus(seq, name):
        os.write(master, seq)
        wait_for(lambda: any(line.startswith(name.ljust(21)+'demo/extended') if wide else line==name for line in screen(terminal)), name)
    focus(b'', '▾ strong · 2')
    project = 'Project · Group: strong' if wide else 'Project · strong'
    visible([*record('▾ strong · 2', 'demo/extended', 'max', project, project),
             *record('  › architect', 'demo/alpha ◆', 'high ◆', 'Personal · Role', 'Personal · Role'),
             *record('    code-reviewer', 'demo/extended', 'max', 'Personal · Role', project)], True)
    focus(b'arch', '▾ strong · 1 / 2')
    focus(b'\x1b[A', '› ▾ strong · 1 / 2')
    key(b'\r','Group: strong','Current')
    visible(['› Model: Not set · m'])
    key(b'\x1b[B', '› Thinking: Not set · t')
    key(b'\r','› off')
    key(b'\x1b', '› Thinking: Not set · t')
    visible(['code-reviewer'])
    key(b'u', '› Remove override · architect')
    key(b'\x1b[B', '› Remove override · code-reviewer')
    key(b'\x1b', 'Group: strong')
    choose(b'm',['demo/alpha'])
    key(b'\r','Incompatible Thinking')
    focus(b'\x1b', '› ▾ strong · 1 / 2')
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
        set_language(language)
        ru = language == 'ru'
        title = title_bar(ru)
        mine = 'Мои настройки' if ru else 'My settings'
        shared = 'Общие настройки проекта' if ru else 'Project settings'
        audience = 'Все участники проекта' if ru else 'All project participants'
        git = 'Git может показать изменение файла.' if ru else 'Git may show this file as changed.'
        publication = 'Коллеги получат его после публикации.' if ru else 'Others receive it after publication.'
        confirm = 'Enter Сохранить изменения · Esc Назад' if ru else 'Enter Save changes · Esc Back'
        previous = path.read_bytes() if path.exists() else None
        view = {'request':request, 'edit':True}
        (home / 'view.json').write_text(json.dumps(view))
        command('agent-models')
        visible([title, '› architect'])
        key(b'\r' if ru else b'g', mine+' · p')
        key(b'm', '› demo/alpha ✓' if ru else '› demo/alpha')
        key(b'\x1b[B', '› demo/beta')
        key(b'\r', 's Сохранить изменения · Esc Отмена' if ru else 's Save changes · Esc Cancel')
        key(b'p', '› ✓ '+mine)
        key(b'\x1b[B', '› '+shared)
        key(b'\r', mine, '→ '+shared, 'Несохранённые правки будут потеряны.' if ru else 'Unsaved changes will be lost.')
        visible(['› Остаться и продолжить правку' if ru else '› Keep editing'])
        key(b'\x1b[B', '› Отменить правки и перейти' if ru else '› Discard changes and switch')
        key(b'\r', '› '+shared+' · p', audience, git, publication)
        key(b't', '› off')
        key(b'\r', 's Сохранить изменения · Esc Отмена' if ru else 's Save changes · Esc Cancel')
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
        set_language(language)
        ru = language == 'ru'
        enter, esc, down = (b'\x1b[13u', b'\x1b[27u', b'\x1bOB') if ru else (b'\r', b'\x1b', b'\x1b[B')
        title = title_bar(ru)
        mine = 'Мои настройки' if ru else 'My settings'
        agent = 'Агент: architect · Модель' if ru else 'Agent: architect · Model'
        saved = '› Уже сохранено: Следовать Pi' if ru else '› Already saved: Follow Pi'
        draft = 'Мой черновик: demo/beta' if ru else 'My draft: demo/alpha'
        edit = 's Сохранить изменения · Esc Отмена' if ru else 's Save changes · Esc Cancel'
        view = {'request':request, 'edit':True}
        (home / 'view.json').write_text(json.dumps(view))
        command('agent-models')
        visible([title, '› architect'])
        key(enter, mine+' · p')
        key(b'm', '› demo/alpha ✓' if ru else '› demo/alpha')
        if ru: key(down, '› demo/beta')
        key(enter, edit)
        external = json.loads(path.read_text())
        external['roles']['architect']['model'] = 'pi'
        path.write_text(json.dumps(external))
        current = path.read_bytes()
        key(b's', mine, agent, saved, draft)
        key(esc, edit)
        assert path.read_bytes() == current
        key(b's', mine, agent, saved, draft)
        if ru: key(down, '› '+draft)
        key(enter, ('Сохранено' if ru else 'Saved')+' · '+mine)
        if ru: external['roles']['architect']['model'] = 'demo/beta'
        assert json.loads(path.read_text()) == external
        key(esc, title)
        os.write(master, b'\x1b')
        wait_for(lambda: title not in screen(terminal), 'closed conflict card')
    assert starts() == before
    unchanged()


def verify_language(peer):
    before = starts()
    output = bytearray()
    def other(seq, expected):
        if seq: os.write(peer, seq)
        wait_for(lambda: expected in screen(output), expected, peer, output)
    root = Path.cwd()
    project = root / '.pi' / 'agent-models.json'
    old = project.read_bytes()
    personal = {p:p.read_bytes() for p in (language_file.parent / 'projects').iterdir()}
    data = {**request, 'catalog': {'architect': 'strong', 'code-reviewer': 'strong'}}
    del data['role']
    (home / 'view.json').write_text(json.dumps({'request':data, 'edit':True}))
    enter, esc, up, down = b'\x1b[13u', b'\x1b[27u', b'\x1bOA', b'\x1bOB'
    def key(seq, line):
        os.write(master, seq)
        visible([line])
    language_file.unlink()
    command('agent-models')
    def row(seq, name):
        os.write(master, seq)
        wait_for(lambda: has_row(terminal, name), name)
    visible([title_bar(False)])
    row(b'\x1bOD', '› ▸ strong · 2')
    row(b'rev', '  › code-reviewer')
    row(up, '› ▾ strong · 1 / 2')
    key(enter, 'Group: strong')
    visible(['architect'])
    row(esc, '› ▾ strong · 1 / 2')
    row(down, '  › code-reviewer')
    key(enter, 'Agent: code-reviewer')
    key(b'm', '› demo/alpha')
    key(b'zzz', 'No matches')
    visible([search_bar(False, 'zzz'), 'No matches', rule, 'Esc Back'])
    key(b'\x15', '› demo/alpha')
    key(b'demo', search_bar(False, 'demo'))
    key(down, '› demo/beta')
    key(esc, 'Current')
    key(b'm', '› demo/beta')
    visible([search_bar(False, 'demo')])
    visible(['demo/extended ✓'])
    key(esc, 'Current')
    key(b'p', '› ✓ My settings')
    key(down, '› Project settings')
    key(enter, 'Git may show this file as changed.')
    key(b'\t', '› Tab Settings')
    key(enter, '› Language / Язык')
    key(esc, '› Tab Settings')
    key(b'\r', '› Language / Язык')
    key(enter, '› ✓ Auto — English')
    key(down, '› English')
    key(down, '› Русский')
    assert not language_file.exists()
    # A second Pi opened Auto in a different project and a Russian locale.
    command('agent-models', peer)
    other(None, title_bar(True))
    other(b'\t', '› Tab Настройки')
    other(b'\r', '› Language / Язык')
    other(b'\r', '› ✓ Auto — Русский')
    other(b'\x1b[B', '› English')
    other(b'\r', '› Tab Settings')
    os.write(peer, esc)
    wait_for(lambda: has_row(output, '  › architect'), 'peer architect', peer, output)
    os.write(peer, esc)
    wait_for(lambda: title_bar(False) not in screen(output), 'closed peer', peer, output)
    key(enter, '› Already saved: English')
    visible(['My draft: Русский'])
    key(esc, '› Русский')
    assert json.loads(language_file.read_text())['language'] == 'en'
    key(enter, '› Already saved: English')
    key(down, '› My draft: Русский')
    key(enter, '› Tab Настройки')
    visible(['Git может показать изменение файла.'])
    assert json.loads(language_file.read_text())['language'] == 'ru'
    command('agent-models', peer)
    other(None, title_bar(True))
    other(b'\t', '› Tab Настройки')
    other(enter, '› Language / Язык')
    other(enter, '› ✓ Русский')
    key(esc, '› Общие настройки проекта · p')
    visible(['↑↓ Выбор · Enter Открыть'])
    row(esc, '  › code-reviewer')
    visible([search_bar(True, 'rev')])
    row(b'\x15', '› ▸ strong · 2')
    os.write(master, esc)
    wait_for(lambda: not has_row(terminal, '› ▸ strong · 2'), 'closed language view')
    command('agent-models')
    visible([title_bar(True)])
    key(b'\t', '› Tab Настройки')
    key(enter, '› Language / Язык')
    key(enter, '› ✓ Русский')
    key(up, '› English')
    key(up, '› Auto — English')
    key(enter, '› Tab Settings')
    visible(['Agents · Next launch'])
    assert json.loads(language_file.read_text())['language'] == 'auto'
    row(esc, '  › architect')
    os.write(master, esc)
    wait_for(lambda: title_bar(False) not in screen(terminal), 'closed Auto view')
    assert project.read_bytes() == old
    assert {p:p.read_bytes() for p in (language_file.parent / 'projects').iterdir()} == personal
    assert starts() == before
    unchanged()


def verify_reset():
    before = starts()
    root = Path.cwd().resolve()
    digest = hashlib.sha256(str(root).encode('utf-8')).hexdigest()
    personal = language_file.parent / 'projects' / (digest+'.json')
    data = json.loads(personal.read_text())
    for ru, role in [(True, 'code-reviewer'), (False, 'architect')]:
        set_language('ru' if ru else 'en')
        enter, esc = (b'\x1b[13u', b'\x1b[27u') if ru else (b'\r', b'\x1b')
        title = title_bar(ru)
        mine = 'Мои настройки' if ru else 'My settings'
        command('agent-models')
        visible([title])
        os.write(master, role.encode())
        wait_for(lambda: has_row(terminal, '  › '+role), role)
        os.write(master, enter)
        visible([mine+' · p'])
        os.write(master, b'r')
        visible(['s Сохранить изменения · Esc Отмена' if ru else 's Save changes · Esc Cancel'])
        os.write(master, b's')
        visible([('Сохранено' if ru else 'Saved')+' · '+mine])
        del data['roles'][role]
        assert json.loads(personal.read_text()) == data
        os.write(master, esc)
        wait_for(lambda: has_row(terminal, '  › '+role), role)
        os.write(master, esc)
        wait_for(lambda: title not in screen(terminal), 'closed reset view')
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
                            env=dict(os.environ, TERM='xterm-256color', LC_ALL='en_US.UTF-8', **({} if wide else {'NO_COLOR':'1'})))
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
    verify_long_write_errors()
    verify_shared()
    verify_conflicts()
    other = home / 'other'
    (other / '.pi' / 'agents').mkdir(parents=True)
    (other / 'sub').mkdir()
    (home / 'ready').unlink()
    peer, peer_slave = pty.openpty()
    try:
        fcntl.ioctl(peer_slave, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
        children.append(subprocess.Popen(main.args, cwd=other / 'sub', stdin=peer_slave,
                                         stdout=peer_slave, stderr=peer_slave, start_new_session=True,
                                         env=dict(os.environ, TERM='xterm-256color', NO_COLOR='1', LC_ALL='ru_RU.UTF-8')))
        wait_for(lambda: (home / 'ready').exists(), 'second project ready', peer, bytearray())
        time.sleep(.5)
        verify_language(peer)
        assert not (other / '.pi' / 'agent-models.json').exists()
    finally:
        os.close(peer)
        os.close(peer_slave)
    verify_reset()
    assert (home / 'requests').read_text() == ''
    print(f'{cols} columns: RU/EN sources, catalog, keyboard, errors, long-ID write failures, personal saves, shared scope and confirmation, group cancellation, conflict choices, cross-project language, alternate keys, reset, high/max repairs; main, agent and unrelated argv unchanged')
finally:
    for child in children:
        child.terminate()
        try: child.wait(3)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
    os.close(master)
    os.close(slave)
