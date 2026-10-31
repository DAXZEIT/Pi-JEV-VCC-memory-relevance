#!/usr/bin/env python3
"""Exercise the installed Pi command path; isolated HOME, no model/scorer calls."""
import json
import os
from pathlib import Path
import queue
import shutil
import subprocess
import tempfile
import threading

EXTENSION = Path(__file__).resolve().parents[1] / 'jev-relevance.ts'
PI = shutil.which('pi')
assert PI, 'pi must be on PATH'


class Client:
    def __init__(self, home):
        env = dict(os.environ, HOME=str(home), PI_CODING_AGENT_DIR=str(home / 'agent'),
                   PI_JEV_BACKEND='local', JEV_CMD='/nonexistent/relevance-smoke',
                   JEV_MEMORY_INDEX=str(home / 'index.json'))
        # No real credentials or provider selection; slash commands must be handled without a run.
        for key in list(env):
            if key.endswith('API_KEY') or key in ('PI_MODEL', 'PI_PROVIDER'):
                env.pop(key)
        self.proc = subprocess.Popen(
            [PI, '--mode', 'rpc', '--no-session', '-ne', '-e', str(EXTENSION), '--no-skills'],
            cwd=home, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        self.records = queue.Queue()
        self.stderr = []
        def drain_stdout():
            for line in iter(self.proc.stdout.readline, b''):
                try:
                    self.records.put(json.loads(line))
                except ValueError:
                    self.records.put({'bad_output': line.decode(errors='replace')})
        def drain_stderr():
            self.stderr.append(self.proc.stderr.read().decode(errors='replace'))
        self.readers = [threading.Thread(target=drain_stdout, daemon=True),
                        threading.Thread(target=drain_stderr, daemon=True)]
        for reader in self.readers:
            reader.start()
        self.next_id = 0

    def request(self, kind, **fields):
        self.next_id += 1
        request_id = str(self.next_id)
        self.proc.stdin.write((json.dumps(dict(id=request_id, type=kind, **fields)) + '\n').encode())
        self.proc.stdin.flush()
        notices = []
        while True:
            try:
                record = self.records.get(timeout=30)
            except queue.Empty:
                raise AssertionError(f'RPC timeout; stderr={self.stderr}')
            assert record.get('type') not in ('agent_start', 'message_start'), record
            assert 'bad_output' not in record, record
            if record.get('type') == 'extension_ui_request' and record.get('method') == 'notify':
                notices.append(record['message'])
            if record.get('type') == 'response' and record.get('id') == request_id:
                assert record['success'], record
                return record.get('data', {}), notices

    def command(self, args=''):
        data, notices = self.request('prompt', message='/relevance' + (' ' + args if args else ''))
        assert data.get('disposition') == 'handled', data
        assert len(notices) == 1, notices
        return notices[0]

    def close(self):
        self.proc.stdin.close()
        try:
            self.proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
            raise
        for reader in self.readers:
            reader.join(timeout=2)
        assert self.proc.returncode == 0, self.stderr


def main():
    with tempfile.TemporaryDirectory(prefix='relevance-rpc-') as tmp:
        home = Path(tmp)
        (home / 'agent').mkdir()
        client = Client(home)
        try:
            data, _ = client.request('get_commands')
            assert any(c['name'] == 'relevance' and c['source'] == 'extension' for c in data['commands'])
            assert 'ON · local' in client.command()
            assert 'OFF · local' in client.command('OFF')
            assert 'ON · cloud' in client.command('cloud')
            assert 'OPENROUTER_API_KEY not set' in client.command()
            assert 'OFF · cloud' in client.command('off')
            assert 'ON · cloud' in client.command('ON')
            assert 'ON · local' in client.command('local')
            assert 'OFF · local' in client.command('off')
            messages, _ = client.request('get_messages')
            assert messages['messages'] == [], messages  # slash controls are not user turns
        finally:
            client.close()
        assert json.loads((home / 'agent' / 'relevance.json').read_text()) == {
            'version': 1, 'enabled': False, 'backend': 'local'
        }
        restarted = Client(home)
        try:
            assert 'OFF · local' in restarted.command()
            assert 'ON · local' in restarted.command('on')
        finally:
            restarted.close()
    print('Pi RPC smoke OK: discovered command, 11 handled controls, 0 model/user turns, persisted restart')


if __name__ == '__main__':
    main()
