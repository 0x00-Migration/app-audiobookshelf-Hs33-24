#!/usr/bin/env python3
"""Run an installed acde package over a private Unix socket with a fresh app account."""

import argparse
import contextlib
import http.client
from http.cookies import SimpleCookie
import json
import os
from pathlib import Path, PurePosixPath
import re
import secrets
import shutil
import signal
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
from uuid import uuid4
from html.parser import HTMLParser


APP_ID = 'audiobookshelf'
PORT = 3000
LIBRARY_NAME = 'M0 Smoke Library'
MEDIA_TITLE = 'M0 Smoke Sample'
MAX_BYTES = 16 * 1024 * 1024


class SmokeError(Exception):
    pass


def check(condition, message):
    if not condition:
        raise SmokeError(message)


class UnixConnection(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__('localhost', PORT, timeout=5)
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(os.fspath(self.path))


class Client:
    def __init__(self, path):
        self.path = path
        self.token = None

    def exchange(self, method, route, *, body=None, headers=None, authenticated=True):
        check(route.startswith('/') and not route.startswith('//'), 'Expected a same-origin request path')
        request_headers = {'Connection': 'close', **(headers or {})}
        if authenticated and self.token:
            request_headers['Authorization'] = f'Bearer {self.token}'
        with contextlib.closing(UnixConnection(self.path)) as transport:
            transport.request(method, route, body=body, headers=request_headers)
            response = transport.getresponse()
            received = response.read(MAX_BYTES + 1)
            check(len(received) <= MAX_BYTES, 'Response exceeds the smoke-test size limit')
            response_headers = {k.lower(): v for k, v in response.getheaders()}
            if set_cookies := response.headers.get_all('Set-Cookie'):
                response_headers['set-cookie'] = '\n'.join(set_cookies)
            return response.status, response_headers, received

    def request(self, label, method, route, *, expected=200, **kwargs):
        try:
            status, headers, body = self.exchange(method, route, **kwargs)
        except (OSError, http.client.HTTPException, ValueError):
            raise SmokeError(f'{label} could not complete over the Unix socket') from None
        check(status == expected, f'{label} returned HTTP {status}; expected {expected}')
        return headers, body

    def json(self, label, method, route, *, payload=None):
        kwargs = {} if payload is None else {
            'body': json.dumps(payload).encode(), 'headers': {'Content-Type': 'application/json'}
        }
        headers, received = self.request(label, method, route, **kwargs)
        check('application/json' in headers.get('content-type', ''), f'{label} did not return JSON')
        try:
            result = json.loads(received)
        except (UnicodeError, ValueError):
            raise SmokeError(f'{label} returned invalid JSON') from None
        check(isinstance(result, dict), f'{label} did not return a JSON object')
        return result

    def reject_json(self, label, method, route, status, payload):
        return self.request(label, method, route, expected=status, body=json.dumps(payload).encode(),
                            headers={'Content-Type': 'application/json'})


class NuxtShell(HTMLParser):
    def __init__(self, body):
        super().__init__()
        self.base = None
        self.mount = False
        self.scripts = set()
        self.styles = set()
        self.feed(body.decode('utf-8'))

    def handle_starttag(self, tag, attributes):
        attrs = dict(attributes)
        if tag == 'base':
            self.base = attrs.get('href')
        if attrs.get('id') == '__nuxt':
            self.mount = True
        if tag == 'script' and attrs.get('src'):
            self.scripts.add(attrs['src'])
        if tag == 'link' and attrs.get('rel') == 'stylesheet' and attrs.get('href'):
            self.styles.add(attrs['href'])


def package_copy(source, destination):
    check(source.is_dir(), 'Provide an extracted acde package directory')
    shutil.copytree(source, destination, symlinks=True)
    for item in destination.rglob('*'):
        check(not item.is_symlink() and item.name not in {'upstream', 'node_modules', '.git'},
              'The package must consist of standalone files and directories')
        check(item.is_file() or item.is_dir(), 'The package contains a special filesystem entry')
    manifest = json.loads((destination / 'package.json').read_bytes())
    apps = manifest.get('acde', {}).get('apps', [])
    check(len(apps) == 1 and apps[0].get('id') == APP_ID and apps[0].get('backend', {}).get('port') == PORT,
          'Expected the Audiobookshelf app manifest and its backend port')
    for relative in ('backend/server.js', 'backend/acde-listen.js', 'web/index.html'):
        check((destination / relative).is_file(), 'The package is missing its backend, preload, or web entry')


def wait_ready(process, client, timeout):
    deadline = time.monotonic() + timeout
    saw_initializing = False
    while time.monotonic() < deadline:
        code = process.poll()
        check(code is None, f'Packaged backend stopped during boot (exit {code})')
        try:
            status, headers, body = client.exchange('GET', '/status')
        except (FileNotFoundError, ConnectionRefusedError, TimeoutError):
            time.sleep(0.05)
            continue
        check(stat.S_ISSOCK(client.path.lstat().st_mode), 'Readiness must use the packaged Unix socket')
        if status == 503:
            pending = json.loads(body)
            check(headers.get('retry-after') == '1' and headers.get('cache-control') == 'no-store' and
                  'application/json' in headers.get('content-type', '') and isinstance(pending, dict) and
                  pending.keys() == {'ready'} and pending['ready'] is False,
                  'Unexpected HTTP 503 response during backend startup')
            saw_initializing = True
            time.sleep(max(0, min(1, deadline - time.monotonic())))
            continue
        check(status == 200, f'Backend readiness returned unexpected HTTP {status}')
        if saw_initializing:
            print('Packaged backend signaled initialization with HTTP 503 and then became ready.')
        return
    raise SmokeError('Packaged backend did not become ready on the private Unix socket')


@contextlib.contextmanager
def boot(package, scratch, bun, boot_number, timeout):
    socket_dir = scratch / f's{boot_number}'
    socket_dir.mkdir(mode=0o700)
    sock = socket_dir / f'{PORT}.sock'
    check(len(os.fsencode(sock)) < 104, 'The smoke-test Unix socket path is too long')
    env = {
        'PATH': os.defpath,
        'HOME': str(scratch / 'home'),
        'TMPDIR': str(scratch / 'tmp'),
        'XDG_CACHE_HOME': str(scratch / 'cache'),
        'XDG_CONFIG_HOME': str(scratch / 'home' / '.config'),
        'XDG_DATA_HOME': str(scratch / 'home' / '.local' / 'share'),
        'BUN_INSTALL_CACHE_DIR': str(scratch / 'cache'),
        'ACDE_APP_ID': APP_ID,
        'ACDE_APP_DATA': str(scratch / 'data'),
        'ACDE_APP_SOCKETS': str(socket_dir),
        'PORT': str(PORT),
        'NODE_ENV': 'production',
    }
    command = [bun, '--no-install', '--preload', str(package / 'backend/acde-listen.js'), str(package / 'backend/server.js')]
    process = subprocess.Popen(command, cwd=scratch / 'data', env=env, stdin=subprocess.DEVNULL,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
                               umask=0o077)
    client = Client(sock)
    try:
        wait_ready(process, client, timeout)
        yield client
        check(process.poll() is None, 'Packaged backend exited before completing the smoke test')
    finally:
        if process.poll() is None:
            process.send_signal(signal.SIGINT)
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=5)


