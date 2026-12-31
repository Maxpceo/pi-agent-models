"""Exercise the visible Pi terminal and two live sessions, never a prompt."""

import codecs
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
import unicodedata
from pathlib import Path


home = Path.home()
report_read, report_write = os.pipe()
reports = os.fdopen(report_read, 'r')
source_env = dict(LAB_REPORT=str(report_write), PI_AGENT_MODELS_SESSION_OVERLAY='stale')
mode, width, extension, launcher, *flags = sys.argv[1:]
pi = ["node", os.environ["PI_BIN"]]
request = json.loads((home / "request.json").read_text())
rows, cols = 30, int(width)
wide = cols == 83
assert mode in ("regular", "fullscreen")
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def starts():
    return [json.loads(row) for row in (home / "argv").read_text().splitlines()]


# Interpret Pi's cursor movements and erases, not historical scrollback or events.
def screen(raw, indent=False):
    lines, _ = frame(raw)
    lines = [
        line.split("│", 2)[1][2 if cols >= 66 else 1 :].rstrip()
        if line.count("│") == 2
        else line
        for line in lines
    ]
    return lines if indent else [line.lstrip() for line in lines]


# Keep one screen per PTY and apply only the new terminal output.
frames = {}


def frame(raw):
    previous, x, y, bg, grid, backgrounds = frames.get(
        id(raw), (0, 0, 0, None, None, None)
    )[:6]
    if grid is None:
        grid = [[" "] * cols for _ in range(rows)]
        backgrounds = [[None] * cols for _ in range(rows)]
    # Commit only complete characters and escape sequences. A redraw can
    # split even the OSC terminator across reads.
    data, _ = codecs.utf_8_decode(raw[previous:])
    for match in re.finditer(
        r"\x1b\].*?(?:\x07|\x1b\\)|\x1b\[([0-?]*)[ -/]*([@-~])|.", data, re.S
    ):
        ch, args, op = match.group(0), match.group(1), match.group(2)
        if ch == "\x1b" and data[match.end() : match.end() + 1] in ("", "[", "]"):
            break
        previous += len(ch.encode())
        if ch.startswith("\x1b]"):
            continue
        if op:
            params = [int(n) if n.isdigit() else 0 for n in args.split(";")]
            n = params[0] or 1
            if op == "m":
                if params[:2] == [48, 2]:
                    bg = tuple(params[2:5])
                elif 40 <= n <= 49 or 100 <= n <= 107 or params == [0]:
                    bg = None
            if op == "A":
                y = max(0, y - n)
            if op == "B":
                y = min(rows - 1, y + n)
            if op == "C":
                x = min(cols - 1, x + n)
            if op == "D":
                x = max(0, x - n)
            if op == "G":
                x = n - 1
            if op in "Hf":
                y, x = (
                    min(rows - 1, n - 1),
                    (params[1] or 1) - 1 if len(params) > 1 else 0,
                )
            if op == "K":
                start = 0 if args == "2" else x
                backgrounds[y][start:] = [None] * (cols - start)
                grid[y][start:] = [" "] * (cols - start)
            if op == "J" and args == "2":
                grid = [[" "] * cols for _ in range(rows)]
                backgrounds = [[None] * cols for _ in range(rows)]
        elif ch == "\r":
            x = 0
        elif ch == "\n" or ch >= " ":
            # Keep continuation cells in the grid, even if a combining mark
            # or ZWJ continuation arrives in a different PTY read.
            if ch != "\n" and 0 < x <= cols:
                base = x - 1
                while base and not grid[y][base]:
                    base -= 1
                if (
                    unicodedata.category(ch) in ("Mn", "Me", "Cf")
                    or grid[y][base].endswith("\u200d")
                    or "\U0001f3fb" <= ch <= "\U0001f3ff"
                ):
                    grid[y][base] += ch
                    continue
            size = 2 if unicodedata.east_asian_width(ch) in "WF" else 1
            if ch == "\n" or x + size > cols:
                if ch != "\n":
                    x = 0
                if y + 1 == rows:
                    backgrounds.pop(0)
                    backgrounds.append([None] * cols)
                    grid.pop(0)
                    grid.append([" "] * cols)
                else:
                    y += 1
            if ch != "\n":
                grid[y][x : x + size] = [ch] + [""] * (size - 1)
                backgrounds[y][x : x + size] = [bg] * size
                x += size
    frames[id(raw)] = previous, x, y, bg, grid, backgrounds, raw
    return ["".join(row).rstrip() for row in grid], backgrounds


def check_split_sequences():
    sample = bytearray()
    for byte in "\x1b[48;2;26;59;61m›\x1b]0;title\x1b\\Ж".encode():
        sample.append(byte)
        lines, colors = frame(sample)
    assert lines[0] == "›Ж" and colors[0][:2] == [(26, 59, 61)] * 2
    sample.extend(b"\x1b[2J")
    lines, colors = frame(sample)
    assert not any(lines) and not any(any(line) for line in colors)
    for byte in "\ré＋🧑‍🎨│".encode():
        sample.append(byte)
        lines, colors = frame(sample)
    assert lines[0] == "é＋🧑‍🎨│" and frames[id(sample)][1] == 6
    sample.extend(("\r" + "x" * cols + "│").encode())
    lines, _ = frame(sample)
    assert lines[0] == "x" * cols and lines[1] == "│"
    frames.clear()


check_split_sequences()


# Pi wraps each redraw in synchronized output. Keep partial redraws off the
# visible screen and inspect every completion, even several in one PTY read.
begin, finish = b"\x1b[?2026h", b"\x1b[?2026l"
pending = {}
menus = {}
backgrounds = {(19, 23, 32), (11, 14, 20), (26, 59, 61), (32, 41, 56), (24, 32, 45)}


def redraws(fd, output, data, navigation=None, observed=None):
    buffer = pending.setdefault(fd, bytearray())
    buffer.extend(data)
    while (end := buffer.find(finish)) >= 0:
        end += len(finish)
        output.extend(buffer[:end])
        del buffer[:end]
        if fd not in menus:
            continue
        lines, colors = frame(output)
        if observed is not None and lines != observed[-1]:
            observed.append(lines)
        if menus[fd] == "opening":
            if not any("╭" in line or "Enlarge window" in line or "Увеличьте панель" in line for line in lines):
                continue
            menus[fd] = "open"
        assert all(cell in backgrounds for row in colors for cell in row), (cols, rows, "uncovered menu")
        if cols < 38 or rows < 16:
            assert "".join(lines).strip() in ("Enlarge window", "Увеличьте панель")
            continue
        assert any("╭" in line and "╮" in line for line in lines)
        assert any("╰" in line and "╯" in line for line in lines)
        if navigation:
            title, badge, focus = navigation
            assert any(title in line and badge in line for line in lines), (cols, rows, "missing card")
            selected = [i for i, line in enumerate(lines) if "›" in line]
            assert len(selected) == 1 and focus in lines[selected[0]], (cols, rows, focus)
            assert (26, 59, 61) in colors[selected[0]]
            assert not any("Working…" in line or "Подождите, идёт обработка…" in line for line in lines)


def check_missing_redraw():
    sample = bytearray()
    fd = -1
    full = begin + b"\x1b[H\x1b[48;2;19;23;32m" + "\r\n".join(
        ["╭" + "─" * (cols - 2) + "╮"] + ["│" + " " * (cols - 2) + "│"] * (rows - 2)
        + ["╰" + "─" * (cols - 2) + "╯"]
    ).encode() + finish
    menus[fd] = "opening"
    redraws(fd, sample, full[:-1])
    assert not sample
    redraws(fd, sample, full[-1:])
    assert menus[fd] == "open"
    for invalid in [begin + b"\x1b[2J" + finish, full.replace(b"19;23;32", b"1;2;3")]:
        try:
            redraws(fd, sample, invalid + full)
        except AssertionError as error:
            assert error.args == ((cols, rows, "uncovered menu"),)
            assert pending[fd] == full
            redraws(fd, sample, b"")
        else:
            raise AssertionError("missed an intermediate redraw")
    del menus[fd], pending[fd], frames[id(sample)]


check_missing_redraw()


def wait_for(predicate, label, fd=master, output=None, navigation=None, observed=None, timeout=10):
    if output is None:
        output = terminal
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if select.select([fd], [], [], 0.05)[0]:
            redraws(fd, output, os.read(fd, 65536), navigation, observed)
        if fd in menus:
            if begin in pending.get(fd, b""):
                continue
            view = text(output)
            if "Working…" in view or "Подождите, идёт обработка…" in view:
                continue
        if predicate():
            return
    raise RuntimeError(
        "Terminal expectation timed out: " + re.sub(r"/[^ ]+", "<path>", label)[:72]
    )


def command(name, fd=master):
    if name == "agent-models":
        menus[fd] = "opening"
    os.write(fd, ("/" + name).encode())
    time.sleep(0.12)
    os.write(fd, b"\r")


def visible(expected, indent=False):
    def contains():
        lines = screen(terminal, indent)
        return any(lines[i : i + len(expected)] == expected for i in range(len(lines)))

    wait_for(contains, expected[0])


def title_bar(ru, count=2):
    if wide:
        title = "Модели агентов" if ru else "Agent models"
    else:
        title = ("Агенты" if ru else "Agents") + (" " + str(count) if count else "")
    button = "Tab Разделы" if ru else "Tab Sections"
    return title.ljust((73 if wide else 34) - len(button)) + button


def field(label, source):
    return [label.ljust(73 - len(source)) + source] if wide else [label, source]


def check_palette():
    _, colors = frame(terminal)
    cells = frames[id(terminal)][4]
    edges = [
        colors[i][cols - row[::-1].index("│") - 2]
        for i, row in enumerate(cells)
        if row.count("│") == 2
    ]
    assert edges and set(edges) == {(19, 23, 32)}, edges
    assert any((26, 59, 61) in row for row in colors)


def text(output=None):
    return "\n".join(screen(terminal if output is None else output))


def key(seq, *expected, unchanged=False, navigation=None, observed=None):
    previous = len(terminal)
    if seq:
        os.write(master, seq)

    def seen():
        if seq and not unchanged and len(terminal) == previous:
            return False
        view = text().replace("\n", "")
        return all(
            word in view or word in text().replace("\n", " ") for word in expected
        )

    wait_for(seen, " / ".join(expected), navigation=navigation, observed=observed)


def ignored_keys(*sequences, then):
    # A no-op need not repaint. Wait for the next command's visible transition
    # and reject any other screen along the way, even in the same PTY read.
    observed = [frame(terminal)[0]]
    for seq in sequences:
        key(seq, unchanged=True, observed=observed)
        assert len(observed) == 1, seq
    key(*then, observed=observed)
    assert len(observed) == 2, sequences


def close(fd=master, output=None):
    assert menus[fd] == "open"
    del menus[fd]
    os.write(fd, esc)
    if output is None:
        output = terminal
    wait_for(lambda: "│" not in "".join(frame(output)[0]), "closed menu", fd, output)


def resize(width, height):
    global cols, rows
    cols, rows = width, height
    frames.clear()
    terminal.clear()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    os.kill(main.pid, signal.SIGWINCH)


enter, esc, up, down, end, pgdn, f2 = (
    b"\r",
    b"\x1b",
    b"\x1bOA",
    b"\x1bOB",
    b"\x1b[F",
    b"\x1b[6~",
    b"\x1bOQ",
)


language_file = home / "profile" / "agent-models" / "settings.json"


def set_language(mode):
    language_file.parent.mkdir(exist_ok=True)
    language_file.write_text(json.dumps({"version": 1, "language": mode}))


def verify_menu():
    before = starts()
    model = {"model": "demo/alpha"}
    shared = request["assignments"]["project"]
    assigned = {**shared, "roles": {"architect": {**model, "thinking": "high"}}}
    for language in ("ru", "en"):
        set_language(language)
        ru = language == "ru"
        role = "Роль" if ru else "Role"
        project = "Проект" if ru else "Project"
        personal = "Мои настройки" if ru else "Personal"
        label = "Модель" if ru else "Model"
        role_source = project + " · " + role
        for assignments, owner, value in [
            ({"project": assigned}, role_source, "demo/alpha"),
            (
                {"project": shared},
                project + (" · Группа: strong" if ru else " · Group: strong"),
                "demo/alpha",
            ),
            (
                {"project": assigned, "personal": {"roles": {"architect": model}}},
                personal + " · " + role,
                "demo/alpha",
            ),
            ({"project": assigned}, role_source, "demo/alpha"),
            (
                {
                    "project": shared,
                    "personal": {"roles": {"architect": {"model": "pi"}}},
                },
                personal + " · " + role + " · Pi",
                "Неизвестно" if ru else "Unknown",
            ),
        ]:
            view = {"request": {**request, "assignments": assignments}}
            (home / "view.json").write_text(json.dumps(view))
            command("agent-models")
            expected = [
                "› architect",
                *field(label + ": " + value, owner),
                *field("Thinking: high", role_source),
            ]
            visible(expected)
            check_palette()
            os.write(master, b"\r")
            visible([("Агент" if ru else "Agent") + ": architect"])
            os.write(master, b"\x1b")
            visible(expected)
            close()
        rules = Path.cwd() / ".pi" / "agent-models.rules.json"
        policy = json.dumps(
            {"version": 1, "deniedModels": ["demo/alpha"], "deniedProviders": []}
        )
        rules.write_text(policy)
        (home / "view.json").write_text(json.dumps({"request": request}))
        command("agent-models")
        blocked = [
            *field(
                label + ": demo/alpha",
                project + (" · Группа: strong" if ru else " · Group: strong"),
            ),
            *field("Thinking: high", role_source),
            "Модель запрещена" if ru else "Model denied",
            ".pi/agent-models.rules.json",
            "Выберите разрешённую модель." if ru else "Choose an allowed model.",
        ]
        visible(["› architect", *blocked])
        os.write(master, b"\r")
        visible(
            [
                ("Агент" if ru else "Agent") + ": architect",
                *blocked,
            ]
        )
        assert screen(terminal)[-2] == ("Esc Назад" if ru else "Esc Back")
        os.write(master, b"\x1b")
        visible(["› architect", *blocked])
        close()
        assert rules.read_text() == policy
        rules.unlink()
    assert starts() == before


