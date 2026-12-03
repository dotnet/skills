"""Grader: fail when a routed Blazor page renders its file input as static SSR.

Usage: python3 check_interactive_route.py <route>

Builds the app, runs the built assembly on a free loopback port with a minimal
environment, and fetches <route>. It passes only when the page's <input type="file">
is inside an interactive Blazor component marker (page-level @rendermode, a mode on
<Routes>, or an interactive child component). Static SSR output has no such marker, so
InputFile's OnChange can never run. Markers in <head> (for example an interactive
HeadOutlet) and interactive siblings do not count. This proves an interactive render marker
only; it does not open a browser or exercise the SignalR circuit.

When the response has no file input but has an interactive component marker in <body> (for
example `prerender: false`, or a page that shows the input only after first render), the marker
does not identify its component.
The grader then passes only when the source proves the route's mode: a literal interactive
`@rendermode` on the routed page, or a literal interactive `@rendermode` on <Routes> in the
root component that `MapRazorComponents<T>` maps. Comments are ignored. Any other mode
expression (a field, a conditional, a custom attribute) can be null or static, so it fails as
unproven. This conservative rule can fail a valid page that uses such an expression.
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


def source_files(suffix):
    for root, dirs, files in os.walk("."):
        dirs[:] = [d for d in dirs if d not in ("bin", "obj", "node_modules") and not d.startswith(".")]
        for name in files:
            if name.endswith(suffix):
                path = os.path.join(root, name)
                with open(path, encoding="utf-8", errors="replace") as f:
                    yield path, f.read()


def strip_comments(text):
    return re.sub(r"@\*.*?\*@|<!--.*?-->", "", text, flags=re.S)


# Only a literal interactive mode is accepted. Any other expression (a field, a conditional,
# a custom attribute) can be null or static for this route, so it counts as unproven.
LITERAL_MODE = (r"(?:[\w.]*\.)?Interactive(?:Server|WebAssembly|Auto)"
                r"|new\s+(?:[\w.]*\.)?Interactive(?:Server|WebAssembly|Auto)RenderMode\s*\([^()]*\)")


def route_has_source_render_mode(route):
    """Return (ok, reason). ok only when source proves a literal interactive mode for the route:
    on the routed page, or on <Routes> in the root component that MapRazorComponents<T> maps."""
    quoted = re.escape(route.rstrip("/") or "/")
    page_re = re.compile(r'^\s*@page\s+"' + quoted + r'/?"', re.I | re.M)
    page_mode_re = re.compile(r"^\s*@rendermode\s+(?:@\(\s*)?(?:" + LITERAL_MODE + r")\s*\)?\s*$", re.M)
    routes_re = re.compile(r'<Routes\b[^>]*?@rendermode\s*=\s*"\s*(?:@\(\s*)?(?:' + LITERAL_MODE
                           + r')\s*\)?\s*"', re.S)
    razor = {p: strip_comments(t) for p, t in source_files(".razor")}
    pages = [p for p, text in razor.items() if page_re.search(text)]
    if len(pages) != 1:
        return False, f"expected one .razor page with @page \"{route}\", found {len(pages)}"
    if page_mode_re.search(razor[pages[0]]):
        return True, "the routed page declares a literal interactive render mode"
    roots = set()
    for _, text in source_files(".cs"):
        roots.update(re.findall(r"MapRazorComponents\s*<\s*(?:[\w.]*\.)?(\w+)\s*>", text))
    root_files = [t for p, t in razor.items() if os.path.basename(p)[:-6] in roots]
    if len(root_files) != 1:
        return False, "could not identify one root component from MapRazorComponents<T>; mode unproven"
    if routes_re.search(root_files[0]):
        return True, "<Routes> in the root component declares a literal interactive render mode"
    return False, "no literal interactive render mode on the routed page or on <Routes>; mode unproven"


def file_input_is_interactive(html, route):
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
        if any(0 <= body <= s for s, _, _ in spans):
            ok, reason = route_has_source_render_mode(route)
            return ok, "no prerendered file input; an interactive component is in the body; " + reason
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

    ok, reason = file_input_is_interactive(html, route)
    print(("PASS: " if ok else "FAIL: ") + f"{route}: {reason}")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