def verify_web(client, web, routes):
    for route in routes:
        headers, body = client.request('Nuxt page', 'GET', route)
        shell = NuxtShell(body)
        check('text/html' in headers.get('content-type', '') and shell.base == '/' and shell.mount,
              'Packaged route did not return a root-based Nuxt page')
        check(shell.scripts and shell.styles, 'Packaged Nuxt page has missing scripts or stylesheets')
        if route == '/':
            check(body == (web / 'index.html').read_bytes(), 'Root response differs from the packaged Nuxt index')
            for assets, extension, mime in ((shell.scripts, 'js', 'javascript'), (shell.styles, 'css', 'text/css')):
                for path in sorted(assets):
                    check(re.fullmatch(rf'/_nuxt/(?:[\w-]+/)*[\w-]+\.{extension}', path),
                          'Nuxt asset URL is outside its expected root')
                    asset_headers, asset = client.request('Nuxt asset', 'GET', path)
                    check(mime in asset_headers.get('content-type', '') and asset and asset == (web / path[1:]).read_bytes(),
                          'Nuxt asset bytes or Content-Type differ from the packaged asset')
                    if extension == 'js':
                        # These calls previously printed a live playback capability from the real UI.
                        unsafe_calls = (b'console.log("[PlayerHandler] Preparing Session",',
                                        b'console.log("[LocalPlayer] Loading track src ')
                        check(not any(call in asset for call in unsafe_calls),
                              'Packaged player still contains a session or media URL console dump')


def verify_media_tools_private(client):
    for route in ('/media-tools/ffmpeg', '/media-tools/NOTICE.txt',
                  '/%6dedia-tools/ffprobe', '/_nuxt/../media-tools/ffmpeg'):
        client.request('Private media tool URL', 'GET', route, expected=404, authenticated=False)


def login(client, account):
    user = client.json('Administrator login', 'POST', '/login', payload=account).get('user', {})
    token = user.get('accessToken')
    check(user.get('type') == 'root' and isinstance(token, str) and token, 'Login did not grant a root access token')
    client.token = token


def identifier(value):
    check(isinstance(value, str) and re.fullmatch(r'[a-zA-Z0-9_-]{1,80}', value), 'Server returned an invalid item identifier')
    return value


def library_record(library, path='.'):
    folders = library.get('folders', [])
    check(library.get('name') == LIBRARY_NAME and library.get('mediaType') == 'book' and len(folders) == 1,
          'Expected the created one-folder book library')
    check(folders[0].get('path') == path and folders[0].get('fullPath') == path,
          'Library response did not preserve the private relative root')
    return identifier(library.get('id')), identifier(folders[0].get('id'))


def libraries(client):
    return client.json('Library list', 'GET', '/api/libraries').get('libraries')


def upload_audio(client, ids, audio, *, title, extension='.mp3', expected=200):
    library_id, folder_id = ids
    boundary = secrets.token_hex(24)
    fields = {'title': title, 'author': '', 'series': '', 'library': library_id, 'folder': folder_id}
    parts = [f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'.encode()
             for key, value in fields.items()]
    parts.extend([
        f'--{boundary}\r\nContent-Disposition: form-data; name="0"; filename="sample{extension}"\r\n'
        'Content-Type: application/octet-stream\r\n\r\n'.encode(),
        audio, f'\r\n--{boundary}--\r\n'.encode(),
    ])
    client.request('Sample upload', 'POST', '/api/upload', body=b''.join(parts), expected=expected,
                   headers={'Content-Type': f'multipart/form-data; boundary={boundary}'})


def verify_upload_limits_and_abort(client, ids, private_data):
    limit_headers = {'Content-Length': str(1024 * 1024 * 1024 + 1),
                     'Content-Type': 'multipart/form-data; boundary=media-limit'}
    client.request('Reject oversized media request at its declared size', 'POST', '/api/upload',
                   expected=413, headers=limit_headers)
    boundary = secrets.token_hex(24)
    library, folder = ids
    fields = {'title': 'Part-limit rejection', 'library': library, 'folder': folder}
    pieces = [f'--{boundary}\r\nContent-Disposition: form-data; name="{field}"\r\n\r\n{value}\r\n'.encode()
              for field, value in fields.items()]
    for i in range(513):
        pieces.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{i}"; filename="{i}.mp3"\r\n'
                      'Content-Type: audio/mpeg\r\n\r\nprobe\r\n'.encode())
    pieces.append(f'--{boundary}--\r\n'.encode())
    client.request('Reject multipart file count above limit', 'POST', '/api/upload', expected=413,
                   body=b''.join(pieces), headers={'Content-Type': f'multipart/form-data; boundary={boundary}'})
    tmp = private_data / 'tmp'
    incoming_uploads = lambda: any(p.name.startswith(('tmp-', 'book-')) for p in tmp.iterdir())
    deadline = time.monotonic() + 6
    while incoming_uploads() and time.monotonic() < deadline:
        time.sleep(0.05)
    check(not incoming_uploads(), 'Rejected multipart upload left temporary files')

    boundary = secrets.token_hex(24)
    prefix = (f'--{boundary}\r\nContent-Disposition: form-data; name="0"; filename="partial.mp3"\r\n'
              'Content-Type: audio/mpeg\r\n\r\n').encode() + b'partial bytes' * 4096
    with contextlib.closing(UnixConnection(client.path)) as raw:
        raw.putrequest('POST', '/api/upload')
        raw.putheader('Authorization', f'Bearer {client.token}')
        raw.putheader('Content-Type', f'multipart/form-data; boundary={boundary}')
        raw.putheader('Content-Length', str(len(prefix) + 6_000))
        raw.endheaders(prefix)
        deadline = time.monotonic() + 6
        while not incoming_uploads() and time.monotonic() < deadline:
            time.sleep(0.05)
        check(incoming_uploads(), 'Interrupted upload did not reach temporary storage before disconnection')
    deadline = time.monotonic() + 6
    while incoming_uploads() and time.monotonic() < deadline:
        time.sleep(0.05)
    check(not incoming_uploads(), 'Disconnected media upload left temporary files')


def upload_sample(client, ids, sample):
    size = sample.stat().st_size
    check(sample.is_file() and 0 < size <= MAX_BYTES, 'Provide a nonempty authorized media sample up to 16 MiB')
    extension = sample.suffix.lower()
    check(extension in {'.mp3', '.m4b', '.m4a', '.flac', '.wav', '.ogg', '.opus', '.aac'},
          'Provide an authorized sample with a supported audio extension')
    audio = sample.read_bytes()
    check(size == len(audio), 'The authorized media sample changed while being read')
    upload_audio(client, ids, audio, title=MEDIA_TITLE, extension=extension)
    return audio