def verify_catalog():
    before = starts()
    root = Path.cwd()
    marker = root / ".pi" / "agent-models.json"
    marker.parent.mkdir(exist_ok=True)
    directory = root / ".pi" / "agents"
    directory.mkdir(exist_ok=True)
    base = {
        k: copy.deepcopy(v)
        for k, v in request.items()
        if k not in ("catalog", "project", "role", "cwd")
    }
    base["discovery"] = True
    base["assignments"]["project"]["roles"]["code-review"] = {
        "model": "demo/beta",
        "thinking": "low",
    }
    source = json.dumps({"version": 1, **base["assignments"]["project"]})
    marker.write_text(source)
    for language in ("ru", "en"):
        set_language(language)
        ru = language == "ru"
        title = title_bar(ru)
        label = "Модель" if ru else "Model"
        scope = "Проект" if ru else "Project"
        group = scope + " · strong"
        warning = "Запуск не подтверждён" if ru else "Launch not verified"
        dismiss = "Esc Закрыть" if ru else "Esc Close"
        role = scope + " · " + ("Роль" if ru else "Role")
        (home / "view.json").write_text(json.dumps({"request": base}))
        command("agent-models")
        visible(["Агенты не найдены" if ru else "No agents found"])
        visible([dismiss])
        close()
        for file, name in [("helper", "architect"), ("second", "code-review")]:
            (directory / (file + ".md")).write_text(
                "---\nname: " + name + "\ndescription: test\ngroup: strong\n---"
            )
        (directory / "broken.md").write_text("no frontmatter")
        expected = {p: p.read_bytes() for p in directory.iterdir()}
        command("agent-models")
        visible(
            ["Ошибка описания: broken.md" if ru else "Invalid description: broken.md"]
        )
        key(
            None,
            "▾ strong · 2",
            "›   architect",
            "code-review",
            "demo/beta ◆",
            "high ◆",
            warning,
        )
        check_palette()
        shown = screen(terminal, True)
        if wide:
            index = next(i for i, s in enumerate(shown) if "›   architect" in s)
            assert (
                shown[index]
                == "›   architect".ljust(27) + "demo/alpha".ljust(24) + "high ◆"
            )
            assert shown[index + 1] == " " * 27 + group.ljust(24) + scope
            assert shown[index - 1] == warning and shown[index + 2] == warning
            assert any(
                line.startswith(
                    "    code-review".ljust(27) + "demo/beta ◆".ljust(24) + "low"
                )
                for line in shown
            )
            assert any(
                line.startswith("  ▾ strong · 2")
                and "demo/alpha" in line
                and "low" in line
                for line in shown
            )
        else:
            visible([label.ljust(10) + group, "Thinking  " + scope])
            key(down, "›   code-review")
            visible([label.ljust(10) + scope, "Thinking  " + scope])
            key(up, "›   architect")
        key(b"zzz", "Совпадений нет" if ru else "No matches", "Esc")
        key(b"\x15", "›   architect")
        key(b"rev co", "⌕ rev co▏", "1 / 2", "›   code-review", title)
        assert "architect" not in text()
        key(
            enter,
            ("Агент" if ru else "Agent") + ": code-review",
            label + ": demo/beta ◆",
            "Thinking: low",
            role,
            warning,
            "Проверьте модель и Thinking агента."
            if ru
            else "Verify the child model and Thinking.",
            "Esc Назад" if ru else "Esc Back",
        )
        key(esc, "⌕ rev co▏", "›   code-review")
        key(esc, "›   architect")
        close()
        assert {p: p.read_bytes() for p in directory.iterdir()} == expected
        for path in expected:
            path.unlink()
        directory.rmdir()
        directory.write_text("unreadable as directory")
        command("agent-models")
        visible(["Ошибка чтения каталога" if ru else "Catalog read failed"])
        key(None, "Enter Прочитать снова" if ru else "Enter Reload", dismiss)
        close()
        directory.unlink()
        directory.mkdir()
        assert marker.read_text() == source
    assert starts() == before
    local = home / "profile" / "agent-models"
    digest = hashlib.sha256(str(root.resolve()).encode("utf-8")).hexdigest()
    assert set(local.iterdir()) == {local / "shared", language_file}
    assert (local / "shared" / (digest + ".json")).read_text() == source
    marker.unlink()


def review_pages(ru=False, blocked=False):
    pages = []
    for i in range(1, 80):
        key(pgdn, f"PgUp/PgDn {i}/")
        pages.append(text().replace("\n", ""))
        if f"PgUp/PgDn {i}/{i}" in pages[-1] and re.search(
            rf"PgUp/PgDn {i}/{i}(?!\d)", pages[-1]
        ):
            break
    else:
        raise AssertionError("missing final page")
    key(
        enter,
        "Enlarge" if blocked else "› Сохранить изменения" if ru else "› Save changes",
    )
    return "".join(pages)


def verify_long_write_errors():
    before = starts()
    folder = language_file.parent / "projects"
    previous = {p: p.read_bytes() for p in folder.iterdir()}
    role = "review-" + "x" * 91 + "-last"
    model = "provider-" + "a" * 52 + "/model-" + "b" * 85 + "-last"
    data = {**request, "role": role, "catalog": {role: None}, "assignments": {}}
    (home / "view.json").write_text(json.dumps({"request": data, "longModel": model}))
    for ru in (True, False):
        set_language("ru" if ru else "en")
        mine = "Мои настройки" if ru else "My settings"
        save = "› Сохранить изменения" if ru else "› Save changes"
        command("agent-models")
        key(None, title_bar(ru, None))
        key(enter, mine)
        key(b"m", "› ✓")
        key(b"provider", "› " + model)
        key(enter, "Черновик" if ru else "Draft", mine)
        key(b"s", save)
        key(enter, save, mine, "PgUp/PgDn")
        if not wide:
            pages = review_pages(ru)
            assert role in pages and model in pages
        else:
            assert model in text().replace("\n", "") and role in text().replace(
                "\n", ""
            )
        permissions = folder.stat().st_mode & 0o777
        folder.chmod(0o500)
        try:
            key(enter, "Нет права записи" if ru else "No write access", save, mine)
            assert ("Сохранено" if ru else "Saved") not in text()
            assert {p: p.read_bytes() for p in folder.iterdir()} == previous
        finally:
            folder.chmod(permissions)
        key(esc, "Черновик" if ru else "Draft")
        key(esc, "› Остаться" if ru else "› Stay")
        key(down, "› Отменить" if ru else "› Discard")
        key(enter, title_bar(ru, None))
        close()
    assert starts() == before


def paused_input(seq, prompt):
    acknowledgment = home / "paused-input"
    acknowledgment.unlink(missing_ok=True)
    os.write(master, seq)
    wait_for(lambda: acknowledgment.exists() and acknowledgment.read_bytes() == seq, "paused input delivered")
    assert text().strip() == prompt


def verify_roster():
    before = starts()
    folder = language_file.parent / "projects"
    previous = {p: p.read_bytes() for p in folder.iterdir()}
    set_language("en")
    model = "demo/long"
    names = [f"writer-{i:02}" for i in range(22)] + ["oversize-" + "z" * 5400 + "-last"]
    data = {**request, "catalog": dict.fromkeys(names, "bulk"), "assignments": {}}
    del data["role"]
    (home / "view.json").write_text(json.dumps({"request": data, "longModel": model}))
    command("agent-models")
    key(None, "›   writer-00")
    key(up, "› ▾ bulk")
    key(enter, "Group: bulk")
    shared = Path.cwd() / ".pi" / "agent-models.json"
    assert not shared.exists()
    if wide:
        key(b"p", "› My settings", "✓")
        key(end, "› Shared project settings")
        key(enter, "Shared project settings")
    key(b"m", "› ✓")
    key(b"long", "› demo/long")
    key(enter, "Draft")
    key(end, "› Back")
    key(up, "› Save changes", "Draft")
    key(enter, "23 of 23", "Enlarge")
    key(pgdn, "PgUp/PgDn 1/")
    key(enter, "Enlarge")
    key(enter, "Enlarge", unchanged=True)
    assert not shared.exists()
    key(pgdn, "PgUp/PgDn 1/")
    assert not shared.exists()
    assert {p: p.read_bytes() for p in folder.iterdir()} == previous
    key(enter, "Enlarge")
    pages = review_pages(blocked=True)
    key(enter, "Enlarge", unchanged=True)
    if wide:
        key(
            None,
            "Shared project settings",
            str(shared),
            "File to change:",
        )
    assert not shared.exists()
    assert all(name in pages for name in names[:-1]) and names[-1] in "".join(
        re.findall(r"Agent 23/23(oversize-[z]+|[z]+-last|[z]+)Enter Summary", pages)
    )
    assert {p: p.read_bytes() for p in folder.iterdir()} == previous
    resize(37, 20)
    key(None, "Enlarge")
    paused_input(enter, "Enlarge window")
    paused_input(esc, "Enlarge window")
    resize(int(width), 30)
    key(None, "23 of 23", "Enlarge")
    key(esc, "Draft")
    assert not shared.exists()
    assert {p: p.read_bytes() for p in folder.iterdir()} == previous
    key(esc, "› Stay", "Discard unsaved changes?")
    key(down, "› Discard and leave")
    key(enter, "writer-00")
    assert not shared.exists()
    assert {p: p.read_bytes() for p in folder.iterdir()} == previous
    key(None, title_bar(False, 23))
    close()
    assert starts() == before


def discovered(data, identity):
    payload = {k: v for k, v in data.items() if k not in ("catalog", "project")}
    payload["discovery"] = True
    view = {"request": payload, "edit": True, "expectedProject": identity}
    (home / "view.json").write_text(json.dumps(view))
    return payload


def write_agents(root):
    for role in ("architect", "code-reviewer"):
        (root / ".pi" / "agents" / (role + ".md")).write_text(
            f"---\nname: {role}\ndescription: test\ngroup: strong\n---"
        )


def verify_personal():
    root = Path.cwd().resolve()
    digest = hashlib.sha256(str(root).encode("utf-8")).hexdigest()
    path = home / "profile" / "agent-models" / "projects" / (digest + ".json")
    write_agents(root)
    data = {
        **request,
        "assignments": {
            "project": {
                "groups": {"strong": {"model": "demo/extended", "thinking": "max"}},
                "roles": {"architect": {"thinking": "max"}},
            }
        },
    }
    for language, role in [("ru", "architect"), ("en", "code-reviewer")]:
        set_language(language)
        ru = language == "ru"
        label = "Модель" if ru else "Model"
        mine = "Мои настройки" if ru else "My settings"
        save = "› Сохранить изменения" if ru else "› Save changes"
        previous = path.read_bytes() if path.exists() else None
        payload = discovered({**data, "role": role}, digest)
        command("agent-models")
        group_source = "Проект · Группа: strong" if ru else "Project · Group: strong"
        owner = "Проект · Роль" if ru else group_source
        visible(
            [
                "› " + role,
                *field(label + ": demo/extended", group_source),
                *field("Thinking: max", owner),
            ]
        )
        key(b"\x1b[13u", mine, "› " + label, "Сейчас" if ru else "Now")
        key(down, "› Thinking")
        key(enter, "› ✓")
        key(esc, "› Thinking")
        key(up, "› " + label)
        key(enter, "› ✓")
        key(esc, "› " + label)
        key(b"m", "› ✓")
        key(b"alpha", "› demo/alpha")
        key(
            enter,
            "Несовместимый Thinking" if ru else "Incompatible Thinking",
            "high",
            "max",
            "demo/alpha",
            owner,
        )
        key(b"s", "› Сохранить изменения" if ru else "› Save changes")
        key(enter, mine, unchanged=True)
        assert (path.read_bytes() if path.exists() else None) == previous
        key(b"t" if ru else b"m", "› ✓" if ru else "› ✓ demo/alpha")
        assert (path.read_bytes() if path.exists() else None) == previous
        if ru:
            key(end, "› high")
            assert not any(line.strip() == "max" for line in screen(terminal))
        else:
            key(esc, "demo/extended", "› ✓ demo/alpha")
            key(down, "› demo/beta")
            key(end, "› demo/extended")
        key(enter, "Черновик" if ru else "Draft")
        key(b"s", save)
        key(enter, "Enter Сохранить" if ru else "Enter Save")
        summary = text()
        ignored_keys(b"r", b"\x1b[13;1:2u", then=(pgdn, "PgUp/PgDn 1/"))
        key(enter, save)
        assert text() == summary
        assert (path.read_bytes() if path.exists() else None) == previous
        key(enter, ("Сохранено" if ru else "Saved") + " · " + mine)
        key(esc, title_bar(ru, None))
        close()
        expected = ["demo/alpha", "high"] if ru else ["demo/extended", "max"]
        previous_count = len(starts())
        result = subprocess.run(
            ["/bin/bash", launcher, *flags],
            input=json.dumps(payload),
            env=dict(os.environ, EXPECTED_PROJECT=digest),
            text=True,
            capture_output=True,
            timeout=12,
            check=True,
        )
        reply = json.loads((home / "reply").read_text())
        assert reply["role"] == role and reply["model"]["scope"] == "personal"
        assert reply["thinking"]["source"] == ("role" if ru else "group")
        assert starts()[previous_count:] == [
            flags + ["--model", expected[0], "--thinking", expected[1]]
        ]
        state = next(
            v["data"]
            for v in map(json.loads, result.stdout.splitlines())
            if v.get("command") == "get_state"
        )
        assert [
            state["model"]["provider"] + "/" + state["model"]["id"],
            state["thinkingLevel"],
        ] == expected
    assert json.loads(path.read_text()) == {
        "version": 1,
        "groups": {},
        "roles": {
            "architect": {"model": "demo/alpha", "thinking": "high"},
            "code-reviewer": {"model": "demo/extended"},
        },
    }
    # A filtered list still opens the full group. Cancel without rotating either version.
    snapshot = path.read_bytes()
    backup = Path(str(path) + ".bak")
    previous_copy = backup.read_bytes()
    del data["role"]
    discovered(data, digest)
    command("agent-models")
    key(
        None,
        "›   architect",
        "code-reviewer",
        "demo/alpha ◆",
        "high ◆",
        "My settings",
    )
    key(b"arch", "1 / 2")
    key(up, "› ▾ strong · 1 / 2")
    key(enter, "Group: strong", "› Model", "code-reviewer")
    key(down, "› Thinking")
    key(enter, "› ✓ Use project Thinking")
    key(esc, "› Thinking")
    key(b"u", "› Remove override · architect")
    key(down, "› Remove override · code-reviewer")
    key(esc, "Group: strong", "› Reset and Pi defaults")
    key(b"m", "› ✓")
    key(b"alpha", "› demo/alpha")
    key(enter, "Incompatible Thinking")
    key(esc, "› Stay")
    key(down, "› Discard and leave")
    key(enter, "› ▾ strong · 1 / 2")
    key(esc, "›   architect")
    close()
    assert path.read_bytes() == snapshot and backup.read_bytes() == previous_copy
    unchanged()


