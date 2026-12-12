"""Vixel Studio command line.

    vixel                          start the studio and open the browser
    vixel serve [--port N] [--backend auto|mlx|fake] [--open]
    vixel demo
    vixel doctor
    vixel selftest
    vixel fetch-model [--repo ORG/NAME] [--dir PATH]
"""

from __future__ import annotations

import argparse
import importlib.util
import platform
import socket
import subprocess
import sys
import threading
import time
import urllib.request
import webbrowser
from pathlib import Path

from .config import REPO_ROOT, VERSION, Settings

BANNER = r"""
  V I X E L   studio
  live svg tracing · local only
"""


def _port_free(host: str, port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind((host, port))
            return True
        except OSError:
            return False


def _is_vixel(url: str) -> bool:
    try:
        with urllib.request.urlopen(f"{url}/api/health", timeout=0.6) as resp:
            body = resp.read(4096)
        return b'"version"' in body and b'"backend"' in body
    except Exception:
        return False


def _open_when_ready(url: str, host: str, port: int) -> None:
    def run() -> None:
        deadline = time.time() + 20
        while time.time() < deadline:
            try:
                with socket.create_connection((host if host != "0.0.0.0" else "127.0.0.1", port), 0.3):
                    break
            except OSError:
                time.sleep(0.2)
        try:
            webbrowser.open(url)
        except Exception:
            pass

    threading.Thread(target=run, daemon=True, name="vixel-open").start()


def resolve_serve_settings(args: argparse.Namespace, *, demo: bool) -> Settings:
    """Merge CLI flags over ``VIXEL_*`` env settings.

    ``--host``/``--backend`` default to ``None`` (not to their documented
    defaults) so an omitted flag keeps the environment value instead of
    silently overriding it: ``VIXEL_BACKEND=mlx vixel serve`` used to run
    ``auto``, and ``VIXEL_HOST=0.0.0.0`` used to bind ``127.0.0.1``.
    """
    settings = Settings.from_env()
    return settings.with_overrides(
        host=args.host or settings.host,
        port=args.port if args.port is not None else settings.port,
        backend="fake" if demo else (args.backend or settings.backend),
    )


def _serve(args: argparse.Namespace, *, demo: bool) -> int:
    settings = resolve_serve_settings(args, demo=demo)
    settings.ensure_dirs()
    base = f"http://{settings.host}:{settings.port}"
    url = f"{base}/?demo=1" if demo else base

    if not _port_free(settings.host, settings.port):
        if _is_vixel(base):
            print(f"Vixel is already running at {url}")
            if args.open:
                webbrowser.open(url)
            return 0
        print(f"Port {settings.port} is busy. Pass --port to choose another one.", file=sys.stderr)
        return 1

    from .server.app import create_app

    app = create_app(settings)
    service = getattr(app.state, "service", None)
    backend_id = getattr(getattr(service, "backend", None), "id", "unknown")
    print(BANNER)
    print(f"  {url}")
    print(f"  backend: {'demo trace' if demo else backend_id}")
    print("  ctrl-c to stop\n")
    if args.open:
        _open_when_ready(url, settings.host, settings.port)

    import uvicorn

    uvicorn.run(
        app,
        host=settings.host,
        port=settings.port,
        log_level=args.log_level,
        access_log=False,
        timeout_keep_alive=75,
    )
    return 0


def cmd_serve(args: argparse.Namespace) -> int:
    return _serve(args, demo=False)


def cmd_demo(args: argparse.Namespace) -> int:
    # Respect --open. Opening the user's default browser is a side effect that
    # scripts, tests, and headless/QA runs must be able to opt out of; a demo
    # server started without --open prints its URL instead. (Previously this
    # forced args.open = True, so `vixel demo` could not run headless.)
    return _serve(args, demo=True)


def _module_version(name: str) -> str:
    if importlib.util.find_spec(name) is None:
        return "missing"
    try:
        mod = __import__(name)
        return str(getattr(mod, "__version__", "installed"))
    except Exception as exc:  # pragma: no cover - environment dependent
        return f"error: {exc}"


def _human(n: int) -> str:
    size = float(n)
    for unit in ("B", "KB", "MB", "GB"):
        if size < 1024:
            return f"{size:.1f} {unit}"
        size /= 1024
    return f"{size:.1f} TB"


def _model_dirs(root: Path) -> list[Path]:
    if not root.is_dir():
        return []
    found = []
    for child in sorted(root.iterdir()):
        if child.is_dir() and (child / "config.json").is_file() and list(child.glob("*.safetensors")):
            found.append(child)
    return found


def cmd_doctor(args: argparse.Namespace) -> int:
    settings = Settings.from_env()
    print(BANNER)
    print(f"  vixel {VERSION} · python {platform.python_version()} · {platform.machine()}")
    print(f"  {platform.system()} {platform.release()}\n")
    for mod in ("fastapi", "uvicorn", "PIL", "mlx", "mlx_vlm", "huggingface_hub"):
        print(f"  {mod:16} {_module_version(mod)}")

    print(f"\n  model dir   {settings.model_dir}")
    models = _model_dirs(settings.model_dir)
    if models:
        for m in models:
            size = sum(f.stat().st_size for f in m.glob("*.safetensors"))
            print(f"    · {m.name}  ({_human(size)})")
    else:
        print("    none found — `uv run vixel fetch-model` (demo mode works without it)")

    print(f"\n  library     {settings.library_dir} ({'missing' if not settings.library_dir.is_dir() else 'ok'})")
    web_ok = (settings.web_dir / "index.html").is_file()
    print(f"  web         {settings.web_dir} ({'ok' if web_ok else 'missing index.html'})")
    trace = settings.fixtures_dir / "traces" / settings.demo_trace
    print(f"  demo trace  {trace.name if trace.is_file() else 'missing'}")

    port = settings.port
    state = "free" if _port_free("127.0.0.1", port) else "in use"
    print(f"  port {port}   {state}")

    if not web_ok or not trace.is_file():
        print("\n  status: incomplete install", file=sys.stderr)
        return 1
    print("\n  status: ready" + ("" if models else " (demo only)"))
    return 0


def cmd_selftest(args: argparse.Namespace) -> int:
    """Run the stream pipeline over the demo trace: no model, no network."""
    from .stream.repair import repair_svg
    from .stream.scanner import SvgScanner
    from .stream.validate import validate_svg

    settings = Settings.from_env()
    trace = settings.fixtures_dir / "traces" / settings.demo_trace
    if not trace.is_file():
        print(f"missing demo trace: {trace}", file=sys.stderr)
        return 1
    import json

    raw_parts: list[str] = []
    scanner = SvgScanner()
    op_count = 0
    with trace.open(encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            item = json.loads(line)
            chunk = item.get("d") or item.get("text") or ""
            raw_parts.append(chunk)
            op_count += len(scanner.feed(chunk))
    raw = "".join(raw_parts)
    op_count += len(scanner.finish())
    svg, warnings = repair_svg(raw)
    result = validate_svg(svg)
    print(f"  trace      {trace.name} ({len(raw)} chars)")
    print(f"  ops        {op_count} across {scanner.node_count} nodes")
    print(f"  repaired   {len(svg)} chars, warnings: {len(warnings)}")
    print(f"  valid      {result.ok} · {result.elements} elements · {result.drawable} drawable")
    if result.reasons:
        print(f"  reasons    {', '.join(result.reasons)}")
    for warning in (scanner.warnings + warnings)[:6]:
        print(f"  ! {warning}")
    return 0 if result.ok and op_count > 0 else 1


def cmd_fetch_model(args: argparse.Namespace) -> int:
    script = REPO_ROOT / "tools" / "fetch_model.py"
    if not script.is_file():
        print(f"missing {script}", file=sys.stderr)
        return 1
    cmd = [sys.executable, str(script), *args.rest]
    print("  " + " ".join(cmd))
    return subprocess.call(cmd, cwd=str(REPO_ROOT))


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="vixel", description="Live local SVG tracing studio")
    parser.add_argument("--version", action="version", version=f"vixel {VERSION}")
    sub = parser.add_subparsers(dest="command")

    def serve_args(p: argparse.ArgumentParser) -> None:
        p.add_argument("--host", default=None)
        p.add_argument("--port", type=int, default=None)
        p.add_argument("--backend", choices=["auto", "mlx", "fake"], default=None)
        p.add_argument("--open", action="store_true", help="open the browser when ready")
        p.add_argument("--log-level", default="info", choices=["critical", "error", "warning", "info", "debug"])

    serve = sub.add_parser("serve", help="run the studio server")
    serve_args(serve)
    serve.set_defaults(func=cmd_serve)

    demo = sub.add_parser("demo", help="run with the bundled trace, no model required")
    serve_args(demo)
    demo.set_defaults(func=cmd_demo)

    doctor = sub.add_parser("doctor", help="show environment and model status")
    doctor.set_defaults(func=cmd_doctor)

    selftest = sub.add_parser("selftest", help="replay the demo trace through the stream core")
    selftest.set_defaults(func=cmd_selftest)

    fetch = sub.add_parser("fetch-model", help="download an MLX checkpoint (delegates to tools/)")
    fetch.add_argument("rest", nargs=argparse.REMAINDER)
    fetch.set_defaults(func=cmd_fetch_model)
    return parser


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv and argv[0] == "fetch-model":
        # Passthrough subcommand: options belong to tools/fetch_model.py, so
        # argparse must not try to parse them (REMAINDER cannot bind flags).
        return cmd_fetch_model(argparse.Namespace(rest=argv[1:]))
    parser = build_parser()
    if not argv:
        # Shortest useful invocation: `vixel` starts the studio and opens it.
        # `vixel serve` remains the explicit, no-browser form.
        argv = ["serve", "--open"]
    args = parser.parse_args(argv)
    if not hasattr(args, "func"):
        parser.print_help()
        return 2
    if getattr(args, "port", None) is None:
        args.port = Settings.from_env().port
    try:
        return int(args.func(args))
    except KeyboardInterrupt:
        print("\n  stopped")
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