def scan_one(client, library_id, timeout):
    route = f'/api/libraries/{library_id}'
    check(client.json('Unscanned library items', 'GET', f'{route}/items').get('results') == [],
          'Controlled sample was indexed before the explicit scan')
    client.request('Library scan', 'POST', f'{route}/scan')
    deadline = time.monotonic() + timeout
    results = []
    while time.monotonic() < deadline:
        results = client.json('Scanned library items', 'GET', f'{route}/items').get('results', [])
        if results:
            break
        time.sleep(0.25)
    check(len(results) == 1, 'The scan did not discover the single uploaded audio item')
    return identifier(results[0].get('id'))


def start_playback(client, item):
    return client.json('Playback session', 'POST', f'/api/items/{item}/play',
                       payload={'forceDirectPlay': True, 'mediaPlayer': 'html5'})


def progress_update(playback, sequence, seconds):
    return {'epoch': playback.get('progressEpoch'), 'seq': sequence, 'currentTime': seconds, 'timeListened': 0}


def scan_and_range(client, package, ids, sample, timeout):
    audio = upload_sample(client, ids, sample)
    item = scan_one(client, ids[0], timeout)
    playback = start_playback(client, item)
    tracks = playback.get('audioTracks', [])
    check(len(tracks) == 1, 'Playback did not expose one scanned audio track')
    track = tracks[0].get('contentUrl', '')
    check(re.fullmatch(rf'/api/items/{re.escape(item)}/file/[a-zA-Z0-9_-]+', track),
          'Playback did not expose the expected protected direct-play route')
    end = min(63, len(audio) - 1)
    request_headers = {'Range': f'bytes=0-{end}'}
    client.request('Unauthenticated media range', 'GET', track, expected=401, headers=request_headers, authenticated=False)
    headers, chunk = client.request('Authenticated media range', 'GET', track, expected=206, headers=request_headers)
    content_range = f'bytes 0-{end}/{len(audio)}'
    check(headers.get('content-range') == content_range and chunk == audio[:end + 1],
          'Protected Range response differs from the uploaded sample')

    session_id = identifier(playback.get('id'))
    index = tracks[0].get('index')
    check(type(index) is int and index >= 0, 'Playback returned an invalid track index')
    missing = secrets.token_hex(16)
    client.request('Missing playback session range', 'GET', f'/public/session/{missing}/track/{index}',
                   expected=404, headers=request_headers, authenticated=False)
    public_track = f'/public/session/{session_id}/track/{index}'
    headers, chunk = client.request('Browser playback range', 'GET', public_track, expected=206,
                                    headers=request_headers, authenticated=False)
    check(headers.get('content-range') == content_range and chunk == audio[:end + 1],
          'Browser playback Range response differs from the uploaded sample')
    if 'progressEpoch' in playback:
        client.json('Progress checkpoint', 'POST', f'/api/session/{session_id}/sync',
                    payload=progress_update(playback, 1, 0))
        client.reject_json('Reject a close that reuses the sync sequence', 'POST', f'/api/session/{session_id}/close',
                           409, progress_update(playback, 1, 0))
        client.request('Rejected close leaves the current track open', 'GET', public_track,
                       expected=206, headers=request_headers, authenticated=False)
        client.json('Playback session close', 'POST', f'/api/session/{session_id}/close',
                    payload=progress_update(playback, 2, 0))
    else:
        client.request('Playback session close', 'POST', f'/api/session/{session_id}/close')
    client.request('Closed playback session range', 'GET', public_track,
                   expected=404, headers=request_headers, authenticated=False)
    verify_web(client, package / 'web', [f'/item/{item}'])
    return session_id, item


def verify_progress(client, item, seconds):
    progress = client.json('Saved playback progress', 'GET', f'/api/me/progress/{item}')
    check(abs(progress['currentTime'] - seconds) <= 2, 'Saved playback position differs by more than two seconds')


def offline_history(item, revision=None):
    payload = {'id': str(uuid4()), 'libraryItemId': item, 'currentTime': 61, 'timeListening': 5,
               'updatedAt': int(time.time() * 1000)}
    if revision is not None:
        payload['progressRevision'] = revision
    return payload


def verify_late_history(client, item, revision):
    single = client.json('Late local playback history', 'POST', '/api/session/local', payload=offline_history(item))
    batch = client.json('Late batch playback history', 'POST', '/api/session/local-all',
                        payload={'sessions': [offline_history(item, revision), offline_history(item)]})
    results = [single, *batch['results']]
    check(len(results) == 3 and all(result.get('success') is True and result.get('progressSynced') is False
                                    for result in results),
          'Late imports did not preserve history without changing current progress')


def verify_rewind(client, item, credentials):
    playback = start_playback(client, item)
    session = f"/api/session/{identifier(playback['id'])}"
    credentials.append(playback['id'])
    check(playback['duration'] > 75 and playback['progressEpoch'] > 0,
          'Playback ordering requires an authorized fixture longer than 75 seconds')
    heard = client.json('Initial playback synchronization', 'POST', f'{session}/sync',
                        payload=progress_update(playback, 1, 60))
    rewound = client.json('Intentional playback rewind', 'POST', f'{session}/sync',
                          payload=progress_update(playback, 3, 20))
    duplicate = client.json('Playback synchronization replay', 'POST', f'{session}/sync',
                            payload=progress_update(playback, 3, 80))
    check(rewound['progressRevision'] > heard['progressRevision'] and duplicate['duplicate'] is True and
          duplicate['progressRevision'] == rewound['progressRevision'], 'Playback replay was not idempotent')
    for operation in ('sync', 'close'):
        client.reject_json(f'Reject late {operation}', 'POST', f'{session}/{operation}', 409, progress_update(playback, 2, 61))
    verify_late_history(client, item, heard['progressRevision'])
    verify_progress(client, item, 20)
    track = playback['audioTracks'][0]['index']
    return f"/public/session/{playback['id']}/track/{track}"