def outside_git(ru):
    return "Изменится общий файл настроек проекта." if ru else "The shared project settings file will change."


def verify_shared():
    def check_notices():
        # Only the verified path may contain words such as Git or public.
        notices = "".join(screen(terminal, indent=True)).replace(str(path), "")
        assert not re.search("Git|publi|публикац", notices, re.I)

    root = Path.cwd().resolve()
    path = root / ".pi" / "agent-models.json"
    local = home / "profile" / "agent-models"
    personal = {p: p.read_bytes() for p in (local / "projects").iterdir()}
    before = starts()
    for ru in (True, False):
        set_language("ru" if ru else "en")
        mine = "Мои настройки" if ru else "My settings"
        shared = "Общие настройки проекта" if ru else "Shared project settings"
        audience = "Для всех пользователей этого проекта." if ru else "For everyone using this project."
        address = "Изменится файл:" if ru else "File to change:"
        confirm = "› Сохранить изменения" if ru else "› Save changes"
        previous = path.read_bytes() if path.exists() else None
        discovered(request, hashlib.sha256(str(root).encode()).hexdigest())
        command("agent-models")
        key(None, "› architect")
        key(enter if ru else b"g", mine)
        key(b"m", "› ✓")
        key(b"beta", "› demo/beta")
        key(enter, "Черновик" if ru else "Draft")
        key(b"p", "› " + mine, "✓")
        key(end, "› " + shared, audience)
        check_notices()
        key(
            enter,
            mine,
            shared,
            "потеряны." if ru else "will discard them.",
        )
        key(
            down,
            "› Отменить правки и перейти" if ru else "› Discard changes and switch",
        )
        key(enter, shared, outside_git(ru))
        check_notices()
        key(b"t", "› ✓", outside_git(ru))
        check_notices()
        key(b"\x1b[H", "› Использовать Thinking" if ru else "› Use Pi’s default Thinking")
        key(down, "› Снять назначение" if ru else "› Remove Thinking override")
        key(down, "› off")
        key(enter, "Черновик" if ru else "Draft")
        key(b"s", confirm)
        key(enter, confirm, shared, address, str(path))
        check_notices()
        if not ru:
            key(None, "architect", "code-reviewer", "of 2")
        summary = text()
        assert "↑↓" not in summary
        if not ru:
            assert summary.index("→ code-reviewer") < summary.index("= architect")
        ignored_keys(
            up, down, b"\x1b[D", b"\x1b[C", b"\x1b[H", end, b"\t",
            b"s", b"m", b"t", b"p", b"r", b"u", then=(pgdn, "PgUp/PgDn 1/"),
        )
        ignored_keys(b"u", b"r", then=(b"\x1b[5~", confirm))
        assert text() == summary
        key(pgdn, "PgUp/PgDn 1/")
        if not ru and wide:
            # The summary keeps the exception; F2 shows its unchanged details.
            key(None, "F2 ▸ Unchanged", "code-reviewer")
            folded = text()
            assert "architect" not in folded
            key(f2, "F2 ▾ Unchanged", "architect", "high")
            assert text().index("code-reviewer") < text().index("architect")
            key(f2, "F2 ▸ Unchanged")
            assert text() == folded
        key(enter, confirm)
        assert text() == summary
        assert (path.read_bytes() if path.exists() else None) == previous
        key(enter, ("Сохранено" if ru else "Saved") + " · " + shared)
        key(esc, title_bar(ru, None))
        close()
        data = json.loads(path.read_text())
        assert data["roles"]["architect"] == {"thinking": "off"}
        assert data["groups"]["strong"] == {
            "model": "demo/alpha",
            "thinking": "low" if ru else "off",
        }
        assert {p: p.read_bytes() for p in (local / "projects").iterdir()} == personal
    assert starts() == before
    unchanged()


def external_change(ru):
    return ("Файл изменился. При сохранении эти изменения будут потеряны." if ru else
            "The file has changed. Saving would overwrite other changes.")


sizes = [(38, 16), (66, 20), (83, 27), (104, 36), (160, 49)]


def verify_recovery():
    fixture = json.loads((Path(__file__).parent / 'fixtures/shared-recovery.json').read_text())
    rules = Path('.pi/agent-models.rules.json')
    shared = Path('.pi/agent-models.json')
    policy = json.dumps(dict(version=1, deniedProviders=[], deniedModels=['demo/beta']))
    roster = {k: v for k, v in request.items() if k != 'role'}
    roster.update(protocolVersion=2, catalog=dict(architect='strong', writer='strong'),
                  assignments=dict(project=dict(groups=dict(strong=dict(model='demo/alpha', thinking='high')),
                                                roles=dict(architect=dict(model='demo/beta')))))
    def show(catalog):
        data = dict(roster, catalog=catalog)
        (home/'view.json').write_text(json.dumps(dict(request=data, edit=True)))
        command('agent-models')

    before = starts()
    for language in ('ru', 'en'):
        set_language(language)
        ru = language == 'ru'
        retry = '› Повторить чтение файла' if ru else '› Retry reading the file'
        recheck = ('› Повторить проверку правил', 'Перечитать правила и назначения.') if ru else (
            '› Recheck project rules', 'Reload rules and assignments.')
        missing = 'Нет файла правил' if ru else 'No rules file'
        absent = 'Файл правил отсутствует.' if ru else 'No rules file.'
        loaded = 'Правила прочитаны.' if ru else 'Rules loaded.'
        def capture(step):
            lines = frame(terminal)[0]
            assert len(lines) == rows and str(home) not in ''.join(lines)
            if os.environ.get('LAB_FRAMES'):
                print('Recovery frame:', json.dumps(dict(mode=mode, language=language,
                      width=cols, height=rows, step=step, lines=lines), ensure_ascii=False))

        digest = hashlib.sha256(str(Path.cwd().resolve()).encode()).hexdigest()
        personal = language_file.parent / 'projects' / (digest + '.json')
        personal.parent.mkdir(parents=True, exist_ok=True)
        copy_file = language_file.parent / 'shared' / (digest + '.json')
        project = json.dumps(dict(version=1, roles={}, groups=dict(strong=dict(model='demo/alpha', thinking='high'))))
        damaged = '{' + '\n' * 23 + '"version":}'
        agents = '› Агенты' if ru else '› Agents'
        presets = '› Пресеты' if ru else '› Presets'
        first = b'\x1b[H'

        catalog = {
            'architect': 'strong', 'detective': 'standard', 'code-reviewer': 'strong',
            'code-simplifier': 'standard', 'typescript-supervisor': 'standard',
            'test-supervisor': 'cheap', 'documentation-expert': 'cheap',
            'plan-consistency-reviewer': 'cheap', 'plan-dead-zone-reviewer': 'cheap',
            'plan-edge-reviewer': None,
        }
        overrides = json.dumps(dict(version=1, groups={}, roles={
            'code-reviewer': dict(model='openai-codex/gpt-5.3-codex', thinking='xhigh'),
            'documentation-expert': dict(model='anthropic/claude-sonnet-4-6', thinking='off'),
        }))

        def shared_error(step):
            show(catalog)
            key(None, str(shared), retry, 'Ошибка формата в строке 24.' if ru else 'Invalid format on line 24.',
                'Чтение не меняет общий файл и личные настройки.' if ru
                else 'Reading leaves the shared file and your personal settings intact.',
                '8 из 10.' if ru else '8 of 10.',
                'После исправления файла в проекте загрузите его снова.' if ru
                else 'Reload the file once it has been fixed in the project.')
            check_palette()
            capture(step)
            if cols == 38:
                key(pgdn, 'К выбору' if ru else 'Show focus')
                capture(step + '-page')
                key(enter, retry, str(shared))
            key(enter, retry, str(shared), 'Файл всё ещё повреждён.' if ru else 'The file is still damaged.')
            capture(step + '-retry')
            if cols >= 66:
                view = ' '.join(' '.join(frame(terminal)[0]).replace('│', ' ').split())
                explanation = (
                    'Без файла нельзя определить модель или Thinking этих агентов.'
                    if ru else
                    'Their model or Thinking cannot be determined without this file.'
                )
                assert explanation in view
            close()
            assert personal.read_text() == overrides and shared.read_text() == damaged

        def language_roundtrip(section, steps, step):
            original = frame(terminal)[0]
            key(b'\t', section)
            for _ in range(steps):
                key(down)
            key(None, '› Language / Язык')
            capture(step + '-settings')
            key(enter, 'Language / Язык', 'Auto', '→')
            capture(step + '-language')
            key(esc, '› Language / Язык')
            key(esc)
            assert frame(terminal)[0] == original, step
            # The full agent list can contain the absolute temporary project path.
            if section == presets:
                capture(step + '-return')

        def independent_agents(tag):
            settings = json.dumps(dict(version=2, groups={}, permanent=None,
                roles=dict(reviewer=dict(model='demo/alpha', thinking='high'),
                           writer=dict(model='demo/extended', thinking='off')),
                presets={name.lower(): dict(name=name, groups={}, roles={}) for name in ('Atlas', 'Orion')}))
            personal.write_text(settings)
            show(dict(architect='strong', reviewer='strong', writer='strong'))
            key(None, retry, str(shared), '1 из 3.' if ru else '1 of 3.')
            expected = ['Можно запустить без этого файла' if ru else 'Available without this file',
                        'reviewer · demo/alpha · high', 'writer · demo/extended · off']
            visible_rows = []
            for page in range(3):
                if page:
                    key(pgdn)
                capture(f'{tag}-available-{page}')
                visible_rows.extend(screen(terminal))
                if all(label in visible_rows for label in expected):
                    break
            assert all(label in visible_rows for label in expected), (tag, cols, language)
            key(down, '›   architect')
            key(b'er', '›   reviewer', 'er▏')
            key(down, '›   writer', 'er▏')
            language_roundtrip(agents, 3, tag + '-filtered')
            key(b'\t', agents)
            key(down, presets)
            key(enter, '› ＋')
            key(end, '› Отменить все настройки' if ru else '› Clear all session settings')
            key(up, 'Orion', '› ▸')
            language_roundtrip(presets, 2, tag + '-library')
            key(esc, retry, str(shared))
            key(down, '›   writer', 'er▏')
            key(first, retry, 'Esc Выход' if ru else 'Esc Exit')
            close()
            assert personal.read_text() == settings and shared.read_text() == damaged
            personal.unlink()

        for w, h in sizes:
            resize(w, h)
            rules.write_text('{' + '\n' * 7 + '"version":}')
            show(roster['catalog'])
            key(None, retry, str(rules), 'Ошибка формата в строке 8.' if ru else 'Invalid format on line 8.')
            check_palette()
            capture('broken')
            key(b'\t', '› Агенты' if ru else '› Agents')
            capture('sections')
            key(esc, retry, str(rules))
            capture('return')
            rules.write_text('{}')
            key(enter, retry, 'Ошибка формата.' if ru else 'Invalid format.')
            capture('failed')
            rules.write_text(policy)
            key(enter, '›   architect', 'Не запустятся: 1 из 2.' if ru else 'Cannot launch: 1 of 2.')
            capture('repaired')
            assert rules.read_text() == policy
            close()

            shared.write_text('{')
            rules.write_text('{}')
            show(roster['catalog'])
            key(None, retry, str(shared))
            capture('both')
            key(down, retry, str(rules))
            capture('rules-focus')
            rules.unlink()
            key(enter, retry, absent, str(shared))
            capture('assignments')
            assert shared.read_text() == '{' and not rules.exists()
            shared.unlink()
            key(enter, '›   architect', missing if w == 38 or (ru and w == 66) else absent)
            capture('absent')
            close()

            # A corrupt optional file is not an absent file, even without a copy.
            copy_file.unlink(missing_ok=True)
            shared.write_text(damaged)
            personal.write_text(overrides)
            shared_error('no-copy')
            assert shared.read_text() == damaged and not copy_file.exists()
            shared.write_text(project)
            show(roster['catalog'])
            key(None, '›   architect', 'demo/alpha', 'high')
            capture('view-only')
            close()
            assert shared.read_text() == copy_file.read_text() == project
            shared.write_text(damaged)
            shared_error('verified-copy')
            assert copy_file.read_text() == project
            personal.unlink()
            for with_rules in (False, True):
                tag = 'with-rules' if with_rules else 'without-rules'
                if with_rules:
                    rules.write_text(policy)
                independent_agents(tag)
                show(roster['catalog'])
                key(None, retry, str(shared))
                capture(tag + '-copy')
                key(down, '›   architect')
                key(b'ri', '›   writer', 'ri▏')
                language_roundtrip(agents, 3, tag + '-agents')
                key(b'\t', agents)
                key(down, presets)
                key(enter, '› ＋')
                language_roundtrip(presets, 2, tag + '-presets')
                key(esc, retry, str(shared))
                key(down, '›   writer', 'ri▏')
                key(esc, '›   architect')
                key(first, retry)
                key(enter, retry, str(shared))
                capture(tag + '-copy-retry')
                assert shared.read_text() == damaged and copy_file.read_text() == project
                if not with_rules:
                    close()
                    continue
                rules.write_text('{}')
                key(enter, retry, str(shared))
                key(b'\t', agents)
                key(end, *recheck)
                capture('settings-retry')
                rules.write_text(policy)
                key(enter, retry, str(shared), loaded)
                capture('settings-result')
                shared.write_text(project)
                key(enter, '›   architect', 'demo/alpha', 'high')
                capture('shared-repaired')
                model = '› Модель' if ru else '› Model'
                key(enter, model, 'architect')
                capture('card')
                key(down, '› Thinking')
                key(enter, '› ✓', 'high')
                capture('thinking')
                key(esc, '› Thinking')
                key(b'p', '› Мои настройки' if ru else '› My settings')
                key(down, '› Только эта сессия' if ru else '› This session only')
                capture('scope')
                key(enter, 'Только эта сессия' if ru else 'This session only')
                key(b'm', '› ✓')
                key(b'extended', '› demo/extended')
                capture('model-search')
                key(enter, 'Черновик' if ru else 'Draft', 'demo/extended')
                capture('draft')
                key(esc, '› Остаться' if ru else '› Stay')
                capture('cancel')
                key(down, '› Отменить' if ru else '› Discard')
                key(enter, '›   architect', 'demo/alpha', 'high')
                key(b'\t', agents)
                key(down, presets)
                key(down, '› Одна модель для всех' if ru else '› One model for all')
                key(enter, 'Thinking')
                capture('one-model')
                key(esc, '›   architect', 'demo/alpha', 'high')
                close()
                assert shared.read_text() == copy_file.read_text() == project
                assert rules.read_text() == policy and not personal.exists()
                shared.unlink()
                rules.unlink()

            rules.symlink_to('missing')
            show({})
            key(None, retry, str(rules), 'Не удалось прочитать файл.' if ru else 'Could not read the file.')
            capture('unreadable-empty')
            rules.unlink()
            rules.write_text(json.dumps(dict(version=1, deniedProviders=[], deniedModels=[])))
            key(enter, loaded, 'Агенты не найдены' if ru else 'No agents found')
            capture('loaded-empty')
            close()

            backup = Path(str(personal) + '.bak')
            original = json.dumps(dict(version=1, roles=dict(architect=dict(model='demo/alpha')), groups={}))
            personal.write_text('{')
            backup.write_text(original)
            show(roster['catalog'])
            key(None, retry)
            action = 'Восстановить из резервной копии' if ru else 'Restore from backup'
            key(down, '› ' + action)
            key(enter, '› Отмена' if ru else '› Cancel', 'demo/alpha', '↑↓')
            capture('personal-confirmation')
            assert personal.read_text() == '{'
            key(esc, '› ' + action)
            key(enter, 'Отмена' if ru else 'Cancel')
            key(down, '› ' + action, '↑↓')
            key(enter, 'architect', 'demo/alpha')
            assert personal.read_text() == original == backup.read_text()
            close()
            personal.unlink()
            backup.unlink()

            # A restored preset supplies both launches while the shared file still needs repair.
            personal.write_text('{')
            saved = json.dumps(fixture['personal'])
            backup.write_text(saved)
            shared.write_text(damaged)
            rules.write_text(json.dumps(fixture['rules']))
            show({'architect': 'strong', 'code-reviewer': 'strong'})
            key(None, retry)
            key(down, '› ' + action)
            key(enter, '› Отмена' if ru else '› Cancel', 'Review')
            key(down, '› ' + action)
            receipt = 'Личные настройки восстановлены' if ru else 'Personal settings restored'
            key(enter, retry, str(shared), receipt)
            check_palette()
            visible_rows = screen(terminal)
            assert visible_rows[visible_rows.index(retry) + 1] == receipt
            preset = 'Постоянно: Review' if ru else 'Permanent: Review'
            available = 'Можно запустить без этого файла' if ru else 'Available without this file'
            for page in range(3):
                if page:
                    key(pgdn)
                    visible_rows.extend(screen(terminal))
                capture(f'restored-preset-{page}')
                if 'code-reviewer · demo/alpha · low' in visible_rows:
                    break
            assert visible_rows.index(preset) < visible_rows.index(available)
            assert 'architect · demo/beta · low' in visible_rows
            assert 'code-reviewer · demo/alpha · low' in visible_rows
            close()
            assert personal.read_text() == saved == backup.read_text()
            assert shared.read_text() == damaged and json.loads(rules.read_text()) == fixture['rules']
            backup.unlink()

            # Independently repair a personal file, the rules, then the shared file.
            personal.write_text('{')
            shared.write_text(damaged)
            rules.write_text('{}')
            show(roster['catalog'])
            key(None, retry, 'Неверный JSON личных настроек' if ru else 'Invalid personal settings JSON')
            key(down, retry, str(shared))
            key(down, retry, str(rules))
            personal.write_text(original)
            key(enter, retry, str(shared))
            key(down, retry, str(rules))
            key(b'\t', agents)
            key(down, presets)
            key(enter, '› ＋')
            key(b'\t', presets)
            key(end, *recheck)
            capture('presets-retry')
            rules.unlink()
            key(enter, retry, absent, str(shared))
            assert shared.read_text() == damaged and copy_file.read_text() == project
            shared.write_text(project)
            key(enter, '›   architect', 'demo/alpha', 'high')
            capture('all-repaired')
            close()
            assert personal.read_text() == original and shared.read_text() == project
            shared.unlink()
            personal.unlink()
    assert starts() == before and not (home/'panels').read_text()

    # A view-only Pi process exits before the original becomes unreadable.
    def view_and_exit(peer):
        output = bytearray()
        command('agent-models', peer)
        peer_keys(peer, output)(None, '›   architect', 'demo/alpha', 'high')
        close(peer, output)

    copy_file.unlink()
    shared.write_text(project)
    run_peer(Path.cwd(), view_and_exit)
    assert project == copy_file.read_text() == shared.read_text()
    shared.write_text(damaged)
    show(roster['catalog'])
    key(None, retry, str(shared))
    key(enter, retry, str(shared))
    close()
    assert project == copy_file.read_text() and damaged == shared.read_text()
    assert len(starts()) == len(before) + 1 and not (home/'panels').read_text()
    shared.unlink()
    print(mode, 'RU/EN rules recovery PTY frames, five sizes, no menu launches')


