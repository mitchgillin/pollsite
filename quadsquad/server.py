"""QuadSquad: a collaborative quadrant game served over LAN.

Run:  python3 quadsquad.py [--host 0.0.0.0] [--port 8000]

Open the printed LAN URL on the TV browser, then have players join from
their phones. Zero dependencies — pure stdlib.
"""
from __future__ import annotations

import argparse
import html
import json
import os
import re
import secrets
import socket
import string
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
TEMPLATE_DIR = os.path.join(BASE_DIR, "templates")
STATIC_DIR = os.path.join(BASE_DIR, "static")

PALETTE = [
    "#ef4444", "#f59e0b", "#10b981", "#3b82f6",
    "#8b5cf6", "#ec4899", "#14b8a6", "#f97316",
    "#84cc16", "#06b6d4", "#a855f7", "#eab308",
]

GAMES: dict[str, dict] = {}
LOCK = threading.Lock()

CODE_RE = re.compile(r"^[A-Z]{4}$")
TEMPLATE_VAR = re.compile(r"\{\{\s*(\w+)\s*\}\}")


def render_template(name: str, **vars: str) -> bytes:
    path = os.path.join(TEMPLATE_DIR, name)
    with open(path, "r", encoding="utf-8") as f:
        body = f.read()
    out = TEMPLATE_VAR.sub(lambda m: html.escape(str(vars.get(m.group(1), ""))), body)
    return out.encode("utf-8")


def new_code() -> str:
    chars = string.ascii_uppercase
    while True:
        code = "".join(secrets.choice(chars) for _ in range(4))
        if code not in GAMES:
            return code


def trim(value, default: str, maxlen: int = 30) -> str:
    if value is None:
        return default
    s = str(value).strip()[:maxlen]
    return s or default


def submitter_color(game: dict, submitter: str) -> str:
    colors = game.setdefault("submitter_colors", {})
    if submitter not in colors:
        colors[submitter] = PALETTE[len(colors) % len(PALETTE)]
    return colors[submitter]


def serialize_game(game: dict, *, include_entries: bool, is_host: bool) -> dict:
    data = {
        "code": game["code"],
        "title": game["title"],
        "x_left": game["x_left"],
        "x_right": game["x_right"],
        "y_top": game["y_top"],
        "y_bottom": game["y_bottom"],
        "revealed": game["revealed"],
        "entry_count": len(game["entries"]),
        "submitters": sorted({e["submitter"] for e in game["entries"] if e["submitter"]}),
        "is_host": is_host,
    }
    if include_entries:
        data["entries"] = [
            {
                "id": e["id"],
                "label": e["label"],
                "x": e["x"],
                "y": e["y"],
                "submitter": e["submitter"],
                "color": e["color"],
            }
            for e in game["entries"]
        ]
    return data


def get_local_ip() -> str:
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