def verify_restart_and_reset(client, item, credentials):
    verify_progress(client, item, 20)
    playback = start_playback(client, item)
    session = f"/api/session/{identifier(playback['id'])}"
    credentials.append(playback['id'])
    check(abs(playback['startTime'] - 20) <= 2, 'A new playback session did not resume from the confirmed rewind')
    version = f'/api/me/progress-version/{item}'
    progress = client.json('Read progress revision', 'GET', version)
    client.reject_json('Reject a stale reset', 'PATCH', f'/api/me/progress/{item}', 409,
                       {'currentTime': 0, 'progressRevision': progress['progressRevision'] - 1})
    client.reject_json('Reject invalid negative progress', 'PATCH', f'/api/me/progress/{item}', 400,
                       {'currentTime': -1, 'progressRevision': progress['progressRevision']})
    verify_progress(client, item, 20)
    client.json('Explicitly reset playback', 'PATCH', f'/api/me/progress/{item}',
                payload={'isFinished': False, 'currentTime': 0, 'progress': 0, 'progressRevision': progress['progressRevision']})
    late_status, _, _ = client.exchange(
        'POST', f'{session}/sync', body=json.dumps(progress_update(playback, 9, 61)).encode(),
        headers={'Content-Type': 'application/json'}
    )
    check(late_status in {404, 409}, 'Reset failed to revoke the old playback session')
    verify_progress(client, item, 0)
    reset = client.json('Read reset progress revision', 'GET', version)
    check(reset['progressRevision'] > progress['progressRevision'], 'The reset did not advance the saved revision')
    client.json('Delete progress', 'DELETE', f"/api/me/progress/{identifier(reset['progressId'])}",
                payload={'progressRevision': reset['progressRevision']})
    deleted = client.json('Read deleted progress revision', 'GET', version)
    check(deleted['progressRevision'] > reset['progressRevision'] and deleted['progressId'] is None,
          'Playback deletion did not retain a version tombstone')
    verify_late_history(client, item, reset['progressRevision'])
    client.request('Deleted progress remains absent', 'GET', f'/api/me/progress/{item}', expected=404)


def verify_media_lease(client, item, credentials):
    playback = start_playback(client, item)
    session = identifier(playback['id'])
    credentials.append(session)
    track = playback['audioTracks'][0]['index']
    check(type(track) is int and track >= 0, 'Playback lease did not open a valid track')
    route = f'/public/session/{session}/track/{track}'
    request_headers = {'Range': 'bytes=0-63'}
    client.request('Unknown track in valid playback session', 'GET', f'/public/session/{session}/track/{track + 1000}',
                   expected=404, headers=request_headers, authenticated=False)
    client.request('Heartbeat requires authentication', 'POST', f'/api/session/{session}/heartbeat',
                   expected=401, authenticated=False)
    client.reject_json('Heartbeat rejects the wrong epoch', 'POST', f'/api/session/{session}/heartbeat',
                       409, {'epoch': playback['progressEpoch'] + 1})
    client.request('Renew authorized playback lease', 'POST', f'/api/session/{session}/heartbeat',
                   expected=204,
                   body=json.dumps({'epoch': playback['progressEpoch']}).encode(),
                   headers={'Content-Type': 'application/json'})
    renewed = time.monotonic()
    time.sleep(max(0, renewed + 88.5 - time.monotonic()))
    client.request('Range before lease expiry', 'GET', route, expected=206, headers=request_headers, authenticated=False)
    time.sleep(max(0, renewed + 91 - time.monotonic()))
    client.request('Range after lease expiry without heartbeat', 'GET', route,
                   expected=404, headers=request_headers, authenticated=False)


def response_cookies(headers):
    cookies = SimpleCookie()
    for value in headers.get('set-cookie', '').splitlines():
        cookies.load(value)
    return cookies


def login_for_logout(client, account, credentials):
    headers, body = client.request('Log in for logout regression', 'POST', '/login', authenticated=False,
                                   body=json.dumps(account).encode(), headers={'Content-Type': 'application/json'})
    token = json.loads(body)['user']['accessToken']
    cookies = response_cookies(headers)
    check('refresh_token' in cookies, 'A desktop login must send an actual refresh cookie for logout')
    cookie = cookies['refresh_token'].value
    credentials.extend([token, cookie])
    return token, cookie