def verify_restrictions():
    root = Path.cwd().resolve()
    digest = hashlib.sha256(str(root).encode()).hexdigest()
    personal = language_file.parent / 'projects' / (digest + '.json')
    rules = root / '.pi/agent-models.rules.json'
    policy = json.dumps(dict(version=1, deniedProviders=['other'], deniedModels=['demo/beta']))
    rules.write_text(policy)
    data = {k: v for k, v in request.items() if k != 'role'}
    data.update(protocolVersion=2, catalog=dict.fromkeys(('architect','reviewer','auditor','writer'), 'strong'),
                assignments=dict(project=dict(groups=dict(strong=dict(model='other/family/a',thinking='high')),
                                               roles=dict(auditor=dict(model='demo/beta'),writer=dict(model='demo/alpha')))))
    (home/'view.json').write_text(json.dumps(dict(request=data, edit=True,
        models=['other/family/a','other/b','demo/beta','demo/alpha'])))
    before = starts()
    for language in ('ru', 'en'):
        set_language(language)
        ru = language == 'ru'
        provider = 'Проект запрещает провайдера other' if ru else 'Project blocks provider other'
        model = 'Проект запрещает эту модель' if ru else 'Project blocks this model'
        count = 'Не запустятся: 3 из 4.' if ru else 'Cannot launch: 3 of 4.'
        def capture(step):
            lines = frame(terminal)[0]
            assert len(lines) == rows and str(home) not in ''.join(lines)
            if os.environ.get('LAB_FRAMES'):
                print('Policy frame:', json.dumps(dict(mode=mode, language=language,
                      width=cols, height=rows, step=step, lines=lines), ensure_ascii=False))
        for w,h in sizes:
            personal.unlink(missing_ok=True)
            resize(w,h)
            command('agent-models')
            key(None, count,'›   architect',provider)
            check_palette()
            capture('list')
            key(b'writer',count,'›   writer')
            capture('filtered')
            if w == 38:
                key(b'\x1b[5~',count,'architect',provider)
                capture('scroll')
                key(enter,'›   writer')
            else:
                key(None, 'architect · 🔒', 'reviewer · 🔒','auditor · 🔒',model)
            key(esc,'›   architect')
            key(enter,provider,'› Модель' if ru else '› Model')
            capture('card')
            key(enter,'› Текущий выбор недоступен' if ru else '› Current choice unavailable')
            capture('current')
            key(b'other','› other/family/a',provider)
            assert 'Enter' not in text()
            capture('provider')
            ignored_keys(enter, b'\x1bOM', then=(down,'› other/b',provider))
            key(esc,'› Текущий выбор недоступен' if ru else '› Current choice unavailable')
            key(b'demo','› demo/beta',model)
            capture('model')
            ignored_keys(enter,then=(esc,'› Текущий выбор недоступен' if ru else '› Current choice unavailable'))
            key(b'alpha','› demo/alpha','Enter')
            key(enter,'Черновик' if ru else 'Draft','demo/alpha')
            capture('draft')
            key(b's','› Сохранить изменения' if ru else '› Save changes')
            key(enter, 'demo/alpha','high','Enter')
            capture('confirm')
            assert not personal.exists()
            key(enter,'Не запустятся: 2 из 4.' if ru else 'Cannot launch: 2 of 4.', '›   architect')
            capture('saved')
            assert json.loads(personal.read_text())['roles'] == {'architect':{'model':'demo/alpha'}}
            assert rules.read_text() == policy
            close()
    assert starts() == before
    print(mode, 'RU/EN project restrictions PTY frames, five sizes, no menu launches')


