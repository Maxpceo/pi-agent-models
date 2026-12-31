"""Open installed Pi normally, or edit via its isolated synthetic test adapter."""
import fcntl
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

# Leave time to terminate and reap Pi before the caller's 60-second timeout.
deadline = time.monotonic() + 54
stopping = False


def stop(signum, frame):
    # Never interrupt Popen or the cleanup itself.
    global stopping
    stopping = True


signal.signal(signal.SIGTERM, stop)
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 36, 120, 0, 0))
command = ['pi']
editor = os.getenv('LAB_EDITOR')
if editor:
    command.extend(['--no-extensions', '--no-session', '-e', editor])
process = subprocess.Popen(command, stdin=slave, stdout=slave, stderr=slave,
                           start_new_session=True, env=dict(os.environ, TERM='xterm-256color'))


def wait_for(*labels):
    data = b''
    missing = list(labels)
    until = min(deadline, time.monotonic() + 12)
    while time.monotonic() < until:
        if stopping:
            raise SystemExit(1)
        if not select.select([master], [], [], 0.1)[0]:
            continue
        data += os.read(master, 65536)
        # Drain the entire synchronized redraw before sending another key.
        if data.rfind(b'\x1b[?2026h') > data.rfind(b'\x1b[?2026l'):
            continue
        text = re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', data.decode(errors='ignore'))
        missing = [label for label in labels if label not in ' '.join(text.split())]
        if not missing:
            return
    raise AssertionError('Missing terminal labels: ' + ', '.join(missing))


def edit():
    ru = os.environ['LAB_LANGUAGE'] == 'ru'
    mine = 'Мои настройки' if ru else 'My settings'
    def key(data, *labels):
        os.write(master, data)
        wait_for(*labels)

    key(b'arch', '⌕ arch')
    key(b'\r', '› Модель' if ru else '› Model', mine)
    draft = 'Черновик' if ru else 'Draft'
    reset = os.environ['LAB_ACTION'] == 'reset'
    model = 'demo/alpha' if reset else 'demo/beta'
    if reset:
        key(b'r', draft, model)
    else:
        key(b'\r', '› ✓')
        key(b'beta', '› demo/beta')
        key(b'\r', draft, model)
    key(b's', '› Сохранить изменения' if ru else '› Save changes')
    launch = 'Следующий запуск' if ru else 'Next launch'
    key(b'\r', 'Enter Сохранить' if ru else 'Enter Save', mine,
        f'{launch}: {model} · high')
    key(b'\r', ('Сохранено' if ru else 'Saved') + ' · ' + mine)


try:
    wait_for('alpha')
    for opening in range(2 if os.getenv('LAB_TEMPORARY') else 1):
        if opening:
            wait_for('alpha')
        time.sleep(.45)
        os.write(master, b'/agent-models')
        wait_for('/agent-models')
        time.sleep(.12)
        os.write(master, b'\r')
        wait_for(*sys.argv[1:])
        if editor:
            edit()
        os.write(master, b'\x1b')
finally:
    if process.poll() is None:
        os.killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(3)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
    os.close(slave)
    os.close(master)