def verify_logout_cookie_contract(client, account, data, credentials):
    database = data / 'config' / 'absdatabase.sqlite'
    check(database.is_file(), 'Packaged backend did not create its SQLite database')

    def logout(route, label, jar, expected=200, *, explicit_cookie=None, preserve_browser=False):
        headers = {'Cookie': '; '.join(f'{name}={value}' for name, value in jar.items())}
        if explicit_cookie is not None:
            headers['x-refresh-token'] = explicit_cookie
        response, body = client.request(label, 'POST', route, expected=expected,
                                        headers=headers, authenticated=False)
        cookies = response_cookies(response)
        for name, cookie in cookies.items():
            if cookie.value and cookie['max-age'] != '0':
                jar[name] = cookie.value
            else:
                jar.pop(name, None)
        if expected == 200:
            if preserve_browser:
                check(not {'refresh_token', 'auth_method'}.intersection(cookies),
                      f'{label} changed cookies from the other login')
            else:
                for name in ('refresh_token', 'auth_method'):
                    check(name in cookies and not cookies[name].value and cookies[name]['expires'] and name not in jar,
                          f'{label} did not expire its authentication cookies')
            check(json.loads(body) == {'redirect_url': None}, f'{label} returned an unexpected logout response')
        else:
            check(not {'refresh_token', 'auth_method'}.intersection(cookies),
                  f'{label} changed the authentication cookies needed for retry')

    def browser(cookie=None):
        if cookie is None:
            return {'auth_method': 'local'}
        return {'auth_method': 'local', 'refresh_token': cookie}

    def refresh(label, cookie, expected=200, *, explicit_cookie=None, preserve_browser=False):
        headers = {'Cookie': f'refresh_token={cookie}'} if cookie else {}
        if explicit_cookie is not None:
            headers['x-refresh-token'] = explicit_cookie
        response, body = client.request(label, 'POST', '/auth/refresh', expected=expected,
                                        headers=headers, authenticated=False)
        if expected == 200:
            cookies = response_cookies(response)
            user = json.loads(body)['user']
            if preserve_browser:
                check('refresh_token' not in cookies, f'{label} changed the refresh cookie from the other login')
            else:
                check('refresh_token' in cookies and cookies['refresh_token'].value,
                      f'{label} did not set the current refresh cookie')
            current = user.get('refreshToken') if explicit_cookie is not None else cookies['refresh_token'].value
            access = user['accessToken']
            check(isinstance(access, str) and access and isinstance(current, str) and current,
                  f'{label} did not return the expected credentials')
            if explicit_cookie is not None and not preserve_browser:
                check(current == cookies['refresh_token'].value, f'{label} returned conflicting refreshed credentials')
            credentials.extend([current, access])
            return current

    unknown = secrets.token_urlsafe(32)
    credentials.append(unknown)
    with contextlib.closing(sqlite3.connect(database)) as connection:
        def stored_login_id(cookie):
            rows = connection.execute(
                'SELECT id FROM sessions WHERE refreshToken = ? OR lastRefreshToken = ?', (cookie, cookie)
            ).fetchall()
            check(len(rows) <= 1, 'A fixture credential matched more than one login')
            return rows[0][0] if rows else None

        def has_session(cookie):
            row, = connection.execute('SELECT COUNT(*) FROM sessions WHERE refreshToken = ?', (cookie,)).fetchone()
            return row == 1

        def session_count():
            row, = connection.execute('SELECT COUNT(*) FROM sessions').fetchone()
            return row

        for route in ('/logout', '/logout?allDevices=1'):
            # A sibling refresh session distinguishes a single-device logout from allDevices.
            _, sibling = login_for_logout(client, account, credentials)
            original_count = session_count()
            logout(route, 'Logout without a refresh cookie', browser())
            logout(route, 'Logout with an unknown refresh cookie', browser(unknown))
            check(has_session(sibling) and session_count() == original_count,
                  'Logout without a matching refresh cookie changed existing sessions')

            _, cookie = login_for_logout(client, account, credentials)
            check(has_session(cookie), 'New login did not persist a refresh session')
            with connection:
                updated = connection.execute(
                    'UPDATE sessions SET expiresAt = ? WHERE refreshToken = ?', ('2000-01-01 00:00:00 +00:00', cookie))
                check(updated.rowcount == 1, 'Could not expire the synthetic refresh session')

            logout(route, 'Logout with an expired refresh session', browser(cookie))
            check(not has_session(cookie), 'Logout did not delete the expired refresh session')
            check(has_session(sibling) and session_count() == original_count,
                  'An expired refresh cookie changed other sessions')
            logout(route, 'Repeat logout with a revoked refresh cookie', browser(cookie))
            check(has_session(sibling) and session_count() == original_count, 'Repeat logout changed existing sessions')
            print(f'PASS {route}: absent, unknown, expired and revoked cookies returned 200 and preserved other sessions.')

        for route in ('/logout', '/logout?allDevices=1'):
            _, sibling = login_for_logout(client, account, credentials)
            original_count = session_count()
            _, cookie = login_for_logout(client, account, credentials)
            check(has_session(cookie), 'New login did not persist a refresh session for the failure test')
            jar = browser(cookie)
            with connection:
                connection.execute("""
                    CREATE TRIGGER smoke_logout_delete_failure BEFORE DELETE ON sessions
                    BEGIN
                      SELECT RAISE(ABORT, 'synthetic logout storage failure');
                    END
                """)
            try:
                logout(route, 'Logout when SQLite rejects session deletion', jar, expected=500)
                check(jar == browser(cookie) and has_session(cookie) and has_session(sibling) and
                      session_count() == original_count + 1,
                      'Failed logout changed a browser cookie or a refresh session')
            finally:
                with connection:
                    connection.execute('DROP TRIGGER smoke_logout_delete_failure')
            logout(route, 'Retry logout after restoring SQLite session writes', jar)
            expected_count = original_count if route == '/logout' else 0
            check(not has_session(cookie) and session_count() == expected_count,
                  'A successful retry revoked the wrong refresh sessions')
            print(f'PASS {route}: SQLite rejection returned 500, browser cookies and DB state stayed intact, '
                  'and a retry using the same cookie jar returned 200 with the expected revocation scope.')

        _, sibling = login_for_logout(client, account, credentials)
        other_sessions = session_count()
        _, previous = login_for_logout(client, account, credentials)
        login_id = stored_login_id(previous)
        current = refresh('Rotate the session refresh cookie', previous)
        check(login_id is not None and current != previous
              and stored_login_id(current) == stored_login_id(previous) == login_id,
              'Refresh did not rotate credentials on the original login row')
        check(refresh('Continue the same browser login during rotation', current, explicit_cookie=previous) == current
              and stored_login_id(current) == login_id,
              'Grace-period renewal did not preserve browser continuity on the same login row')
        previous, current = current, refresh('Rotate the browser credentials on the same login', previous,
                                             explicit_cookie=current)
        check(current != previous and stored_login_id(current) == stored_login_id(previous) == login_id,
              'Renewal did not keep the browser on the original login row')
        logout('/logout', 'Sign out the same browser login during rotation', browser(current), explicit_cookie=previous)
        check(stored_login_id(current) is None and has_session(sibling) and session_count() == other_sessions,
              'Single-device logout with a previous cookie left the rotated session or removed another session')
        refresh('The rotated current cookie cannot refresh after logout', current, expected=401)
        refresh('The previous cookie cannot refresh after logout', previous, expected=401)
        sibling = refresh('Another login can still refresh after single-device logout', sibling)
        check(has_session(sibling), 'A sibling login lost its persisted refresh session')
        print('PASS /logout rotation: renewal updated the browser for the same login row; '
              'sign-out cleared its cookies and revoked that row while retaining the sibling login.')

        _, previous = login_for_logout(client, account, credentials)
        current = refresh('Rotate a second synthetic session', previous)
        check(current != previous and has_session(current), 'Second refresh did not rotate the persisted cookie')
        with connection:
            updated = connection.execute(
                'UPDATE sessions SET lastRefreshTokenExpiresAt = ? WHERE refreshToken = ? AND lastRefreshToken = ?',
                ('2000-01-01 00:00:00 +00:00', current, previous))
            check(updated.rowcount == 1, 'Could not expire only the synthetic rotation grace period')
        refresh('Reject the previous cookie outside the grace period', previous, expected=401)
        logout('/logout', 'Idempotent single-device logout with a cookie outside grace', browser(previous))
        check(has_session(current) and has_session(sibling) and session_count() == other_sessions + 1,
              'A cookie outside grace revoked a valid login session')
        current = refresh('The valid current cookie can still refresh outside grace', current)
        logout('/logout', 'Close the second synthetic session with its current cookie', browser(current))
        check(not has_session(current) and has_session(sibling) and session_count() == other_sessions,
              'Current-cookie logout did not retain its single-session semantics')
        print('PASS /logout rotation boundary: the previous cookie outside grace left the current login intact; '
              'its current cookie refreshed and could then log out normally.')

        def verify_expired_rotation():
            _, sibling_cookie = login_for_logout(client, account, credentials)
            for first_alias in ('previous', 'current'):
                _, prior_cookie = login_for_logout(client, account, credentials)
                active_cookie = refresh('Rotate the session before database expiration', prior_cookie)
                check(refresh('Confirm the previous cookie is still within grace', prior_cookie) == active_cookie,
                      'The previous cookie did not find the current session before expiration')
                with connection:
                    updated = connection.execute(
                        'UPDATE sessions SET expiresAt = ? WHERE refreshToken = ? AND lastRefreshToken = ?',
                        ('2000-01-01 00:00:00 +00:00', active_cookie, prior_cookie))
                    check(updated.rowcount == 1, 'Could not expire the synthetic session without changing rotation grace')
                aliases = [('previous', prior_cookie), ('current', active_cookie)]
                if first_alias == 'current':
                    aliases.reverse()
                for label, selected_cookie in aliases:
                    refresh(f'{label.capitalize()} cookie cannot refresh an expired stored session',
                            selected_cookie, expected=401)
                check(not has_session(active_cookie) and has_session(sibling_cookie),
                      'Expired-session cleanup affected the wrong login')
            refresh('The sibling can still refresh after the other sessions expired', sibling_cookie)
            print('PASS refresh expiration: each cookie independently got 401 on an expired stored session during '
                  'grace, regardless of which was presented first; the sibling login could still refresh.')

        def verify_credential_precedence():
            _, browser_cookie = login_for_logout(client, account, credentials)
            _, header_cookie = login_for_logout(client, account, credentials)
            browser_id, header_id = stored_login_id(browser_cookie), stored_login_id(header_cookie)
            check(browser_id is not None and header_id is not None and browser_id != header_id,
                  'Expected separate login rows for the independent clients')
            # Normal explicit headers may be present alongside the same cookie.
            header_cookie = refresh('Refresh with the same header and cookie', header_cookie,
                                    explicit_cookie=header_cookie)
            refreshed = refresh('Refresh with a header for one login and cookie for another', browser_cookie,
                                explicit_cookie=header_cookie, preserve_browser=True)
            check(stored_login_id(refreshed) == header_id and stored_login_id(browser_cookie) == browser_id
                  and not has_session(header_cookie),
                  'Conflicting refresh did not rotate the header-selected session only')
            jar = browser(browser_cookie)
            logout('/logout', 'Logout with a header for one login and cookie for another', jar,
                   explicit_cookie=refreshed, preserve_browser=True)
            check(jar == browser(browser_cookie) and stored_login_id(browser_cookie) == browser_id
                  and stored_login_id(refreshed) is None,
                  'Conflicting logout did not revoke the header-selected session only')
            refresh('The header-selected login cannot refresh after logout', None, expected=401,
                    explicit_cookie=refreshed)
            refresh('The other browser login can still refresh', jar['refresh_token'])
            print('PASS refresh and logout precedence: matching carriers work; with conflicting carriers both used '
                  'the explicit header and preserved the other login and its browser cookies.')

        verify_expired_rotation()
        verify_credential_precedence()