def verify_presets():
    root = Path.cwd().resolve()
    digest = hashlib.sha256(str(root).encode()).hexdigest()
    path = language_file.parent / "projects" / (digest + ".json")
    path.parent.mkdir(parents=True, exist_ok=True)
    data = {k: v for k, v in request.items() if k != "role"}
    (home / "view.json").write_text(json.dumps({"request": data, "edit": True}))
    first = b"\x1b[H"
    left, right = b"\x1b[D", b"\x1b[C"
    before = starts()
    for language in ("en", "ru"):
        set_language(language)
        ru = language == "ru"
        presets = "Пресеты" if ru else "Presets"
        create = "＋ Создать пресет" if ru else "＋ Create preset"
        save = "› Сохранить изменения" if ru else "› Save changes"
        name = "Название пресета" if ru else "Preset name"
        saved = "Сохранено" if ru else "Saved"
        mine = "Мои настройки" if ru else "My settings"
        inactive = "Сохранение не включает пресет" if ru else "Saving does not activate a preset"
        cancel = "Отмена" if ru else "Cancel"
        rename = "Переименовать" if ru else "Rename"
        copy = "Создать копию" if ru else "Make a copy"
        blank = "Укажите имя пресета." if ru else "Enter a preset name."
        example = "Например, Проверка проекта" if ru else "For example, Project review"
        search = "Найти агента в пресете" if ru else "Find an agent in this preset"
        legend = "◆ Отличается от группы" if ru else "◆ Differs from group"
        confirm_save = "Enter " + save[2:]
        for w, h in sizes:
            path.unlink(missing_ok=True)
            resize(w, h)
            def capture(step):
                lines = frame(terminal)[0]
                assert str(home) not in "".join(lines)
                assert len(lines) == rows
                if w == 38:
                    assert "…" not in "".join(lines), (step, lines)
                if os.environ.get("LAB_FRAMES"):
                    print("Preset frame:", json.dumps(dict(mode=mode, language=language,
                          width=cols, height=rows, step=step, lines=lines), ensure_ascii=False))

            single = "Одна модель для всех" if ru else "One model for all"
            agents = "Агенты 1" if ru else "Agents 1"
            tabs = f"{agents} · {single}" if w == 38 else f"{agents}    [ {presets} ]    {single}"
            if w == 38:
                narrow = json.loads(json.dumps(data))
                narrow["catalog"]["code-reviewer"] = "strong"
                narrow["assignments"]["project"]["roles"]["code-reviewer"] = {
                    "model": "demo/long-model-for-testing", "thinking": "high"}
                view = home / "view.json"
                view.write_text(json.dumps({"request": dict(narrow, protocolVersion=2), "edit": True}))
                command("agent-models")
                key(None, f"{presets} · {single}", "›   architect", "code-reviewer",
                    "demo/long-model-for-testing◆ high◆", "Thinking", "Esc")
                capture("compact-sections")
                close()
                view.write_text(json.dumps({"request": data, "edit": True}))

            def library():
                command("agent-models")
                key(None, "›   architect", "demo/alpha", "high")
                key(b"\t", "› Агенты" if ru else "› Agents")
                key(down, "› " + presets)
                key(enter, create)

            def preset_bytes():
                return path.read_bytes() if path.exists() else None

            def focus_save(disabled=False):
                previous = preset_bytes()
                editor = frame(terminal)[0]
                key(down, save)
                focused = frame(terminal)[0]
                assert confirm_save not in text() and inactive not in text()
                assert preset_bytes() == previous
                # A short viewport may have to scroll to expose Save and its reason.
                if w >= 83 or (any(save[2:] in line for line in editor) and
                               (not disabled or any(blank in line for line in editor))):
                    for label in (search, name, save[2:], cancel, legend, "▾ strong"):
                        before = [i for i, line in enumerate(editor) if label in line]
                        after = [i for i, line in enumerate(focused) if label in line]
                        assert before == after, (language, w, label, before, after)

            def review_save(*expected):
                previous = preset_bytes()
                editor = frame(terminal)[0]
                key(enter, save, confirm_save, *expected)
                assert "↑↓" not in text()
                review = frame(terminal)[0]
                assert preset_bytes() == previous
                key(esc, save, "↑↓")
                assert frame(terminal)[0] == editor and preset_bytes() == previous
                key(enter, save, confirm_save, *expected)
                assert frame(terminal)[0] == review and preset_bytes() == previous

            library()
            key(None, "Пресетов пока нет." if ru else "No presets yet.")
            capture("empty")
            key(enter, "Из текущих настроек" if ru else "From current settings",
                "На основе другого пресета" if ru else "From another preset",
                "С нуля" if ru else "From scratch", cancel)
            capture("start")
            key(down, "Пока нет доступных пресетов." if ru else "No presets are available yet.")
            key(up, "› Из текущих настроек" if ru else "› From current settings")
            key(enter, name, mine, "› " + example)
            unnamed = frame(terminal)[0]
            if w >= 83:
                key(None, search, save[2:], cancel, legend, "▾ strong")
            focus_save(disabled=True)
            key(None, search, blank, "↑↓")
            assert not any("Enter" in line and "Esc" in line for line in screen(terminal))
            capture("disabled-save")
            ignored_keys(enter, then=(up, name, "› " + example, "↑↓"))
            if w >= 83:
                assert frame(terminal)[0] == unnamed
            assert not path.exists()
            key(enter, "Enter Готово" if ru else "Enter Done")
            key(enter, blank)
            capture("blank")
            key(b"Atlas", "Atlas▏")
            key(enter, name, "Atlas", "↑↓")
            key(end, "›   architect", "demo/alpha", "high")
            capture("snapshot")
            key(first, name, "› Atlas")
            focus_save()
            key(None, search, "↑↓")
            assert blank not in text() and not path.exists()
            capture("focused-save")
            review_save(mine, "Atlas", inactive)
            capture("summary")
            check_palette()
            if w >= 104:
                # Saving this inactive snapshot changes no launches. Only the
                # forecast folds; the preset's own grid still lists architect.
                same = "Без изменений" if ru else "Unchanged"
                key(None, "F2", "▸ " + same)
                folded = frame(terminal)[0]
                assert text().count("architect") == 1
                key(f2, "▾ " + same, save, confirm_save, "Thinking")
                assert text().count("architect") == 2 and not path.exists()
                capture("summary-expanded")
                key(f2, "▸ " + same, save, confirm_save)
                assert frame(terminal)[0] == folded
            if w == 38:
                for small in ((37, 16), (38, 15)):
                    resize(*small)
                    prompt = "Увеличьте панель" if ru else "Enlarge window"
                    key(None, prompt)
                    paused_input(enter, prompt)
                    resize(w, h)
                    key(None, save, "Atlas", inactive)
                key(pgdn, "К выбору" if ru else "Show focus")
                key(enter, save, inactive)
            assert not path.exists()
            key(enter, saved, "Atlas", mine)
            capture("saved")
            doc = json.loads(path.read_text())
            assert doc["permanent"] is None and len(doc["presets"]) == 1
            assert list(doc["presets"].values()) == [{"name": "Atlas", "groups": {},
                     "roles": {"architect": {"model": "demo/alpha", "thinking": "high"}}}]
            key(end, "› ▸")
            key(enter, "Atlas", "›   " + rename, copy)
            capture("actions")
            key(end, "›   Удалить" if ru else "›   Delete")
            key(up, "›   " + copy)
            key(enter, copy, "Atlas", mine)
            key(enter, "Enter Готово" if ru else "Enter Done")
            key(b"Orion", "Orion▏")
            key(enter, "Orion", "↑↓")
            key(esc, "› Остаться" if ru else "› Stay")
            key(esc, "Orion", "↑↓")
            focus_save()
            review_save("Orion", inactive)
            key(enter, saved, "Orion")
            assert len(json.loads(path.read_text())["presets"]) == 2
            key(esc, "›   architect")
            close()
            library()
            key(end, "Orion", "› ▸")
            capture("reopened")
            key(enter, "›   " + rename, copy)
            key(enter, "Новое название" if ru else "New name", "Orion")
            key(enter, "Orion▏")
            key(b"Atlas", "Atlas▏")
            key(enter, "Это имя уже занято." if ru else "Name in use.")
            capture("taken")
            key(b"\x15", "Enter Готово" if ru else "Enter Done")
            key(b"Nova", "Nova▏")
            key(enter, "Nova", "↑↓")
            focus_save()
            review_save("Orion → Nova", mine)
            capture("rename")
            key(enter, saved, "Nova")
            key(first, "› " + create)
            key(enter, "› Из текущих настроек" if ru else "› From current settings")
            key(down, "› На основе другого пресета" if ru else "› From another preset")
            key(enter, "› Atlas", "Nova")
            capture("base")
            key(esc, "› На основе другого пресета" if ru else "› From another preset")
            key(down, "› С нуля" if ru else "› From scratch")
            key(enter, name, mine)
            key(enter, "Enter Готово" if ru else "Enter Done")
            key(b"Delta", "Delta▏")
            key(enter, "Delta", "↑↓")
            key(end, "›   architect", "По умолчанию в Pi" if ru else "Pi default")
            capture("scratch")
            key(up, "› ▾ strong")
            key(enter, "› Модель" if ru else "› Model")
            key(enter, "› ✓ Снять" if ru else "› ✓ Remove", mine)
            key(b"beta", "› demo/beta")
            capture("pickModel")
            key(enter, "› Модель" if ru else "› Model", "demo/beta")
            key(end, "› " + cancel)
            key(up, "› Применить к черновику" if ru else "› Apply to draft")
            key(enter, "› ▾ strong", "demo/beta")
            key(down, "›   architect", "demo/beta")
            key(enter, "› Модель" if ru else "› Model")
            key(down, "› Thinking")
            key(enter, "› ✓", "demo/beta")
            key(end, "› high")
            capture("pickThinking")
            key(enter, "› Thinking", "high")
            key(end, "› " + cancel)
            key(up, "› Применить к черновику" if ru else "› Apply to draft")
            key(enter, "›   architect", "high ◆", "demo/beta")
            capture("staged")
            key(first, "› Delta")
            focus_save()
            review_save("Delta", inactive)
            assert len(json.loads(path.read_text())["presets"]) == 2
            key(enter, saved, "Delta")
            final = json.loads(path.read_text())
            assert final["permanent"] is None
            assert list(final["presets"].values()) == [
                *doc["presets"].values(),
                {"name": "Nova", "groups": {}, "roles": {"architect": {"model": "demo/alpha", "thinking": "high"}}},
                {"name": "Delta", "groups": {"strong": {"model": "demo/beta"}}, "roles": {"architect": {"thinking": "high"}}},
            ]
            key(esc, "›   architect")
            close()
            # The host opts into preset-aware requests before opening the menu.
            def protocol(version):
                (home / "view.json").write_text(json.dumps({"request": dict(data, protocolVersion=version), "edit": True}))
            protocol(2)
            library()
            activate = "Включить" if ru else "Activate"
            temporary = "Включить только в этой сессии" if ru else "Activate for this session only"
            disable = "Отключить постоянный набор" if ru else "Disable permanent preset"
            disable_temporary = "Отключить временный набор" if ru else "Disable temporary preset"
            edit = "Изменить" if ru else "Edit"
            more = "▸ Другие действия" if ru else "▸ More actions"
            pause = "Без постоянных пресетов в этой сессии" if ru else "Skip persistent presets this session"
            resume = "Снова использовать постоянные пресеты" if ru else "Resume permanent presets"
            reset = "Отменить все настройки этой сессии" if ru else "Clear all session settings"

            def card_key(seq, label):
                key(seq, "› " + label)
                cells = [line.split("│")[2].rstrip() for line in frame(terminal)[0] if line.count("│") == 4]
                assert [cell for cell in cells if cell.startswith("›")] == ["› " + label], cells

            key(None, "› " + create, tabs)
            intro = ("«Включить» — для всех ваших сессий проекта. Временный выбор не меняет постоянный." if ru
                     else "Activate applies to all your sessions in this project. A temporary choice keeps your permanent selection intact.")
            assert intro + " › " + create in " ".join(text().split())
            key(down, "› " + pause)
            listing = " ".join(text().split())
            assert listing.index(create) < listing.index(pause) < listing.index("╭─ Atlas"), listing
            capture("library-order")
            card_key(down, activate)
            capture("permanent-command")
            confirm = "› Подтвердить" if ru else "› Confirm"
            key(enter, confirm, "Atlas", mine, "Thinking")
            assert "↑↓" not in text()
            if w >= 83:
                # Values match the snapshot, but their sources change.
                key(None, "architect", "demo/alpha", "high")
                assert "F2" not in text()
            capture("activate")
            card_key(esc, activate)
            card_key(down, temporary)
            capture("temporary-command")
            key(enter, confirm, "Atlas", "Только эта сессия" if ru else "This session only", "Thinking")
            assert "↑↓" not in text()
            capture("activate-temporary")
            card_key(esc, temporary)
            card_key(down, edit)
            capture("edit-command")
            key(enter, "Изменить пресет · Atlas" if ru else "Edit preset · Atlas")
            card_key(esc, edit)
            card_key(down, more)
            capture("more-command")
            card_key(enter, "  " + rename)
            key(None, tabs, "Atlas", copy, "Удалить" if ru else "Delete")
            capture("expanded-commands")
            card_key(esc, more)
            card_key(up, edit)
            card_key(up, temporary)
            card_key(up, activate)
            assert json.loads(path.read_text()) == final
            key(enter, confirm)
            card_key(enter, disable)
            key(None, saved, "Atlas")
            capture("activated-permanent")
            final["permanent"] = dict(kind="named", id=next(iter(final["presets"])))
            assert json.loads(path.read_text()) == final
            key(up, "› " + pause)
            key(first, "› " + create)
            key(down, "› " + pause)
            capture("pause-command")
            key(enter, confirm, pause, "Thinking")
            capture("pause")
            key(esc, "› " + pause)
            card_key(down, disable)
            key(up, "› " + pause)
            key(enter, confirm, pause)
            key(enter, saved)
            key(end, "› " + reset)
            key(up, "› " + resume)
            card_key(up, more)
            card_key(up, edit)
            card_key(up, temporary)
            key(enter, confirm, "Delta", "Thinking")
            card_key(enter, disable_temporary)
            key(None, saved, "Delta")
            capture("activated-temporary")
            assert json.loads(path.read_text()) == final
            card_key(down, edit)
            card_key(down, more)
            key(down, "› " + resume)
            key(down, "› " + reset)
            capture("reset-command")
            key(enter, confirm, reset, "Atlas")
            capture("reset")
            key(esc, "› " + reset)
            key(enter, confirm, reset, "Atlas")
            key(enter, saved)
            assert json.loads(path.read_text()) == final
            key(esc, "Atlas")
            key(b"\t", "› Агенты" if ru else "› Agents")
            key(down, "› " + presets)
            key(down, "› " + single)
            settings = "Tab Настройки" if ru else "Tab Settings"
            where = "Куда сохранять" if ru else "Where to save"
            draft = "Черновик" if ru else "Draft"
            model = "› Модель" if ru else "› Model"
            hint = ("После сохранения одна модель будет действовать для новых запусков дочерних агентов." if ru
                    else "After saving, one model will apply to new child agent launches.")
            restore = ("После отключения снова будут действовать обычные настройки агентов и групп." if ru
                       else "Turning this off will restore regular agent and group settings.")
            pi_default = "По умолчанию в Pi" if ru else "Pi default"
            inherited = "Thinking low " + pi_default
            def check_single_card():
                body = " ".join(text().split())
                assert personal_context in body and inherited + " " + hint in body, body
                if w != 38:
                    assert f"{hint} {restore} {save[2:]}" in body, body
                key(down, "› Thinking", "low")
                key(down, save)
                assert f"{inherited} {hint} {restore} {save}" in " ".join(text().split()), text()
                key(up, "› Thinking")
                key(up, model)
                assert " ".join(text().split()) == body
            session = "Только эта сессия" if ru else "This session only"
            personal_context = mine + " " + (
                "Только для вас в этом проекте. Действуют во всех ваших сессиях. Файлы проекта не изменятся." if ru
                else "Only for you in this project. Applies across your sessions. No project files change.")
            session_context = session + " " + (
                "Только для новых запусков в текущей сессии. В новой сессии эти настройки не действуют." if ru
                else "Only for new launches in this session. These settings do not carry over to a new session.")
            key(enter, settings, model, mine, "Thinking")
            assert draft not in text()
            check_single_card()
            capture("single-clean")
            key(b"\t", "› Language / Язык", where, mine)
            key(enter, "Auto —", "Русский", "English")
            key(esc, "› Language / Язык")
            key(esc, model, settings)
            key(b"\t", "› Language / Язык")
            key(down, "› " + where)
            key(enter, "✓ " + mine)
            key(down, "› " + session)
            key(enter, session, settings)
            assert session_context in " ".join(text().split())
            key(down, model)
            key(enter, "› demo/alpha", session)
            key(b"extended", "› demo/extended", session)
            assert session_context in " ".join(text().split())
            key(enter, model, "demo/extended", draft)
            assert f"Thinking minimal {pi_default}" in " ".join(text().split()), text()
            key(down, "› Thinking")
            key(enter, "max", session)
            assert session_context in " ".join(text().split())
            key(end, "› max")
            key(enter, "› Thinking", "max", draft)
            assert pi_default not in text()
            key(up, model)
            key(enter, "› ✓ demo/extended")
            key(first, "› demo/alpha")
            key(enter, model, "architect · demo/alpha · max")
            key(end, save, "Несовместимый Thinking" if ru else "Incompatible Thinking")
            assert "Enter" not in text()
            capture("single-incompatible")
            key(b"\t", "› Language / Язык", session)
            key(down, "› " + where)
            key(enter, "✓ " + session)
            key(up, "› " + mine)
            key(enter, "› Остаться" if ru else "› Stay")
            key(down, "› Отменить правки" if ru else "› Discard changes")
            key(enter, settings, mine)
            assert draft not in text() and "max" not in text()
            key(down, model)
            key(enter, "demo/alpha")
            assert personal_context in " ".join(text().split())
            key(enter, model, "demo/alpha", "Thinking", draft, "Tab")
            check_single_card()
            capture("single-draft")
            key(b"\t", "› Language / Язык", where, mine)
            capture("single-settings")
            key(down, "› " + where)
            key(enter, "✓ " + mine)
            key(down, "› Только эта сессия" if ru else "› This session only")
            scope_hints = ("✓ Мои настройки Для вас в этом проекте, между сессиями. › Только эта сессия Только для новых запусков в этой сессии." if ru
                           else "✓ My settings For you in this project, across sessions. › This session only Only for new launches in this session.")
            assert scope_hints in " ".join(text().split())
            key(enter, "› Остаться" if ru else "› Stay", "Отменить правки" if ru else "Discard changes")
            capture("single-switch-warning")
            key(esc, model, "demo/alpha", draft, mine)
            key(end, save)
            key(enter, confirm, "demo/alpha", "Atlas")
            capture("replace-with-single")
            assert json.loads(path.read_text()) == final
            key(enter, "Home", single, "demo/alpha", "По умолчанию в Pi" if ru else "Pi default")
            final["permanent"] = dict(kind="forceAllModel", model="demo/alpha")
            assert json.loads(path.read_text()) == final
            key(first, "› Отключить" if ru else "› Turn off")
            key(enter, confirm, "Обычные назначения" if ru else "Ordinary assignments")
            capture("disable-single")
            key(esc, "› Отключить" if ru else "› Turn off")
            assert json.loads(path.read_text()) == final
            key(enter, confirm)
            key(enter, "architect")
            final["permanent"] = None
            close()
            assert json.loads(path.read_text()) == final
            final["permanent"] = dict(kind="named", id=next(iter(final["presets"])))
            path.write_text(json.dumps(final))
            command("agent-models")
            key(None, "Atlas")
            key(b"\t", "› Агенты" if ru else "› Agents")
            key(down, "› " + presets)
            key(enter, create)
            key(down, "› " + pause)
            card_key(down, disable)
            capture("disable-command")
            card_key(down, temporary)
            card_key(down, edit)
            card_key(down, more)
            card_key(enter, "  " + rename)
            card_key(down, "  " + copy)
            remove = "Удалить" if ru else "Delete"
            proceed = "Продолжить" if ru else "Continue"
            card_key(down, "  " + remove)
            capture("delete-command")
            key(enter, "Atlas", proceed, "› " + cancel)
            capture("delete-warning")
            key(right, "› " + proceed, "↑↓ ←→")
            key(left, "› " + cancel)
            key(down, "› " + proceed)
            key(enter, "Atlas", "› " + cancel, "постоянно" if ru else "selected")
            capture("delete-scopes")
            key(right, "› " + remove, "↑↓ ←→")
            key(left, "› " + cancel)
            key(right, "› " + remove)
            assert json.loads(path.read_text()) == final
            key(esc, "›   " + remove)
            assert json.loads(path.read_text()) == final
            key(enter, proceed)
            key(down, "› " + proceed)
            key(enter, "› " + cancel)
            key(down, "› " + remove)
            key(enter, "Пресет удалён" if ru else "Preset deleted")
            del final["presets"][final["permanent"]["id"]]
            final["permanent"] = None
            assert json.loads(path.read_text()) == final
            key(esc, "›   architect")
            close()
            protocol(1)
    assert starts() == before
    print(mode, "RU/EN personal preset PTY frames, five sizes, pause, reopen, no menu launches")