class Handler(BaseHTTPRequestHandler):
    server_version = "QuadSquad/1.0"

    def log_message(self, fmt: str, *args) -> None:  # quieter logs
        return

    # --- helpers ----------------------------------------------------------

    def _send_bytes(self, status: int, body: bytes, content_type: str, *, cache: bool = False) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        if not cache:
            self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _send_json(self, payload, status: int = 200) -> None:
        body = json.dumps(payload).encode("utf-8")
        self._send_bytes(status, body, "application/json")

    def _send_text(self, status: int, message: str) -> None:
        self._send_bytes(status, message.encode("utf-8"), "text/plain; charset=utf-8")

    def _send_template(self, name: str, *, status: int = 200, **vars: str) -> None:
        body = render_template(name, **vars)
        self._send_bytes(status, body, "text/html; charset=utf-8")

    def _redirect(self, location: str) -> None:
        self.send_response(303)
        self.send_header("Location", location)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return {}
        return data if isinstance(data, dict) else {}

    def _is_host(self, game: dict) -> bool:
        token = self.headers.get("X-Host-Token") or ""
        return bool(token) and secrets.compare_digest(token, game["host_token"])

    def _serve_static(self, rel: str) -> None:
        safe = os.path.normpath(rel).lstrip(os.sep)
        if safe.startswith(".."):
            self._send_text(404, "not found")
            return
        path = os.path.join(STATIC_DIR, safe)
        if not os.path.isfile(path):
            self._send_text(404, "not found")
            return
        ext = os.path.splitext(path)[1].lower()
        mime = {
            ".css": "text/css; charset=utf-8",
            ".js": "application/javascript; charset=utf-8",
            ".svg": "image/svg+xml",
        }.get(ext, "application/octet-stream")
        with open(path, "rb") as f:
            body = f.read()
        self._send_bytes(200, body, mime, cache=True)

    # --- routing ----------------------------------------------------------

    def do_GET(self) -> None:
        url = urlparse(self.path)
        path = url.path

        if path == "/" or path == "/index.html":
            self._send_template("index.html")
            return
        if path.startswith("/static/"):
            self._serve_static(path[len("/static/"):])
            return

        m = re.match(r"^/host/([A-Z]{4})/?$", path)
        if m:
            self._serve_host(m.group(1))
            return

        m = re.match(r"^/play/([A-Z]{4})/?$", path)
        if m:
            self._serve_player(m.group(1))
            return

        m = re.match(r"^/api/games/([A-Z]{4})/state/?$", path)
        if m:
            self._api_state(m.group(1))
            return

        self._send_text(404, "not found")

    def do_POST(self) -> None:
        url = urlparse(self.path)
        path = url.path

        if path == "/api/games":
            self._api_create_game()
            return

        m = re.match(r"^/api/games/([A-Z]{4})/entries/?$", path)
        if m:
            self._api_add_entry(m.group(1))
            return

        m = re.match(r"^/api/games/([A-Z]{4})/reveal/?$", path)
        if m:
            self._api_set_revealed(m.group(1), True)
            return

        m = re.match(r"^/api/games/([A-Z]{4})/reset/?$", path)
        if m:
            self._api_reset(m.group(1))
            return

        m = re.match(r"^/api/games/([A-Z]{4})/labels/?$", path)
        if m:
            self._api_update_labels(m.group(1))
            return

        self._send_text(404, "not found")

    # --- views ------------------------------------------------------------

    def _serve_host(self, code: str) -> None:
        with LOCK:
            game = GAMES.get(code)
        if game is None:
            self._send_template("not_found.html", status=404, code=code)
            return
        self._send_template("host.html", code=code, title=game["title"])

    def _serve_player(self, code: str) -> None:
        with LOCK:
            game = GAMES.get(code)
        if game is None:
            self._send_template("not_found.html", status=404, code=code)
            return
        self._send_template("player.html", code=code, title=game["title"])

    # --- api --------------------------------------------------------------

    def _api_create_game(self) -> None:
        data = self._read_json()
        host_token = secrets.token_urlsafe(16)
        game = {
            "code": new_code(),
            "title": trim(data.get("title"), "QuadSquad", 80),
            "x_left": trim(data.get("x_left"), "Less", 30),
            "x_right": trim(data.get("x_right"), "More", 30),
            "y_top": trim(data.get("y_top"), "More", 30),
            "y_bottom": trim(data.get("y_bottom"), "Less", 30),
            "revealed": False,
            "entries": [],
            "submitter_colors": {},
            "host_token": host_token,
            "next_id": 1,
            "created_at": time.time(),
        }
        with LOCK:
            GAMES[game["code"]] = game
        self._send_json({"code": game["code"], "host_token": host_token})

    def _api_state(self, code: str) -> None:
        with LOCK:
            game = GAMES.get(code)
            if game is None:
                self._send_json({"error": "not_found"}, 404)
                return
            is_host = self._is_host(game)
            payload = serialize_game(
                game,
                include_entries=game["revealed"] or is_host,
                is_host=is_host,
            )
        self._send_json(payload)

    def _api_add_entry(self, code: str) -> None:
        data = self._read_json()
        try:
            x = float(data.get("x"))
            y = float(data.get("y"))
        except (TypeError, ValueError):
            self._send_json({"error": "bad_coordinates"}, 400)
            return
        if not (-1.0 <= x <= 1.0 and -1.0 <= y <= 1.0):
            self._send_json({"error": "out_of_bounds"}, 400)
            return
        label = trim(data.get("label"), "", 40)
        submitter = trim(data.get("submitter"), "", 40)
        if not label:
            self._send_json({"error": "label_required"}, 400)
            return

        with LOCK:
            game = GAMES.get(code)
            if game is None:
                self._send_json({"error": "not_found"}, 404)
                return
            if game["revealed"]:
                self._send_json({"error": "already_revealed"}, 409)
                return
            entry = {
                "id": game["next_id"],
                "label": label,
                "submitter": submitter,
                "x": x,
                "y": y,
                "color": submitter_color(game, submitter or "anon"),
            }
            game["next_id"] += 1
            game["entries"].append(entry)
            payload = {"ok": True, "entry": {**entry}}
        self._send_json(payload)

    def _api_set_revealed(self, code: str, revealed: bool) -> None:
        with LOCK:
            game = GAMES.get(code)
            if game is None:
                self._send_json({"error": "not_found"}, 404)
                return
            if not self._is_host(game):
                self._send_json({"error": "forbidden"}, 403)
                return
            game["revealed"] = revealed
        self._send_json({"ok": True, "revealed": revealed})

    def _api_reset(self, code: str) -> None:
        with LOCK:
            game = GAMES.get(code)
            if game is None:
                self._send_json({"error": "not_found"}, 404)
                return
            if not self._is_host(game):
                self._send_json({"error": "forbidden"}, 403)
                return
            game["entries"] = []
            game["submitter_colors"] = {}
            game["next_id"] = 1
            game["revealed"] = False
        self._send_json({"ok": True})

    def _api_update_labels(self, code: str) -> None:
        data = self._read_json()
        with LOCK:
            game = GAMES.get(code)
            if game is None:
                self._send_json({"error": "not_found"}, 404)
                return
            if not self._is_host(game):
                self._send_json({"error": "forbidden"}, 403)
                return
            if "title" in data:
                game["title"] = trim(data.get("title"), game["title"], 80)
            if "x_left" in data:
                game["x_left"] = trim(data.get("x_left"), game["x_left"], 30)
            if "x_right" in data:
                game["x_right"] = trim(data.get("x_right"), game["x_right"], 30)
            if "y_top" in data:
                game["y_top"] = trim(data.get("y_top"), game["y_top"], 30)
            if "y_bottom" in data:
                game["y_bottom"] = trim(data.get("y_bottom"), game["y_bottom"], 30)
        self._send_json({"ok": True})


def run(host: str, port: int) -> None:
    server = ThreadingHTTPServer((host, port), Handler)
    lan_ip = get_local_ip()
    print("\n  QuadSquad is running.")
    print(f"  TV / host:   http://{lan_ip}:{port}/")
    print(f"  Local only:  http://127.0.0.1:{port}/")
    print(f"  Bound on:    {host}:{port}\n")
    print("  Ctrl+C to stop.\n")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n  Shutting down.")
    finally:
        server.server_close()


def main() -> None:
    parser = argparse.ArgumentParser(description="QuadSquad collaborative quadrant game")
    parser.add_argument("--host", default="0.0.0.0", help="bind host (default 0.0.0.0)")
    parser.add_argument("--port", type=int, default=8000, help="bind port (default 8000)")
    args = parser.parse_args()
    run(args.host, args.port)


if __name__ == "__main__":
    main()