def verify_logout_ends_read(client, item, account, sample, credentials):
    client.token, cookie = login_for_logout(client, account, credentials)
    playback = start_playback(client, item)
    session = identifier(playback['id'])
    credentials.append(session)
    track = playback['audioTracks'][0]['index']
    route = f'/public/session/{session}/track/{track}'
    request_headers = {'Range': 'bytes=0-63'}
    client.request('Active track before logout', 'GET', route, expected=206, headers=request_headers, authenticated=False)
    logout_headers = {'Cookie': f'refresh_token={cookie}'}
    if sample.stat().st_size >= 512 * 1024:
        with contextlib.closing(UnixConnection(client.path)) as transport:
            transport.connect()
            transport.sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 16 * 1024)
            transport.request('GET', route, headers={'Range': 'bytes=0-', 'Connection': 'close'})
            response = transport.getresponse()
            check(response.status == 206 and len(response.read(64)) == 64, 'Long media read never started')
            client.request('Logout while track responses are open', 'POST', '/logout', headers=logout_headers)
            try:
                response.read()
            except http.client.IncompleteRead:
                pass
            else:
                raise SmokeError('An open long track read completed after logout')
    else:
        client.request('Logout with an open playback session', 'POST', '/logout', headers=logout_headers)
    client.request('Track capability rejected after logout', 'GET', route, expected=404,
                   headers=request_headers, authenticated=False)
    login(client, account)
    credentials.append(client.token)
    playback = start_playback(client, item)
    session = identifier(playback['id'])
    credentials.append(session)
    route = f"/public/session/{session}/track/{playback['audioTracks'][0]['index']}"
    client.request('Active track before Bearer-only logout', 'GET', route, expected=206,
                   headers=request_headers, authenticated=False)
    client.request('Bearer-only logout', 'POST', '/logout')
    client.request('Bearer-only logout revoked the track capability', 'GET', route, expected=404,
                   headers=request_headers, authenticated=False)


def verify_device_playback_isolation(client, first_item, second_library, account, credentials, data):
    entries = client.json('List the second library', 'GET', f'/api/libraries/{second_library}/items').get('results', [])
    check(len(entries) == 1, 'Expected one title in the second test library')
    second_item = identifier(entries[0].get('id'))

    def sign_in_and_play(item):
        player = Client(client.path)
        login(player, account)
        credentials.append(player.token)
        playback = start_playback(player, item)
        session_id = identifier(playback['id'])
        credentials.append(session_id)
        return player, f"/public/session/{session_id}/track/{playback['audioTracks'][0]['index']}"

    def read(player, route, expected=206):
        player.request('Read the current player track', 'GET', route, expected=expected,
                       headers={'Range': 'bytes=0-63'}, authenticated=False)

    first, first_track = sign_in_and_play(first_item)
    second, second_track = sign_in_and_play(second_item)
    read(first, first_track)
    read(second, second_track)
    with contextlib.closing(sqlite3.connect(data / 'config' / 'absdatabase.sqlite', timeout=10)) as connection:
        with connection:
            connection.execute("""
                CREATE TRIGGER smoke_playback_logout_failure BEFORE DELETE ON sessions
                BEGIN SELECT RAISE(ABORT, 'synthetic session cleanup failure'); END
            """)
        try:
            first.request('Sign-out storage failure', 'POST', '/logout', expected=500)
            read(first, first_track)
            read(second, second_track)
        finally:
            with connection:
                connection.execute('DROP TRIGGER smoke_playback_logout_failure')

    first.request('Sign out the first device', 'POST', '/logout')
    read(first, first_track, expected=404)
    read(second, second_track)

    replacement, replacement_track = sign_in_and_play(first_item)
    read(replacement, replacement_track)
    read(second, second_track)
    replacement.request('Sign out all devices', 'POST', '/logout?allDevices=1')
    read(replacement, replacement_track, expected=404)
    read(second, second_track, expected=404)
    print('PASS: a failed sign-out preserves both players; single-device sign-out closes only its player; all-device sign-out closes both.')


def verify_library_access_revocation(admin, library, replacement_library, item, account, credentials):
    login(admin, account)
    credentials.append(admin.token)
    reader_account = {'username': 'm1-library-reader', 'password': secrets.token_urlsafe(32)}
    credentials.append(reader_account['password'])
    result = admin.json('Create a restricted reader', 'POST', '/api/users',
                        payload={**reader_account, 'type': 'user', 'isActive': True,
                                 'librariesAccessible': [library],
                                 'permissions': {'accessAllLibraries': False, 'canUpdate': False}})
    user_id = identifier(result['user']['id'])
    reader = Client(admin.path)
    reader.token = reader.json('Sign in restricted reader', 'POST', '/login', payload=reader_account)['user']['accessToken']
    credentials.append(reader.token)
    reader.reject_json('Restricted reader cannot edit a book', 'PATCH', f'/api/items/{item}/media', 403,
                       {'metadata': {'title': 'Rejected edit'}})
    playback = start_playback(reader, item)
    session = identifier(playback['id'])
    credentials.append(session)
    route = f"/public/session/{session}/track/{playback['audioTracks'][0]['index']}"
    request_headers = {'Range': 'bytes=0-63'}
    reader.request('Read before library permission is revoked', 'GET', route,
                   expected=206, headers=request_headers, authenticated=False)
    payload = {'librariesAccessible': [replacement_library], 'permissions': {'accessAllLibraries': False}} if replacement_library else {'isActive': False}
    updated = admin.json('Revoke library access for reader', 'PATCH', f'/api/users/{user_id}', payload=payload)
    permissions = updated['user']['permissions']
    if replacement_library:
        allowed = updated['user'].get('librariesAccessible', permissions.get('librariesAccessible'))
        check(permissions['accessAllLibraries'] is False and allowed == [replacement_library],
              'Library-access update did not persist before testing the old media URL')
    else:
        check(updated['user']['isActive'] is False, 'Reader disabling did not persist before testing the old media URL')
    reader.request('Revoked library access invalidates existing media capability', 'GET', route,
                   expected=404, headers=request_headers, authenticated=False)