def verify_effective_list():
    before = starts()
    root = Path.cwd()
    shared = root / ".pi" / "agent-models.json"
    digest = hashlib.sha256(str(root.resolve()).encode()).hexdigest()
    personal = language_file.parent / "projects" / (digest + ".json")
    personal.parent.mkdir(exist_ok=True)
    data = {**request, "catalog": {"architect": "strong", "code-reviewer": "strong", "solo": None}, "assignments": {}}
    del data["role"]
    shared.write_text(json.dumps({"version": 1, "groups": {"strong": {"model": "demo/alpha", "thinking": "high"}}, "roles": {}}))
    personal.write_text(json.dumps({"version": 1, "groups": {}, "roles": {"architect": {"model": "demo/beta"}, "code-reviewer": {"thinking": "off"}}}))
    set_language("en")
    (home / "view.json").write_text(json.dumps({"holdRead": True}))
    resize(37, 16)
    command("agent-models")
    key(None, "Enlarge window")
    assert menus[master] == "open"
    paused_input(esc, "Enlarge window")
    resize(38, 16)
    key(None, "Loading agents and settings…", "Загружаем агентов и настройки…")
    assert all(copy in screen(terminal) for copy in (
        "Loading agents and settings…", "Esc Close", "Загружаем агентов и настройки…", "Esc Закрыть",
    ))
    close()
    (home / "view.json").write_text(json.dumps({"request": data, "edit": True}))
    for ru in (True, False):
        set_language("ru" if ru else "en")
        files = {path: path.read_bytes() for path in [personal, shared, language_file]}
        mine = "Мои настройки" if ru else "My settings"
        group = "Проект · strong" if ru else "Project · strong"
        model = "Модель" if ru else "Model"
        for w, h in sizes:
            resize(w, h)
            command("agent-models")
            key(None, "›   architect", "code-reviewer", "demo/beta ◆", "off ◆", mine, group)
            check_palette()
            first = screen(terminal, True)
            i = next(i for i, row in enumerate(first) if "›   architect" in row)
            if w >= 66:
                title = "Модели агентов" if ru else "Agent models"
                subtitle = "Следующий запуск · под значениями указаны источники" if ru else "Next launch · sources are shown below each value"
                start = next(j for j, row in enumerate(first) if row.startswith(title))
                header = first[start:start + 6]
                assert header[0].endswith("Tab Разделы" if ru else "Tab Sections")
                assert header[1] == ("[ Агенты 3 ]    Пресеты" if ru else "[ Agents 3 ]    Presets")
                assert header[2].startswith("⌕ Найти агента" if ru else "⌕ Find an agent") and header[2].endswith("/")
                assert set(header[3]) == {"─"} and header[4] == subtitle
                assert header[5].lstrip().startswith("Группы и агенты" if ru else "Groups and agents")
                head = next(row for row in first if "Thinking" in row)
                left, right = head.index(model), head.index("Thinking")
                assert first[i][left:right].strip() == "demo/beta ◆" and first[i][right:] == "high"
                assert first[i+1][left:right].strip() == mine and first[i+1][right:] == group
            else:
                visible([model.ljust(10) + mine, "Thinking  " + group])
            key(down, "›   code-reviewer")
            if w < 66:
                visible([model.ljust(10) + group, "Thinking  " + mine])
            else:
                assert screen(terminal, True)[i].strip().startswith("architect")
            key(up, "›   architect")
            key(up, "› ▾ strong")
            key(b"\x1bOD", "› ▸ strong")
            folded = text()
            key(b"arch", "1 / 2", "›   architect", "demo/beta ◆", "high", mine, group)
            found = text()
            key(b"\t", "› Агенты" if ru else "› Agents")
            key(down, "› Пресеты" if ru else "› Presets")
            key(down, "› Language / Язык")
            key(enter, "Auto — English", "✓ Русский" if ru else "✓ English")
            key(esc, "› Language / Язык")
            key(esc, "›   architect", "⌕ arch▏")
            assert text() == found
            if (w, h) == (38, 16):
                prompt = "Увеличьте панель" if ru else "Enlarge window"
                for small in [(37, 16), (38, 15)]:
                    resize(*small)
                    key(None, prompt)
                    for seq in [b"x", down, b"\x1bOC", b"\t", enter, esc]:
                        paused_input(seq, prompt)
                    resize(w, h)
                    key(None, "›   architect", "⌕ arch▏")
                    assert text() == found
            key(up, "› ▾ strong · 1 / 2")
            header = text()
            key(enter, "Группа: strong" if ru else "Group: strong", "› " + model)
            key(end, "› Назад" if ru else "› Back")
            key(up, "Нет изменений" if ru else "No changes")
            disabled = text()
            key(enter, "Нет изменений" if ru else "No changes", unchanged=True)
            assert text() == disabled
            key(up, "› Возврат и настройки Pi" if ru else "› Reset and Pi defaults")
            key(up, "› Убрать отдельные настройки" if ru else "› Remove individual settings")
            key(up, "› code-reviewer")
            key(up, "architect")
            key(esc, "› ▾ strong · 1 / 2")
            assert text() == header
            key(esc, "› ▸ strong")
            assert text() == folded
            close()
            command("agent-models")
            key(None, "›   architect", "code-reviewer", mine, group)
            assert screen(terminal, True) == first
            # Both entry points must show the same three destinations at every size.
            temporary = "Только эта сессия" if ru else "This session only"
            lifetime = "В новой сессии" if ru else "do not carry over"
            key(enter, "› " + model, mine)
            key(b"\t", "› Language / Язык")
            key(end, "› Куда сохранять" if ru else "› Where to save")
            key(enter, "› " + mine, "✓", temporary)
            key(down, "› " + temporary, "✓")
            key(enter, temporary, lifetime)
            key(b"m", "› ✓", temporary, lifetime)
            key(b"extended", "› demo/extended")
            key(enter, "Черновик" if ru else "Draft")
            key(b"s", "› Сохранить изменения" if ru else "› Save changes")
            key(enter, temporary, "Enter Сохранить" if ru else "Enter Save")
            assert not any(token in text() for token in ["Git", ".json", "все мои сессии", "all my sessions"])
            key(pgdn, "PgUp/PgDn 1/")
            key(enter, "Enter Сохранить" if ru else "Enter Save")
            key(esc, "Черновик" if ru else "Draft")
            key(esc, "› Остаться" if ru else "› Stay")
            key(down, "› Отменить" if ru else "› Discard")
            key(enter, "›   architect", "demo/beta")
            close()
            assert all(p.read_bytes() == old for p, old in files.items())
    assert starts() == before
    result = subprocess.run(["/bin/bash", launcher, *flags], input=json.dumps({**data, "role": "architect"}), capture_output=True, text=True, timeout=12, check=True)
    state = next(json.loads(line)["data"] for line in result.stdout.splitlines() if json.loads(line).get("command") == "get_state")
    assert state["model"]["id"] == "beta" and state["thinkingLevel"] == "high"
    assert starts()[len(before):] == [flags + ["--model", "demo/beta", "--thinking", "high"]]
    shared.unlink()
    personal.unlink()
    resize(int(width), 30)
    unchanged()


def verify_navigation():
    before = starts()
    digest = hashlib.sha256(str(Path.cwd().resolve()).encode("utf-8")).hexdigest()
    personal = language_file.parent / "projects" / (digest + ".json")
    previous = personal.read_bytes() if personal.exists() else None
    empty = json.dumps({"version": 1, "roles": {}, "groups": {}}).encode()
    personal.write_bytes(empty)
    data = dict(request)
    del data["role"]
    discovered(data, digest)
    try:
        for ru in (True, False):
            set_language("ru" if ru else "en")
            role = ("Агент" if ru else "Agent") + ": architect"
            group = ("Группа" if ru else "Group") + ": strong"
            back = "› Назад" if ru else "› Back"
            disabled = "› Сохранить изменения" if ru else "› Save changes"
            reason = "Нет изменений" if ru else "No changes"
            draft = "Черновик" if ru else "Draft"
            save = "› Сохранить изменения" if ru else "› Save changes"
            command("agent-models")
            key(None, "›   architect")
            key(up, "› ▾ strong")
            key(enter, group, "› Модель" if ru else "› Model")
            settings = "Tab Настройки" if ru else "Tab Settings"
            key(end, back, navigation=(group, settings, back))
            key(up, disabled, navigation=(group, settings, disabled))
            member = "› code-reviewer"
            key(up, "› Возврат и настройки Pi" if ru else "› Reset and Pi defaults")
            key(up, member, "← →  [")
            key(enter, "Выбор модели" if ru else "Choose model", "› ✓")
            key(esc, "code-reviewer", "› Модель" if ru else "› Model")
            key(esc, group, member)
            key(b"m", "› ✓")
            key(b"beta", "› demo/beta")
            key(enter, draft)
            key(end, back)
            key(up, save)
            key(up, "› Возврат и настройки Pi" if ru else "› Reset and Pi defaults")
            key(up, member, "← →  [")
            key(enter, "Сохранить изменения перед переходом" if ru else "Save changes before editing", "code-reviewer?", "› Остаться" if ru else "› Stay")
            key(down, "› Сохранить и перейти" if ru else "› Save and switch")
            key(enter, save, "architect", "code-reviewer")
            assert personal.read_bytes() == empty
            key(esc, draft, member)
            key(enter, "› Остаться" if ru else "› Stay")
            key(end, "› Отменить правки и перейти" if ru else "› Discard changes and switch")
            key(enter, "Выбор модели" if ru else "Choose model", "› ✓")
            key(esc, "code-reviewer")
            key(esc, group, member)
            assert draft not in text() and personal.read_bytes() == empty
            key(esc, "› ▾ strong")
            key(down, "›   architect")
            key(enter, role)

            def move(seq, focus, *expected):
                badge = draft if draft in expected else settings
                key(seq, role, focus, *expected, navigation=(role, badge, focus))

            reset = "› Возврат и настройки Pi" if ru else "› Reset and Pi defaults"
            for w, h in sizes:
                resize(w, h)
                key(None, role)
                move(end if (w, h) == sizes[0] else None, back, reason)
                move(up, disabled, reason)
                move(up, reset)
                move(down, disabled, reason)
                move(down, back, reason)
                check_palette()
            key(enter, "›   architect")
            key(enter, role)
            key(b"m", "› ✓")
            key(b"beta", "› demo/beta")
            key(enter, draft)
            key(b"t", "› ✓")
            key(down, "› off")
            key(down, "› minimal")
            key(enter, draft, "minimal")
            for w, h in sizes:
                resize(w, h)
                key(None, draft)
                if (w, h) == (38, 16):
                    prompt = "Увеличьте панель" if ru else "Enlarge window"
                    snapshot = text()
                    for small in [(37, 16), (38, 15)]:
                        resize(*small)
                        key(None, prompt)
                        for seq in [b"x", down, enter, esc]:
                            paused_input(seq, prompt)
                        resize(w, h)
                        key(None, draft)
                        assert text() == snapshot and personal.read_bytes() == empty
                move(end, back, draft)
                move(up, save, draft)
                move(up, reset, draft)
                move(down, save, draft)
                assert "Enter Save" not in text() and "Enter Сохранить" not in text()
                card = text()
                key(enter, save, "Enter Сохранить" if ru else "Enter Save", "demo/beta", "minimal")
                ignored_keys(down, b"r", then=(esc, save, draft))
                assert text() == card
                assert personal.read_bytes() == empty
            move(down, back, draft)
            key(enter, "› Остаться" if ru else "› Stay")
            key(esc, draft, "demo/beta")
            key(esc, "› Остаться" if ru else "› Stay")
            key(down, "› Отменить" if ru else "› Discard")
            key(enter, "›   architect")
            resize(int(width), 30)
            key(None, title_bar(ru))
            close()
            assert personal.read_bytes() == empty
    finally:
        if previous is None:
            personal.unlink(missing_ok=True)
        else:
            personal.write_bytes(previous)
    assert starts() == before


