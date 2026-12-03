"""Grader: fail when a routed Blazor upload page does not react to a file selection.

Usage: python3 check_interactive_route.py <route>

Builds the app, runs the built assembly on a free loopback port with a minimal environment,
and opens <route> in a headless Chromium browser (Chrome, Chromium, or Edge; the browser
sandbox stays enabled). It selects a small valid PDF in every <input type="file"> and passes
only when the selected file name appears in the visible page text, as the stimulus requires
("sees its name and size before upload"). Each attempt uses a new random file name, so the
browser raises a new change event even when the handler attaches late (for example, after
prerendering). A static SSR page cannot run
InputFile's OnChange, so the name never appears. The check is independent of the way the
render mode is declared (page, <Routes>, expression, attribute, or prerender: false) and of
the page layout. It checks the selection step only; it does not submit the upload.

It fails, with a clear reason, when no Chromium browser is available or the DevTools
Protocol rejects the selection. One overall deadline bounds every step and keeps time for
process cleanup, so the check ends before the outer grader timeout.
"""

import base64
import json
import os
import secrets
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from types import SimpleNamespace

# The eval gives this grader 6 minutes. Stop all work earlier and keep time for cleanup.
TOTAL_BUDGET_S = 330
CLEANUP_RESERVE_S = 20
BUILD_TIMEOUT_S = 240
TARGET_TIMEOUT_S = 60
STARTUP_TIMEOUT_S = 90
REQUEST_TIMEOUT_S = 10
START = time.monotonic()


def remaining(limit):
    """Seconds for the next step: at most limit, and never past the overall deadline."""
    left = START + TOTAL_BUDGET_S - CLEANUP_RESERVE_S - time.monotonic()
    return max(0.0, min(limit, left))

# The generated app is untrusted: pass only what the .NET host needs, never tokens.
ENV_ALLOWLIST = ("PATH", "HOME", "TMPDIR", "TEMP", "TMP", "DOTNET_ROOT", "NUGET_PACKAGES",
                 "XDG_DATA_HOME", "SYSTEMROOT", "USERPROFILE", "LOCALAPPDATA", "APPDATA")


def child_env(port):
    env = {k: os.environ[k] for k in ENV_ALLOWLIST if k in os.environ}
    env.update({
        "DOTNET_CLI_TELEMETRY_OPTOUT": "1",
        "DOTNET_NOLOGO": "1",
        "DOTNET_GENERATE_ASPNET_CERTIFICATE": "false",
        "ASPNETCORE_ENVIRONMENT": "Development",
        "ASPNETCORE_URLS": f"http://127.0.0.1:{port}",
    })
    return env


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def find_project():
    projects = [f for f in os.listdir(".") if f.endswith(".csproj")]
    if len(projects) != 1:
        sys.exit(f"FAIL: expected one .csproj in the working directory, found {projects}")
    return projects[0]


def group_args():
    """Start a child in its own process group so that stop_tree can kill all its descendants."""
    if os.name == "posix":
        return {"start_new_session": True}
    return {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP}


def stop_tree(proc):
    """Kill proc and its descendants, in bounded time. Call it before proc is reaped."""
    if os.name == "nt":
        if proc.poll() is None:
            try:
                subprocess.run(["taskkill", "/T", "/F", "/PID", str(proc.pid)],
                               capture_output=True, timeout=10)
            except subprocess.TimeoutExpired:
                pass
            if proc.poll() is None:
                proc.kill()
    else:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        pass


def run(cmd, env, timeout, step):
    if timeout <= 0:
        sys.exit(f"FAIL: no time left in the grader budget before {step}")
    # Files, not pipes: a descendant that keeps a pipe open cannot block the grader.
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        proc = subprocess.Popen(cmd, env=env, stdin=subprocess.DEVNULL, stdout=out, stderr=err,
                                **group_args())
        try:
            proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            stop_tree(proc)
            sys.exit(f"FAIL: {step} did not finish within {timeout:.0f}s")
        out.seek(0)
        err.seek(0)
        return SimpleNamespace(returncode=proc.returncode,
                               stdout=out.read().decode("utf-8", "replace"),
                               stderr=err.read().decode("utf-8", "replace"))


BROWSER_NAMES = ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser",
                 "microsoft-edge", "msedge", "chrome")
WINDOWS_BROWSERS = (r"Google\Chrome\Application\chrome.exe", r"Microsoft\Edge\Application\msedge.exe")
BROWSER_START_TIMEOUT_S = 30
BEHAVIOR_TIMEOUT_S = 45