BOOK_TITLE = 'M1 Edited Book'
BOOK_AUTHOR = 'M1 Sample Author'
COLLECTION_NAME = 'M1 Sample Collection'


def verify_book_writes(client, library, item, collection):
    record = client.json('Read edited book', 'GET', f'/api/items/{item}')
    metadata = record.get('media', {}).get('metadata', {})
    authors = metadata.get('authors', [])
    check(record.get('id') == item and metadata.get('title') == BOOK_TITLE
          and any(isinstance(author, dict) and author.get('name') == BOOK_AUTHOR for author in authors),
          'The same book did not retain its edited title and author')
    saved = client.json('Read collection', 'GET', f'/api/collections/{collection}')
    check(saved.get('id') == collection and saved.get('libraryId') == library
          and saved.get('name') == COLLECTION_NAME
          and [book.get('id') for book in saved.get('books', [])] == [item],
          'The collection did not retain its name and exact book membership')


def exercise_book_writes(client, library, item, *, verify_m1=False):
    changed = client.json('Edit title and author', 'PATCH', f'/api/items/{item}/media',
                          payload={'metadata': {'title': BOOK_TITLE, 'authors': [{'name': BOOK_AUTHOR}]}})
    check(changed.get('updated') is True, 'The original book was not updated')
    record = client.json('Create collection with the book', 'POST', '/api/collections',
                         payload={'libraryId': library, 'name': COLLECTION_NAME, 'books': [item]})
    collection = identifier(record.get('id'))
    verify_book_writes(client, library, item, collection)
    if verify_m1:
        rescan = client.json('Rescan edited book', 'POST', f'/api/items/{item}/scan')
        check(rescan.get('result') in {'UPTODATE', 'UPDATED'}, 'The edited book could not be rescanned')
        for _ in range(2):
            client.json('Add existing collection member', 'POST', f'/api/collections/{collection}/book', payload={'id': item})
        verify_book_writes(client, library, item, collection)
    return collection


def verify_cross_library_collection_write(client, library, item, collection, sample, timeout):
    second = client.json('Create separate library', 'POST', '/api/libraries', payload={
        'name': 'M1 Other Library', 'mediaType': 'book', 'folders': [{'path': 'm1-secondary'}],
        'settings': {'disableWatcher': True}
    })
    second_ids = identifier(second.get('id')), identifier(second['folders'][0].get('id'))
    upload_sample(client, second_ids, sample)
    second_item = scan_one(client, second_ids[0], timeout)
    for route, payload in (
        ('/api/collections', {'libraryId': library, 'name': 'Invalid mixed collection', 'books': [item, second_item]}),
        (f'/api/collections/{collection}/book', {'id': second_item}),
        (f'/api/collections/{collection}/batch/add', {'books': [item, second_item]})
    ):
        client.request('Reject cross-library collection write', 'POST', route, expected=400,
                       body=json.dumps(payload).encode(), headers={'Content-Type': 'application/json'})
    verify_book_writes(client, library, item, collection)
    collections = client.json('List collections after rejected create', 'GET', '/api/collections').get('collections', [])
    check(all(record.get('name') != 'Invalid mixed collection' for record in collections),
          'A failed cross-library request left a partial collection')
    return second_ids[0]


def verify_logs(data, credentials):
    needles = [value.encode() for value in credentials]
    for path in (data / 'metadata' / 'logs').rglob('*'):
        if not path.is_file() or path.is_symlink():
            continue
        log = path.read_bytes()
        check(not any(secret in log for secret in needles), 'An app log retained a smoke-test credential')


