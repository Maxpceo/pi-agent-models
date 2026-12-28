"""Open the installed menu in an ordinary Pi terminal, without extension flags."""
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

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 36, 120, 0, 0))
process = subprocess.Popen(['pi'], stdin=slave, stdout=slave, stderr=slave,
                           start_new_session=True, env=dict(os.environ, TERM='xterm-256color'))


def wait_for(*labels):
    data = b''
    missing = list(labels)
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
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