def verify_refusal_frames(ru, *expected):
    for w, h in [*sizes, (int(width), 30)]:
        resize(w, h)
        key(None, external_change(ru), *expected)


def verify_external_changes():
    digest = hashlib.sha256(str(Path.cwd().resolve()).encode("utf-8")).hexdigest()
    personal = language_file.parent / "projects" / (digest + ".json")
    shared = Path.cwd() / ".pi" / "agent-models.json"
    before = starts()
    (home / "view.json").write_text(json.dumps({"request": request, "edit": True}))
    for path in (personal, shared):
        original = path.read_bytes()
        for ru in (True, False):
            set_language("ru" if ru else "en")
            scope = "Мои настройки" if ru else "My settings"
            command("agent-models")
            key(None, "› architect")
            key(enter, scope)
            if path == shared:
                key(b"p", "› " + scope, "✓")
                scope = "Общие настройки проекта" if ru else "Shared project settings"
                key(end, "› " + scope)
                key(enter, outside_git(ru))
            key(b"m", "› ✓")
            key(b"beta", "› demo/beta")
            key(enter, "Черновик" if ru else "Draft")
            current = original + b" "
            path.write_bytes(current)
            key(b"s", "› Сохранить изменения" if ru else "› Save changes")
            key(enter, "Enter Сохранить" if ru else "Enter Save")
            assert path.read_bytes() == current
            key(enter, external_change(ru), scope, "demo/beta")
            verify_refusal_frames(ru, scope, "demo/beta", "› Сохранить изменения" if ru else "› Save changes")
            key(esc, "несохранённые" if ru else "unsaved")
            key(down, "› Отменить" if ru else "› Discard")
            key(enter, title_bar(ru, None))
            close()
            assert path.read_bytes() == current
            path.write_bytes(original)
    assert starts() == before
    unchanged()


def verify_language(peer):
    before = starts()
    output = bytearray()

    def other(seq, expected):
        if seq:
            os.write(peer, seq)
        wait_for(lambda: expected in text(output), expected, peer, output)

    project = Path.cwd() / ".pi" / "agent-models.json"
    old = project.read_bytes()
    personal = {
        p: p.read_bytes() for p in (language_file.parent / "projects").iterdir()
    }
    def open_project(root, fd=master):
        data = {k: v for k, v in request.items() if k != "role"}
        discovered(data, hashlib.sha256(str(root.resolve()).encode()).hexdigest())
        command("agent-models", fd)

    other_root = home / "other"
    language_file.unlink()
    open_project(Path.cwd())
    key(None, title_bar(False), "architect", "code-reviewer")
    key(b"\x1bOD", "› ▸ strong · 2")
    key(b"rev", "›   code-reviewer")
    key(up, "› ▾ strong · 1 / 2")
    key(enter, "Group: strong", "architect")
    key(esc, "› ▾ strong · 1 / 2")
    key(down, "›   code-reviewer")
    key(enter, "Agent: code-reviewer")
    key(b"m", "› ✓ demo/extended")
    key(b"zzz", "No matches", "⌕ zzz▏")
    key(b"\x15", "› ✓ demo/extended")
    key(b"demo", "⌕ demo▏")
    key(up, "› demo/beta", "✓ demo/extended")
    key(esc, "Find model or provider")
    key(esc, "Now")
    key(b"p", "› My settings", "✓")
    key(end, "› Shared project settings")
    key(enter, outside_git(False))
    key(b"\t", "› Language / Язык")
    key(esc, outside_git(False))
    key(b"\t", "› Language / Язык")
    key(enter, "› ✓ Auto — English")
    key(down, "› English")
    key(down, "› Русский", "Auto — English → Русский", "Personal preference across projects.")
    assert not language_file.exists()
    open_project(other_root, peer)
    other(None, title_bar(True))
    other(None, "›   architect")
    other(None, "code-reviewer")
    other(b"\t", "› Агенты")
    other(end, "› Language / Язык")
    other(enter, "› ✓ Auto — Русский")
    other(down, "› English")
    other(enter, "Profile language saved")
    close(peer, output)
    key(enter, external_change(False), "› Русский")
    verify_refusal_frames(False, "› Русский")
    assert json.loads(language_file.read_text())["language"] == "en"
    key(esc, "› Language / Язык")
    key(esc, outside_git(False))
    key(esc, "›   code-reviewer", "⌕ rev▏")
    key(b"\x15", "› ▸ strong · 2")
    close()
    open_project(Path.cwd())
    key(None, title_bar(False))
    key(b"\t", "› Agents")
    key(end, "› Language / Язык")
    key(enter, "› ✓ English")
    key(down, "› Русский")
    key(enter, "Язык профиля сохранён")
    assert json.loads(language_file.read_text())["language"] == "ru"
    open_project(other_root, peer)
    other(None, title_bar(True))
    other(b"\t", "› Агенты")
    other(down, "› Пресеты")
    other(down, "› Language / Язык")
    other(enter, "› ✓ Русский")
    other(esc, "› Language / Язык")
    other(esc, title_bar(True))
    close(peer, output)
    key(b"\t", "› Агенты")
    key(end, "› Language / Язык")
    key(enter, "› ✓ Русский")
    key(up, "› English")
    key(up, "› Auto — English")
    set_language("en")
    key(enter, external_change(True), "› Auto — English")
    verify_refusal_frames(True, "› Auto — English")
    key(esc, "› Language / Язык")
    key(esc, title_bar(True))
    close()
    assert json.loads(language_file.read_text())["language"] == "en"
    open_project(Path.cwd())
    key(None, title_bar(False))
    key(b"\t", "› Agents")
    key(end, "› Language / Язык")
    key(enter, "› ✓ English")
    key(up, "› Auto — English")
    key(enter, title_bar(False))
    assert json.loads(language_file.read_text())["language"] == "auto"
    close()
    assert project.read_bytes() == old
    assert {
        p: p.read_bytes() for p in (language_file.parent / "projects").iterdir()
    } == personal
    assert starts() == before
    unchanged()


def verify_reset():
    before = starts()
    digest = hashlib.sha256(str(Path.cwd().resolve()).encode("utf-8")).hexdigest()
    personal = language_file.parent / "projects" / (digest + ".json")
    data = json.loads(personal.read_text())
    for ru, role in [(True, "code-reviewer"), (False, "architect")]:
        set_language("ru" if ru else "en")
        mine = "Мои настройки" if ru else "My settings"
        command("agent-models")
        key(None, title_bar(ru))
        key(role.encode(), "›   " + role, "⌕ " + role + "▏")
        key(enter, mine)
        key(b"r", "Черновик" if ru else "Draft")
        key(b"s", "› Сохранить изменения" if ru else "› Save changes")
        key(enter, "Enter Сохранить" if ru else "Enter Save")
        key(enter, ("Сохранено" if ru else "Saved") + " · " + mine, "›   " + role)
        del data["roles"][role]
        assert json.loads(personal.read_text()) == data
        key(esc, "›   architect", "code-reviewer")
        close()
    assert starts() == before
    unchanged()


def stop_pi(child, fd):
    # Drain final redraws while Pi returns the PTY to its original state.
    os.write(fd, b"\x04")
    wait_for(lambda: child.poll() is not None, "Pi exit", fd, bytearray())
    assert child.returncode == 0


def verify_auto():
    data = {**request, "catalog": {"architect": "strong", "code-reviewer": "strong"}}
    del data["role"]
    (home / "view.json").write_text(json.dumps({"request": data, "edit": True}))
    for locale in ("ru_RU.UTF-8", "en_US.UTF-8", "de_DE.UTF-8", None):
        profile = home / ("auto-" + (locale or "missing"))
        profile.mkdir()
        for name in ("settings.json", "models.json"):
            (profile / name).write_bytes((home / "profile" / name).read_bytes())

        def check(peer):
            output = bytearray()
            ru = locale == "ru_RU.UTF-8"
            command("agent-models", peer)
            for seq, expected in [
                (None, title_bar(ru)),
                (b"\t", "› Агенты" if ru else "› Agents"),
                (down, "› Пресеты" if ru else "› Presets"),
                (down, "› Language / Язык"),
                (enter, "› ✓ Auto — " + ("Русский" if ru else "English")),
                (esc, "› Language / Язык"),
                (esc, title_bar(ru)),
            ]:
                if seq:
                    os.write(peer, seq)
                wait_for(lambda: expected in text(output), expected, peer, output)
            close(peer, output)
            assert not (profile / "agent-models/settings.json").exists()

        run_peer(Path.cwd(), check, locale, profile)


def run_peer(directory, run, locale="ru_RU.UTF-8", profile=None, chat=None):
    env = dict(os.environ, TERM="xterm-256color", NO_COLOR="1", **source_env)
    if locale:
        env["LC_ALL"] = locale
    if profile:
        env["PI_CODING_AGENT_DIR"] = str(profile)
    (home / "ready").unlink()
    peer, peer_slave = pty.openpty()
    try:
        fcntl.ioctl(
            peer_slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0)
        )
        args = main.args.copy()
        if chat:
            index = args.index("--no-session")
            args[index:index+1] = ["--session", str(chat)]
        children.append(
            subprocess.Popen(
                args,
                pass_fds=(report_write,),
                cwd=directory,
                stdin=peer_slave,
                stdout=peer_slave,
                stderr=peer_slave,
                start_new_session=True,
                env=env,
            )
        )
        wait_for(
            lambda: (home / "ready").exists(), "second project ready", peer, bytearray()
        )
        time.sleep(0.5)
        run(peer)
        stop_pi(children[-1], peer)
    finally:
        pending.pop(peer, None)
        os.close(peer)
        os.close(peer_slave)


def peer_keys(peer, output):
    def press(seq, *expected):
        previous = len(output)
        if seq:
            os.write(peer, seq)
        def seen():
            view = text(output)
            return (not seq or len(output) > previous) and all(
                token in view.replace("\n", " ") or token in view.replace("\n", "") for token in expected
            )
        wait_for(seen, " / ".join(expected), peer, output)
    return press


def session_target(press):
    press(enter, "My settings", "› Model")
    press(b"p", "› My settings", "✓")
    press(down, "› This session only")
    press(enter, "This session only", "do not carry over")


def confirm_session(press, *result):
    press(b"s", "› Save changes")
    press(enter, "Enter Save", "This session only", *result)
    press(enter, "Saved · This session only", *result)


def temporary_model(press):
    session_target(press)
    press(b"m", "› ✓")
    press(b"extended", "› demo/extended")
    press(enter, "Draft")
    confirm_session(press, "demo/extended")


def launch_report(fd=master, output=None, mode=''):
    command('sample-launch' + (' ' + mode if mode else ''), fd)
    # Include the 18 s Bash timeout and the launcher's preflight and reporting work.
    wait_for(lambda: select.select([reports], [], [], 0)[0], 'launch report', fd, output, timeout=30)
    return json.loads(reports.readline())


def live_launch(model, thinking, temporary, fd=master, output=None):
    previous = len(starts())
    report = launch_report(fd, output)
    assert report['unchanged'] and report['status'] == 0, report
    answer = report['answer']
    assert answer == report['reply'] and answer['kind'] == 'allowed'
    assert report['preview']['current'] == {key: answer[key] for key in ('model', 'thinking')}
    assert report['pair'] == [model, thinking] == [answer['model']['value'], answer['thinking']['value']]
    child = report['observation']
    args = flags.copy()
    for key, value in [('model', model), ('thinking', thinking)]:
        if temporary.get(key) != 'pi':
            args += ['--' + key, value]
    assert starts()[previous:] == [child['argv']] == [args]
    if temporary:
        identity = json.loads((home / 'view.json').read_text())['expectedProject']
        assert json.loads(child['overlay']) == dict(protocolVersion=1, project=identity, assignments={'roles': {'architect': temporary}})
    else:
        assert 'overlay' not in child
    return report


def verify_chat():
    # Open a real, existing chat, not a second --no-session process.
    root = Path.cwd().resolve()
    stamp = "2025-01-01T00:00:00.000Z"
    chat = home / "synthetic.jsonl"
    chat.write_text("".join(json.dumps(row) + "\n" for row in [
        dict(type="session", version=3, id="synthetic", cwd=str(root), timestamp=stamp),
        dict(type="message", id="aaaaaaaa", parentId=None, timestamp=stamp,
             message=dict(role="user", content="Offline fixture", timestamp=1735689600000)),
        dict(type="message", id="bbbbbbbb", parentId="aaaaaaaa", timestamp=stamp,
             message=dict(role="assistant", content=[dict(type="text", text="Synthetic reply")], api="openai-completions",
                          provider="demo", model="beta", stopReason="stop", timestamp=1735689600001,
                          usage=dict(input=1, output=1, cacheRead=0, cacheWrite=0, totalTokens=2,
                                     cost=dict(input=0, output=0, cacheRead=0, cacheWrite=0, total=0)))),
    ]))
    data = {**request, "assignments":{}}
    del data["role"]
    discovered(data, hashlib.sha256(str(root).encode()).hexdigest())
    set_language("en")
    def visit(peer, save):
        output = bytearray()
        press = peer_keys(peer, output)
        def open_clean():
            command("agent-models", peer)
            press(None, "›   architect", "demo/alpha")
            assert "This session" not in text(output)
        assert (home / "ready").read_text() == "synthetic"
        live_launch('demo/alpha', 'off', {}, peer, output)
        open_clean()
        for name in ([None] if save else ["reload", "new"]):
            journal = chat.read_bytes()
            temporary_model(press)
            close(peer, output)
            command("agent-models", peer)
            press(None, "›   architect", "demo/extended", "This session")
            close(peer, output)
            live_launch('demo/extended', 'off', {'model':'demo/extended'}, peer, output)
            assert chat.read_bytes() == journal
            if name:
                (home / "ready").unlink()
                command(name, peer)
                wait_for(lambda: (home / "ready").exists(), name, peer, output)
                live_launch('demo/alpha', 'off', {}, peer, output)
                open_clean()
        if not save:
            close(peer, output)
    for save in (True, False):
        run_peer(root, lambda peer: visit(peer, save), chat=chat)
        assert "Synthetic reply" in chat.read_text()
        for path in home.rglob("*.jsonl"):
            assert "demo/extended" not in path.read_text()