def smoke(source, bun, sample, timeout, scratch_root, book_writes=False, verify_m1=False, verify_order=False,
          verify_expiry=False, verify_logout=False):
    account = {'username': 'm0-smoke', 'password': secrets.token_urlsafe(32)}
    credentials = [account['password']]
    library_path = 'm1-primary' if verify_m1 else '.'
    with tempfile.TemporaryDirectory(prefix='abs-m0-', dir=scratch_root) as temporary:
        scratch = Path(temporary).resolve()
        package = scratch / 'package'
        package_copy(source, package)
        for name in ('home', 'tmp', 'cache', 'data'):
            (scratch / name).mkdir(mode=0o700)

        with boot(package, scratch, bun, 1, timeout) as client:
            check(client.json('Fresh app status', 'GET', '/status').get('isInit') is False,
                  'A fresh private data root should require administrator setup')
            for name in ('config', 'metadata', 'library', 'tmp', 'backups'):
                mode = (scratch / 'data' / name).lstat().st_mode
                check(stat.S_ISDIR(mode) and stat.S_IMODE(mode) == 0o700, 'A required app data directory is not private')
            verify_web(client, package / 'web', ['/', '/login/', '/upload/', '/config/libraries/'])
            verify_media_tools_private(client)
            if verify_m1:
                client.request('Reject empty initial password', 'POST', '/init', expected=400,
                               body=json.dumps({'newRoot': {'username': account['username'], 'password': ''}}).encode(),
                               headers={'Content-Type': 'application/json'})
            client.request('Administrator initialization', 'POST', '/init', body=json.dumps({'newRoot': account}).encode(),
                           headers={'Content-Type': 'application/json'})
            check(client.json('Initialized app status', 'GET', '/status').get('isInit') is True,
                  'Administrator setup did not initialize the app')
            if verify_m1:
                client.request('Reject administrator reinitialization', 'POST', '/init', expected=409,
                               body=json.dumps({'newRoot': account}).encode(), headers={'Content-Type': 'application/json'})
                wrong_password = secrets.token_urlsafe(32)
                credentials.append(wrong_password)
                client.request('Reject wrong administrator password', 'POST', '/login', expected=401,
                               body=json.dumps({**account, 'password': wrong_password}).encode(),
                               headers={'Content-Type': 'application/json'})
            login(client, account)
            credentials.append(client.token)
            check(libraries(client) == [], 'The new administrator should start with an empty library list')
            root = client.json('Private library directory listing', 'GET', '/api/filesystem?path=.&level=1')
            check(root.get('directories') == [], 'The fresh private library root should be empty')
            library = {'name': LIBRARY_NAME, 'mediaType': 'book', 'folders': [{'path': library_path}]}
            if sample:
                # Isolate the explicit scan from the file watcher's automatic scan.
                library['settings'] = {'disableWatcher': True}
            created = client.json('Library creation', 'POST', '/api/libraries', payload=library)
            ids = library_record(created, library_path)
            verify_web(client, package / 'web', [f'/library/{ids[0]}/bookshelf'])

        uploads = scratch / 'data' / 'tmp'
        incomplete = uploads / 'tmp-interrupted'
        unrelated = uploads / 'other-data'
        incomplete.write_bytes(b'interrupted smoke-test upload')
        unrelated.write_bytes(b'preserve unrelated data')

        book_checkpoint = None
        playback_item = None
        active_before_restart = None
        other_library = None
        with boot(package, scratch, bun, 2, timeout) as client:
            check(client.json('Restarted app status', 'GET', '/status').get('isInit') is True,
                  'Administrator setup did not persist after restart')
            check(not incomplete.exists() and unrelated.read_bytes() == b'preserve unrelated data',
                  'Restart did not clean the interrupted upload and preserve unrelated data')
            login(client, account)
            credentials.append(client.token)
            records = libraries(client)
            check(isinstance(records, list) and len(records) == 1 and library_record(records[0], library_path) == ids,
                  'The same private library and folder did not persist after restart')
            if verify_logout or verify_m1:
                verify_logout_cookie_contract(client, account, scratch / 'data', credentials)
                login(client, account)
                credentials.append(client.token)
            if sample:
                if verify_m1:
                    verify_upload_limits_and_abort(client, ids, scratch / 'data')
                    bad_title = 'M1 Corrupt Upload'
                    upload_audio(client, ids, b'not an audio file', title=bad_title, expected=422)
                    check(not (scratch / 'data' / 'library' / library_path / bad_title).exists(),
                          'A corrupt upload left a directory in the private library')
                closed_session, item = scan_and_range(client, package, ids, sample, timeout)
                credentials.append(closed_session)
                if verify_order:
                    active_before_restart = verify_rewind(client, item, credentials)
                    playback_item = item
                if book_writes:
                    collection = exercise_book_writes(client, ids[0], item, verify_m1=verify_m1)
                    book_checkpoint = item, collection
                    if verify_m1:
                        other_library = verify_cross_library_collection_write(client, ids[0], item, collection, sample, timeout)

        if book_checkpoint or playback_item:
            with boot(package, scratch, bun, 3, timeout) as client:
                login(client, account)
                credentials.append(client.token)
                if book_checkpoint:
                    verify_book_writes(client, ids[0], *book_checkpoint)
                if playback_item:
                    client.request('Reject formerly active track after backend restart', 'GET', active_before_restart,
                                   expected=404, headers={'Range': 'bytes=0-63'}, authenticated=False)
                    verify_restart_and_reset(client, playback_item, credentials)
                    if verify_expiry:
                        verify_media_lease(client, playback_item, credentials)
                    verify_logout_ends_read(client, playback_item, account, sample, credentials)
                    if other_library:
                        login(client, account)
                        credentials.append(client.token)
                        verify_device_playback_isolation(client, playback_item, other_library, account, credentials, scratch / 'data')
                    verify_library_access_revocation(client, ids[0], other_library, playback_item, account, credentials)

        verify_logs(scratch / 'data', credentials)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('package', type=Path, help='Built .acde directory or its installed copy')
    parser.add_argument('--bun', default='bun', help='Path or command for the packaged backend Bun runtime')
    parser.add_argument('--sample', type=Path, help='Authorized audio file for optional Linux x86_64 upload, scan and Range checks')
    parser.add_argument('--verify-book-writes', action='store_true',
                        help='Also verify title/author edits and collection membership across a backend restart; requires --sample')
    parser.add_argument('--verify-m1', action='store_true',
                        help='Also check M1 sign-in, corrupt upload cleanup, metadata rescan and repeat collection additions')
    parser.add_argument('--verify-playback-order', action='store_true',
                        help='Also check transactional rewind, late writes, restart and reset with an audio sample longer than 75 seconds')
    parser.add_argument('--verify-logout', action='store_true',
                        help='Verify logout cookie idempotency and SQLite failure handling without a media sample')
    parser.add_argument('--verify-lease-expiry', action='store_true',
                        help='With playback ordering, wait out the real 90-second media lease and check Range cannot renew it')
    parser.add_argument('--timeout', type=float, default=45, help='Maximum seconds per startup or scan')
    parser.add_argument('--scratch-root', type=Path, default=Path('/tmp'), help='Temporary directory parent with a short Unix socket path')
    args = parser.parse_args()
    try:
        check(sys.platform in {'darwin', 'linux'}, 'This smoke test requires macOS or Linux Unix sockets')
        check(0 < args.timeout <= 180, 'Set timeout between 0 and 180 seconds')
        check(not args.sample or (sys.platform == 'linux' and os.uname().machine == 'x86_64'),
              'Packaged media execution requires Linux x86_64')
        check(not (args.verify_book_writes or args.verify_m1 or args.verify_playback_order) or args.sample,
              'Book write, M1 and playback ordering verification require --sample')
        check(not args.verify_lease_expiry or args.verify_playback_order, 'Lease expiry verification requires --verify-playback-order')
        bun = shutil.which(args.bun)
        check(bun, 'Provide an installed Bun executable with --bun')
        smoke(args.package.resolve(), str(Path(bun).resolve()), args.sample, args.timeout, args.scratch_root.resolve(),
              args.verify_book_writes or args.verify_m1, args.verify_m1, args.verify_playback_order, args.verify_lease_expiry,
              args.verify_logout)
    except SmokeError as error:
        print(f'M0 package smoke failed: {error}', file=sys.stderr)
        return 1
    except (OSError, ValueError, TypeError, AttributeError, http.client.HTTPException, subprocess.SubprocessError) as error:
        print(f'M0 package smoke failed: {type(error).__name__}', file=sys.stderr)
        return 1
    print('PASS: packaged Unix socket, Nuxt pages and assets, administrator login, private library and restart persistence.')
    print('PASS: the packaged backend denied direct and normalized media tool URLs.')
    print('PASS: uploaded and scanned authorized audio, then verified the protected byte range.' if args.sample else
          'SKIP: media upload, scan and Range checks require an authorized --sample on Linux x86_64.')
    if args.verify_book_writes or args.verify_m1:
        print('PASS: edited the original book title and author, created a collection with it, and read both back after restart.')
    if args.verify_m1:
        print('PASS: rejected invalid sign-in, corrupt and oversized media, cleaned interrupted uploads, preserved metadata on rescan and prevented duplicate collection members.')
    if args.verify_logout or args.verify_m1:
        print('PASS: stale logout kept other sessions; failed SQLite deletes retained retry cookies; retries revoked only the authorized sessions.')
    if args.verify_playback_order:
        print('PASS: confirmed ordered progress, restart invalidation, deletion tombstones, logout and library-access revocation.')
    if args.verify_lease_expiry:
        print('PASS: a live Range request worked before lease expiry and did not keep the session open past 90 seconds.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