def sample_pdf():
    """A small, structurally valid one-page PDF with a correct xref table and startxref."""
    objects = [b"<< /Type /Catalog /Pages 2 0 R >>",
               b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
               b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>"]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += b"%d 0 obj\n" % number + body + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1)
    out += b"".join(b"%010d 00000 n \n" % offset for offset in offsets)
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objects) + 1, xref)
    return bytes(out)


SAMPLE_PDF = sample_pdf()


def find_browser():
    for name in BROWSER_NAMES:
        path = shutil.which(name)
        if path:
            return path
    if os.name == "nt":
        for base in filter(None, (os.environ.get("PROGRAMFILES"), os.environ.get("PROGRAMFILES(X86)"),
                                  os.environ.get("LOCALAPPDATA"))):
            for rel in WINDOWS_BROWSERS:
                path = os.path.join(base, rel)
                if os.path.isfile(path):
                    return path
    return None


class DevTools:
    """A minimal Chrome DevTools Protocol client over a stdlib WebSocket (no packages)."""

    def __init__(self, ws_url, timeout):
        url = urllib.parse.urlparse(ws_url)
        if url.hostname not in ("127.0.0.1", "localhost"):
            raise RuntimeError(f"refusing a non-loopback DevTools endpoint: {ws_url}")
        self.sock = socket.create_connection((url.hostname, url.port), timeout=timeout)
        key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall((f"GET {url.path} HTTP/1.1\r\nHost: {url.hostname}:{url.port}\r\n"
                           "Upgrade: websocket\r\nConnection: Upgrade\r\n"
                           f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        self.buf = b""
        while b"\r\n\r\n" not in self.buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise ConnectionError("DevTools closed the handshake")
            self.buf += chunk
        head, self.buf = self.buf.split(b"\r\n\r\n", 1)
        if b" 101 " not in head.split(b"\r\n", 1)[0]:
            raise ConnectionError("DevTools refused the WebSocket upgrade")
        self.next_id = 0

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass

    def _read(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise ConnectionError("DevTools connection closed")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def _send(self, text):
        data = text.encode()
        mask = os.urandom(4)
        header = bytearray([0x81])
        if len(data) < 126:
            header.append(0x80 | len(data))
        elif len(data) < 65536:
            header.append(0x80 | 126)
            header += struct.pack(">H", len(data))
        else:
            header.append(0x80 | 127)
            header += struct.pack(">Q", len(data))
        self.sock.sendall(bytes(header) + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def _message(self):
        parts = []
        while True:
            b0, b1 = self._read(2)
            size = b1 & 0x7F
            if size == 126:
                size = struct.unpack(">H", self._read(2))[0]
            elif size == 127:
                size = struct.unpack(">Q", self._read(8))[0]
            mask = self._read(4) if b1 & 0x80 else None
            payload = self._read(size)
            if mask:
                payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
            opcode = b0 & 0x0F
            if opcode == 8:
                raise ConnectionError("DevTools closed the connection")
            if opcode in (0, 1, 2):
                parts.append(payload)
                if b0 & 0x80:
                    return b"".join(parts).decode("utf-8", "replace")

    def call(self, method, **params):
        self.next_id += 1
        self._send(json.dumps({"id": self.next_id, "method": method, "params": params}))
        while True:
            msg = json.loads(self._message())
            if msg.get("id") == self.next_id:
                if "error" in msg:
                    raise RuntimeError(f"{method}: {msg['error']}")
                return msg.get("result", {})

    def value(self, expression):
        result = self.call("Runtime.evaluate", expression=expression, returnByValue=True)
        return result.get("result", {}).get("value")


def browser_env(home):
    env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR",
                                      "LOCALAPPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)")
           if k in os.environ}
    env["HOME"] = home
    return env


def open_devtools(browser, workdir):
    profile = os.path.join(workdir, "profile")
    proc = subprocess.Popen([browser, "--headless=new", "--remote-debugging-port=0",
                             "--remote-debugging-address=127.0.0.1", f"--user-data-dir={profile}",
                             "--no-first-run", "--no-default-browser-check", "--disable-extensions",
                             "--disable-gpu", "--disable-dev-shm-usage", "about:blank"],
                            env=browser_env(workdir), stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, **group_args())
    active = os.path.join(profile, "DevToolsActivePort")
    deadline = time.monotonic() + remaining(BROWSER_START_TIMEOUT_S)
    while time.monotonic() < deadline and proc.poll() is None:
        try:
            with open(active, encoding="utf-8") as f:
                port = int(f.readline().strip())
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=5) as resp:
                targets = json.load(resp)
            page = next(t for t in targets if t.get("type") == "page")
            return proc, DevTools(page["webSocketDebuggerUrl"], REQUEST_TIMEOUT_S)
        except Exception:
            time.sleep(0.5)
    stop_tree(proc)
    raise RuntimeError(f"the browser did not expose DevTools in time (exit code {proc.poll()})")


def selection_is_shown(url, workdir):
    """Return (ok, reason): select a PDF in each file input and wait for its name to be shown."""
    browser = find_browser()
    if browser is None:
        return False, "no Chromium browser (Chrome, Chromium, or Edge) found; behavior not checked"
    proc, tools = open_devtools(browser, workdir)
    try:
        tools.call("Page.navigate", url=url)
        names = []
        inputs = selected = 0
        last_error = None
        budget = remaining(BEHAVIOR_TIMEOUT_S)
        deadline = time.monotonic() + budget
        while time.monotonic() < deadline:
            # A new name each attempt makes the browser raise a new change event, so a
            # handler that attaches after the first selection still sees one.
            name = f"grader-{secrets.token_hex(4)}.pdf"
            with open(os.path.join(workdir, name), "wb") as f:
                f.write(SAMPLE_PDF)
            names.append(name)
            inputs = tools.value("document.querySelectorAll('input[type=file]').length") or 0
            for i in range(inputs):
                found = tools.call("Runtime.evaluate",
                                   expression=f"document.querySelectorAll('input[type=file]')[{i}]")
                object_id = found.get("result", {}).get("objectId")
                if object_id:
                    try:
                        tools.call("DOM.setFileInputFiles", files=[os.path.join(workdir, name)],
                                   objectId=object_id)
                        selected += 1
                    except RuntimeError as e:
                        last_error = e
            time.sleep(1.5)
            if tools.value(f"!!document.body && {json.dumps(names)}"
                           ".some(n => document.body.innerText.includes(n))"):
                return True, "the page shows the selected file name, so the file input is interactive"
        if not inputs:
            return False, f"no file input appeared within {budget:.0f}s"
        if not selected:
            return False, f"the browser could not select a file in the file input: {last_error}"
        return False, (f"the selected file name did not appear within {budget:.0f}s; "
                       "the file input does not react (for example, the page renders as static SSR)")
    finally:
        tools.close()
        stop_tree(proc)


def main():
    if len(sys.argv) != 2:
        sys.exit("usage: check_interactive_route.py <route>")
    route = sys.argv[1]
    project = find_project()
    port = free_port()
    env = child_env(port)

    build = run(["dotnet", "build", project, "--no-restore", "-nologo", "-v:q", "-nodeReuse:false"],
                env, remaining(BUILD_TIMEOUT_S), "the build")
    if build.returncode != 0:
        sys.exit("FAIL: build failed\n" + build.stdout[-4000:])
    target = run(["dotnet", "msbuild", project, "-getProperty:TargetPath", "-nologo", "-nodeReuse:false"],
                 env, remaining(TARGET_TIMEOUT_S), "the target path lookup")
    target_path = target.stdout.strip()
    if target.returncode != 0 or not os.path.isfile(target_path):
        sys.exit(f"FAIL: could not resolve the built assembly: {target_path!r}")

    html = None
    result = None
    with tempfile.TemporaryFile(mode="w+") as log, \
            tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as workdir:
        proc = subprocess.Popen(["dotnet", target_path, "--urls", env["ASPNETCORE_URLS"]],
                                env=env, stdin=subprocess.DEVNULL, stdout=log,
                                stderr=subprocess.STDOUT, **group_args())
        try:
            deadline = time.monotonic() + remaining(STARTUP_TIMEOUT_S)
            url = f"http://127.0.0.1:{port}{route}"
            while time.monotonic() < deadline and proc.poll() is None:
                try:
                    with urllib.request.urlopen(url, timeout=max(1, remaining(REQUEST_TIMEOUT_S))) as resp:
                        html = resp.read().decode("utf-8", "replace")
                    break
                except Exception:
                    time.sleep(1)
            if html is not None:
                try:
                    result = selection_is_shown(url, workdir)
                except Exception as e:
                    result = (False, f"browser check error: {e}")
        finally:
            stop_tree(proc)
        if html is None:
            log.seek(0)
            sys.exit(f"FAIL: {route} did not respond in time\n" + log.read()[-4000:])

    ok, reason = result
    print(("PASS: " if ok else "FAIL: ") + f"{route}: {reason}")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
