"""Grader: fail when a routed Blazor page renders its file input as static SSR.

Usage: python3 check_interactive_route.py <route>

Builds the app, runs the built assembly on a free loopback port with a minimal
environment, and fetches <route>. It passes only when the page's <input type="file">
is inside an interactive Blazor component marker (page-level @rendermode, a mode on
<Routes>, or an interactive child component). Static SSR output has no such marker, so
InputFile's OnChange can never run. Markers in <head> (for example an interactive
HeadOutlet) and interactive siblings do not count. This proves an interactive render marker
only; it does not open a browser or exercise the SignalR circuit. Known limit: when the page
renders no file input at all (for example, InputFile hidden until OnAfterRender), any
non-prerendered interactive component in <body> passes, because a server marker does not
identify its component. Failing that case would reject valid pages that use
`prerender: false`. A static page that renders InputFile still fails.
"""

import json
import os
import re
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

BUILD_TIMEOUT_S = 240
STARTUP_TIMEOUT_S = 90
REQUEST_TIMEOUT_S = 10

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


def run(cmd, env, timeout):
    return subprocess.run(cmd, env=env, timeout=timeout, capture_output=True, text=True)


def stop(proc):
    if proc.poll() is not None:
        return
    try:
        if os.name == "posix":
            os.killpg(proc.pid, signal.SIGKILL)
        else:
            proc.kill()
    except ProcessLookupError:
        pass
    proc.wait(timeout=30)


def file_input_is_interactive(html):
    """Return (ok, reason); ok only when every file input is inside an interactive component."""
    markers = []
    for m in re.finditer(r"<!--Blazor:(.*?)-->", html, re.S):
        try:
            data = json.loads(m.group(1))
        except ValueError:
            continue
        if isinstance(data, dict):
            markers.append((m.start(), m.end(), data))
    body = html.lower().find("<body")
    spans = []
    for i, (_, end, data) in enumerate(markers):
        if data.get("type") not in ("server", "webassembly", "auto"):
            continue
        prerender_id = data.get("prerenderId")
        if prerender_id is None:
            # Not prerendered: content appears only after interactivity starts. Count it only in
            # <body>, so an interactive HeadOutlet cannot stand in for the page.
            if 0 <= body < end:
                spans.append((end, end, False))
            continue
        close = next((s for s, _, d in markers[i + 1:]
                      if d.get("prerenderId") == prerender_id and "type" not in d), None)
        if close is not None:
            spans.append((end, close, True))
    if not spans:
        return False, "no interactive Blazor component marker in the page body"
    inputs = [m.start() for m in re.finditer(r"<input\b[^>]*\btype=[\"']?file\b", html, re.I)]
    if not inputs:
        if any(not prerendered for _, _, prerendered in spans):
            return True, "no prerendered file input; a non-prerendered interactive component is in the body"
        return False, "no file input in the rendered page"
    if any(not any(s <= i < e for s, e, _ in spans) for i in inputs):
        return False, "file input renders outside every interactive component"
    return True, "file input renders inside an interactive component"


def main():
    if len(sys.argv) != 2:
        sys.exit("usage: check_interactive_route.py <route>")
    route = sys.argv[1]
    project = find_project()
    port = free_port()
    env = child_env(port)

    build = run(["dotnet", "build", project, "--no-restore", "-nologo", "-v:q"], env, BUILD_TIMEOUT_S)
    if build.returncode != 0:
        sys.exit("FAIL: build failed\n" + build.stdout[-4000:])
    target = run(["dotnet", "msbuild", project, "-getProperty:TargetPath", "-nologo"], env, 120)
    target_path = target.stdout.strip()
    if target.returncode != 0 or not os.path.isfile(target_path):
        sys.exit(f"FAIL: could not resolve the built assembly: {target_path!r}")

    html = None
    with tempfile.TemporaryFile(mode="w+") as log:
        popen_args = {"start_new_session": True} if os.name == "posix" else {}
        proc = subprocess.Popen(["dotnet", target_path, "--urls", env["ASPNETCORE_URLS"]],
                                env=env, stdout=log, stderr=subprocess.STDOUT, **popen_args)
        try:
            deadline = time.monotonic() + STARTUP_TIMEOUT_S
            url = f"http://127.0.0.1:{port}{route}"
            while time.monotonic() < deadline and proc.poll() is None:
                try:
                    with urllib.request.urlopen(url, timeout=REQUEST_TIMEOUT_S) as resp:
                        html = resp.read().decode("utf-8", "replace")
                    break
                except Exception:
                    time.sleep(1)
        finally:
            stop(proc)
        if html is None:
            log.seek(0)
            sys.exit(f"FAIL: {route} did not respond within {STARTUP_TIMEOUT_S}s\n" + log.read()[-4000:])

    ok, reason = file_input_is_interactive(html)
    print(("PASS: " if ok else "FAIL: ") + f"{route}: {reason}")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