def verify_linked(peer):
    global rows, cols
    output = bytearray()
    for ru in (True, False):
        set_language("ru" if ru else "en")
        command("agent-models")
        key(None, title_bar(ru))
        path = Path.cwd().resolve() / ".pi" / "agent-models.json"
        original = path.read_bytes()

        def check_shared(press, buffer):
            press(up, "› ▾ strong")
            press(enter, "› Модель" if ru else "› Model")
            press(b"p", "› Мои настройки" if ru else "› My settings", "✓")
            press(end, "› Общие настройки проекта" if ru else "› Shared project settings", "Git")
            # Both the chooser and card mention Git. Wait for the new scope's card
            # before sending m, since the editor ignores keys while it is opening.
            press(enter, "Git покажет" if ru else "Git will show")
            press(b"m", "Выбор модели" if ru else "Choose model", "› ✓", "Git покажет" if ru else "Git will show")
            press(b"beta", "› demo/beta")
            press(enter, "Черновик" if ru else "Draft")
            press(b"s", "› Сохранить изменения" if ru else "› Save changes")
            press(enter, "Git: правка" if ru else "Git: edit", "Вам сразу, всем после публикации" if ru else "You now, team when published")
            assert str(path) in text(buffer).replace("\n", "")
            press(esc, "Черновик" if ru else "Draft")
            press(esc, "› Остаться" if ru else "› Stay")
            press(down, "› Отменить" if ru else "› Discard")
            press(enter, "› ▾ strong")
            assert path.read_bytes() == original

        check_shared(key, terminal)
        command("agent-models", peer)
        busy = ("Редактор уже открыт в другой сессии этого проекта. Закройте его там и повторите попытку." if ru else
                "The editor is already open in another session of this project. Close it there and try again.")
        wait_for(lambda: busy in " ".join(text(output).split()), busy, peer, output)
        for cols, rows in [*sizes, (int(width), 30)]:
            frames.pop(id(output), None)
            output.clear()
            fcntl.ioctl(peer, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
            os.kill(children[-1].pid, signal.SIGWINCH)
            wait_for(lambda: busy in " ".join(text(output).split()), busy, peer, output)
        close()
        os.write(peer, enter)
        wait_for(lambda: title_bar(ru) in text(output), "linked editor after close", peer, output)

        linked_key = peer_keys(peer, output)
        check_shared(linked_key, output)
        close(peer, output)

    digest = hashlib.sha256(str(path.parents[1] / ".git").encode()).hexdigest()
    personal = language_file.parent / "projects" / (digest + ".json")
    def git_state():
        return [subprocess.check_output(['git', 'status', '--porcelain', '-uall'], cwd=directory)
                for directory in (Path.cwd(), home / 'linked')]

    def forecast_and_launch(model, temporary):
        captured = []
        for language in ('ru', 'en'):
            set_language(language)
            for w, h in sizes:
                resize(w, h)
                command('agent-models')
                key(None, '›   architect', model, 'off')
                lines = frame(terminal)[0]
                assert str(home) not in ''.join(lines)
                captured.append(dict(language=language, width=w, height=h, lines=lines))
                close()
        resize(int(width), 30)
        result = live_launch(model, 'off', temporary)
        if os.environ.get('LAB_FRAMES'):
            print('Launch frames:', json.dumps(dict(mode=mode, frames=captured, pair=result['pair'],
                                                     decision=result['reply'], argv=result['observation']['argv'])))

    def snapshot():
        return {p: p.read_bytes() for d in (path.parent, home / 'linked' / '.pi', language_file.parent.parent)
                for p in d.rglob("*") if p.is_file()}
    before = snapshot()
    command("agent-models")
    key(None, "›   architect", "demo/alpha")
    temporary_model(key)
    close()
    assert snapshot() == before
    forecast_and_launch('demo/extended', {'model':'demo/extended'})
    for shared in (False, True):
        command("agent-models", peer)
        linked_key(None, "›   architect", "demo/alpha")
        assert "This session" not in text(output)
        linked_key(enter, "› Model", "My settings")
        if shared:
            linked_key(b"p", "› My settings")
            linked_key(end, "› Shared project settings")
            linked_key(enter, "Git will show")
        linked_key(b"m", "› ✓")
        linked_key(b"beta", "› demo/beta")
        linked_key(enter, "Draft")
        linked_key(b"s", "› Save changes")
        linked_key(enter, "Enter Save")
        linked_key(enter, "Saved ·", "demo/beta")
        close(peer, output)
        command("agent-models")
        key(None, "›   architect", "demo/extended", "This session")
        session_target(key)
        key(b"m", "› ✓ demo/extended")
        key(b"\x1b[H", "› Use Pi")
        key(down, "demo/beta", "Project" if shared else "Personal")
        key(enter, "Draft")
        confirm_session(key, "demo/beta", "off")
        close()
        if shared:
            live_launch('demo/beta', 'off', {})
        else:
            forecast_and_launch('demo/beta', {})
            personal.unlink()
            command("agent-models")
            key(None, "›   architect", "demo/alpha")
            temporary_model(key)
            close()

    # Pi is an assignment, not a reset. Keep it for one field while removing the other.
    command("agent-models")
    key(None, "›   architect", "demo/beta")
    session_target(key)
    for field in [b"m", b"t"]:
        key(field, "› ✓")
        key(b"\x1b[H", "› Use Pi")
        key(enter, "Draft")
    confirm_session(key, "demo/alpha", "low")
    close()
    command("agent-models", peer)
    linked_key(None, "›   architect", "demo/beta")
    linked_key(enter, "My settings", "› Model")
    linked_key(b"p", "› My settings")
    linked_key(end, "› Shared project settings")
    linked_key(enter, "Git will show")
    linked_key(b"t", "› ✓ off")
    linked_key(end, "› high")
    linked_key(enter, "Draft")
    linked_key(b"s", "› Save changes")
    linked_key(enter, "Enter Save", "high")
    linked_key(enter, "Saved · Shared project settings", "high")
    session_target(linked_key)
    linked_key(b'm', '› ✓')
    linked_key(b'extended', '› demo/extended')
    linked_key(enter, 'Draft')
    linked_key(b"t", "› ✓")
    linked_key(down, "› off")
    linked_key(enter, "Draft")
    confirm_session(linked_key, 'demo/extended', 'off')
    close(peer, output)
    before, initial_git = snapshot(), git_state()
    def second():
        live_launch('demo/extended', 'off', {'model':'demo/extended', 'thinking':'off'}, peer, output)
    for _ in range(2):
        live_launch('demo/alpha', 'low', {'model':'pi', 'thinking':'pi'})
        second()
    for field, model in [(b"t", "demo/alpha"), (b"m", "demo/beta")]:
        command("agent-models")
        key(None, "›   architect", "Pi default")
        session_target(key)
        key(field, "› ✓ Use Pi")
        key(down, "Project")
        key(enter, "Draft")
        second()  # The first session owns the editor and has an unconfirmed draft.
        confirm_session(key, model, "high")
        close()
        live_launch(model, 'high', {'model':'pi'} if field == b't' else {})
        second()
    command("agent-models", peer)
    linked_key(None, '›   architect', 'demo/extended', 'off', 'This session')
    close(peer, output)
    assert snapshot() == before and git_state() == initial_git
    shared = path.read_bytes()
    path.unlink()
    try:
        absent, status = snapshot(), git_state()
        live_launch('demo/alpha', 'high', {})
        second()
        assert snapshot() == absent and git_state() == status
    finally:
        path.write_bytes(shared)
    unchanged()


def linked_copy():
    root = Path.cwd().resolve()
    linked = home / "linked"
    def git(*args):
        subprocess.run(["git", *args], check=True, stdout=subprocess.DEVNULL)
    git("init", "-q", "-b", "primary")
    rules = root / ".pi/agent-models.rules.json"
    rules.write_text(json.dumps({"version": 1, "deniedProviders": ["blocked"], "deniedModels": []}))
    rules_before = rules.read_bytes()
    git("add", ".pi/agent-models.json", ".pi/agent-models.rules.json", ".pi/agents")
    git("-c", "user.name=Synthetic", "-c", "user.email=test@example.invalid", "commit", "-qm", "Initial")
    git("worktree", "add", "-q", "--detach", str(linked))
    (linked / "sub").mkdir()
    discovered({k:v for k,v in request.items() if k != "role"}, hashlib.sha256(str(root / ".git").encode()).hexdigest())
    run_peer(linked / "sub", verify_linked)
    stop_pi(main, master)
    path = root / ".pi/agent-models.json"
    previous = path.read_bytes()
    path.write_text("{")
    for directory in (root, linked / "sub"):
        common = subprocess.check_output(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], cwd=directory).decode().strip()
        digest = hashlib.sha256(common.encode()).hexdigest()
        copy = language_file.parent / "shared" / (digest + ".json")
        assert copy.read_bytes() == previous
        assert set(json.loads(previous)) == {"version", "roles", "groups"}
    assert rules.read_bytes() == rules_before
    path.write_bytes(previous)


def state_timeout(_signum, _frame):
    raise TimeoutError("Live agent did not answer get_state")


def state(proc):
    # Interrupt even a partial line; leave time to reap both Pi processes.
    signal.setitimer(
        signal.ITIMER_REAL, max(0.01, min(10, deadline - time.monotonic()))
    )
    try:
        proc.stdin.write('{"type":"get_state"}\n')
        proc.stdin.flush()
        while True:
            reply = json.loads(proc.stdout.readline())
            if reply.get("command") == "get_state":
                assert reply["success"]
                data = reply["data"]
                return [
                    data["model"]["provider"],
                    data["model"]["id"],
                    data["thinkingLevel"],
                ]
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)


def unchanged():
    path = home / "state"
    path.unlink(missing_ok=True)
    command("sample-state")
    wait_for(lambda: path.exists() and path.stat().st_size, "main state")
    assert json.loads(path.read_text()) == ["demo", "beta", "off"]
    assert state(agent) == ["demo", "alpha", "low"]
    unrelated = [*flags, "--model", "demo/beta", "--thinking", "high"]
    previous = len(starts())
    subprocess.run(
        pi + unrelated,
        input=b'{"type":"get_state"}\n',
        capture_output=True,
        timeout=12,
        check=True,
    )
    assert starts()[previous:] == [unrelated]


def attempt(allowed):
    previous = len(starts())
    data = request if allowed else {**request, "session": "unknown"}
    result = subprocess.run(
        ["/bin/bash", launcher, *flags],
        input=json.dumps(data),
        text=True,
        capture_output=True,
        timeout=12,
    )
    assert result.returncode == (0 if allowed else 1)
    extra = [flags + ["--model", "demo/alpha", "--thinking", "high"]] if allowed else []
    assert starts()[previous:] == extra
    unchanged()


signal.signal(signal.SIGALRM, state_timeout)
deadline = time.monotonic() + 140
terminal = bytearray()
children = []
try:
    main = subprocess.Popen(
        pi
        + [
            "--tui-mode",
            mode,
            "--no-session",
            "--no-tools",
            "--approve",
            "--model",
            "demo/beta",
            "--thinking",
            "off",
            "-e",
            extension,
        ],
        pass_fds=(report_write,),
        stdin=slave,
        stdout=slave,
        stderr=slave,
        start_new_session=True,
        env=dict(
            os.environ,
            **source_env,
            TERM="xterm-256color",
            LC_ALL="en_US.UTF-8",
            **({} if wide else {"NO_COLOR": "1"}),
        ),
    )
    children.append(main)
    wait_for(lambda: (home / "ready").exists(), "extension ready")
    time.sleep(0.5)
    if os.environ.get('LAB_CMUX'):
        import runpy
        probe = runpy.run_path(str(Path(__file__).with_name('session-cmux.py')))
        probe['exercise'](sys.modules[__name__])
        sys.exit(0)
    agent = subprocess.Popen(
        pi + flags,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
    )
    children.append(agent)
    unchanged()
    if os.environ.get('LAB_RECOVERY'):
        verify_recovery()
        unchanged()
        sys.exit(0)
    if os.environ.get('LAB_RESTRICTIONS'):
        verify_restrictions()
        unchanged()
        sys.exit(0)
    if os.environ.get('LAB_PRESETS'):
        verify_presets()
        unchanged()
        sys.exit(0)
    verify_menu()
    verify_catalog()
    unchanged()
    attempt(True)
    attempt(False)
    assert (home / "requests").read_text() == ""
    assert json.loads((home / "request.json").read_text()) == request
    assert (home / "checks").read_text() == "verify\nverify\n"
    verify_auto()
    verify_effective_list()
    verify_personal()
    verify_navigation()
    verify_long_write_errors()
    verify_roster()
    verify_shared()
    verify_external_changes()
    other = home / "other"
    (other / ".pi" / "agents").mkdir(parents=True)
    write_agents(other)
    (other / "sub").mkdir()
    run_peer(other / "sub",verify_language)
    assert not (other / ".pi" / "agent-models.json").exists()
    verify_reset()
    verify_chat()
    linked_copy()
    assert (home / "requests").read_text() == ""
    print(
        f"{cols} columns: {mode}, RU/EN synchronized frames at five sizes, effective list, pause, reopen and launch, Back and two-step Save, nested cards, sources, catalog, keyboard, errors, long-ID write failures, personal saves, shared scope and confirmation, group cancellation, external changes, linked editors, live session saves, removal, reload, new and resumed chat, cross-project language, alternate keys, reset, high/max repairs; main, agent and unrelated argv unchanged"
    )
finally:
    for child in children:
        child.terminate()
        try:
            child.wait(3)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
    os.close(master)
    os.close(slave)
    os.close(report_write)
    reports.close()
