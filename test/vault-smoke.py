"""Exercise masked input, automatic restart auth, and legacy credential migration."""

import fcntl
import json
import os
import pty
import select
import struct
import subprocess
import tempfile
import termios
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

ENTRY = Path(__file__).resolve().parents[1] / "src/index.ts"
PASSWORD = b"test-only-long-master-passphrase"
API_KEY = b"$!workbench-fake-api-key"
DOWN = b"\x1b[B"
LEFT = b"\x1b[D"
RIGHT = b"\x1b[C"
ENTER = b"\r"


class Terminal:
    def __init__(self, args, width=135):
        self.master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, width, 0, 0))
        try:
            self.proc = subprocess.Popen(
                [*args, "--tui-mode", "regular"], stdin=slave, stdout=slave, stderr=slave,
                env={**os.environ, "TERM": "xterm-256color"},
            )
        finally:
            os.close(slave)
        self.log = bytearray()
        self.position = 0

    def __enter__(self):
        self.expect("[Extensions]")
        return self

    def __exit__(self, *_exc):
        self.proc.terminate()
        try:
            self.proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
        while select.select([self.master], [], [], 0)[0]:
            try:
                data = os.read(self.master, 65536)
            except OSError:
                break
            if not data:
                break
            self.log.extend(data)
        os.close(self.master)
        assert API_KEY not in self.log and PASSWORD not in self.log, "Terminal echoed a fake secret"

    def expect(self, text):
        target = text.encode()
        deadline = time.monotonic() + 8
        while True:
            position = self.log.find(target, self.position)
            if position >= 0:
                self.position = position + len(target)
                return
            remaining = max(0, deadline - time.monotonic())
            if not select.select([self.master], [], [], remaining)[0]:
                tail = self.log[-2600:].decode(errors="replace")
                raise AssertionError(f"Waiting for {text!r}. Terminal tail: {tail!r}")
            self.log.extend(os.read(self.master, 65536))

    def send(self, keys):
        os.write(self.master, keys)

    def menu(self, title="接入总览"):
        self.send(b"/model-setup\r")
        self.expect(title)

    def secret(self, value):
        self.send(b"\x1b[200~" + value + b"\x1b[201~")
        self.expect("••••••••")
        self.send(ENTER)


class Endpoint(BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802 - stdlib handler hook
        if self.path != "/v1/models" or self.headers.get("Authorization") != f"Bearer {API_KEY.decode()}":
            self.send_error(401)
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"data": [
            {"id": "auto-gateway", "context_window": 1048576, "max_output_tokens": 8192},
            {"id": "fixture", "context_window": 100, "max_output_tokens": 60},
            {"id": "gpt-4.1"},
            {"id": "agy/claude-sonnet-5-5-high"},
            {"id": "unknown-meta"},
        ]}).encode())

    def do_POST(self):  # noqa: N802 - stdlib handler hook
        self.rfile.read(int(self.headers.get("Content-Length", "0")))
        exact = self.headers.get("Authorization") == f"Bearer {API_KEY.decode()}"
        path = self.path.split("?", 1)[0]
        if path == "/v1/messages":
            exact = exact and self.headers.get("x-api-key") is None and self.headers.get("x-title") == "Test gateway"
        elif path not in ("/v1/chat/completions", "/v1/responses"):
            exact = False
        self.send_response(401)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        label = "workbench-fixture-auth-confirmed" if exact else (
            f"workbench-fixture-auth-invalid path={self.path} auth={bool(self.headers.get('Authorization'))} "
            f"x-key={bool(self.headers.get('x-api-key'))} x-title={bool(self.headers.get('x-title'))}"
        )
        self.wfile.write(json.dumps({"error": {"message": label}}).encode())

    def log_message(self, format: str, *args: object) -> None:
        pass


def pi_args(directory):
    return [
        "pi", "--agent-dir", str(directory), "--no-extensions", "--no-mcp", "--no-skills", "--no-session",
        "--no-approve", "--offline", "-e", str(ENTRY),
    ]


def smoke(directory, base_url):
    args = pi_args(directory)
    config = directory / "model-workbench/config.json"
    config.parent.mkdir(parents=True)
    config.write_text(json.dumps({"version": 1, "language": "zh-CN", "presets": {}, "providers": [{
        "id": "wb-test", "api": "openai-completions", "baseUrl": base_url, "keyEnv": "IGNORE_OLD_KEY_ENV",
        "models": [{"id": "fixture", "contextWindow": 32768, "maxTokens": 256, "reasoning": False, "input": ["text"]}],
    }]}))
    with Terminal(args) as pi:
        pi.menu()
        pi.expect("缺少 Key")
        pi.send(ENTER)
        pi.expect("编辑接入配置")
        pi.send(b"e")
        pi.expect("API 协议")
        pi.send(ENTER)
        pi.expect("API Base URL")
        pi.send(ENTER)
        pi.expect("直接输入 API Key")
        pi.send(ENTER)
        pi.expect("的 API Key（不回显）")
        pi.secret(API_KEY)
        pi.expect("已保存到")
        assert "设置主密码".encode() not in pi.log
    saved = config.read_bytes()
    assert API_KEY not in saved and PASSWORD not in saved and b"keyEnv" not in saved
    data = json.loads(saved)
    assert data["vault"]["mode"] == "local" and data["providers"][0]["auth"]["ciphertext"]
    key_file = config.with_name("vault.key")
    assert len(key_file.read_bytes()) == 32 and key_file.stat().st_mode & 0o777 == 0o600

    models = subprocess.check_output([*args, "--list-models", "wb-test/fixture"])
    assert b"wb-test" in models, "Encrypted model should be available after restart"
    lifecycle_args = [arg for arg in args if arg != "--no-session"]
    with Terminal([*lifecycle_args, "--model", "wb-test/fixture"]) as pi:
        pi.send(b"Check stored key at startup\r")
        pi.expect("workbench-fixture-auth-confirmed")
        pi.send(b"Check stored key again in the same session\r")
        pi.expect("workbench-fixture-auth-confirmed")
        pi.send(b"/new\r")
        pi.expect("New session started")
        pi.send(b"Check stored key after a session switch\r")
        pi.expect("workbench-fixture-auth-confirmed")
        pi.send(b"/reload\r")
        pi.expect("Reloaded keybindings")
        pi.send(b"Check stored key after reloading extensions\r")
        pi.expect("workbench-fixture-auth-confirmed")
    with Terminal(args) as pi:
        pi.menu()
        pi.send(ENTER)
        pi.expect("获取模型并批量配置")
        pi.send(b"f")
        pi.expect("获取模型 · 批量导入")
        pi.expect("显示 4/4")
        pi.expect("别名参考 anthropic/claude-sonnet-5-5")
        pi.send(b"\x01")  # Ctrl+A selects the three ready rows, but not the review row.
        pi.expect("已选 3")
        pi.send(b"\x18")
        pi.expect("已选 0")
        pi.send(b" ")
        pi.expect("已选 1")
        pi.send(b"gpt-4.1")
        pi.expect("显示 1/4")
        pi.send(b" ")
        pi.expect("已选 2")
        pi.send(b"\x15unknown")
        pi.expect("待补全")
        pi.send(b" ")
        pi.expect("已选 3")
        pi.send(ENTER)
        pi.expect("2 个就绪，1 个待补全")
        pi.send(ENTER)  # Review the incomplete model rather than skipping it.
        pi.expect("/model-setup / wb-test / unknown-meta")
        pi.send(DOWN)
        pi.expect("常用档位")
        pi.send(RIGHT)
        pi.expect("32768")
        pi.send(RIGHT)
        pi.expect("65536")
        pi.send(LEFT)
        pi.expect("32768")
        pi.send(ENTER)
        pi.expect("上下文窗口：32768（整数 token")
        pi.send(b"\x15" + b"32k" + ENTER)
        pi.expect("32000")
        pi.send(DOWN + ENTER)
        pi.expect("最大输出：待填写（整数 token")
        pi.send(b"4k" + ENTER)
        pi.expect("4000")
        pi.send(b"\x13")
        pi.expect("已保存 3 个新模型")
        pi.expect("/model-setup / wb-test")
        pi.expect("4 个模型")
        pi.send(b"/")
        pi.expect("搜索：")
        pi.send(b"gpt-4.1")
        pi.expect("匹配 1/4")
        pi.send(ENTER)
        pi.expect("/model-setup / wb-test / gpt-4.1")
        pi.send(b"\x13")  # Ctrl+S: return to the model list, not the home screen.
        pi.expect("已保存到")
        pi.expect("返回接入总览")
        pi.send(b"\x1b")
        pi.expect("接入总览")
    with Terminal(args, width=50) as pi:
        pi.menu()
        pi.send(ENTER)
        pi.expect("/model-setup / wb-test")
        pi.expect("模型 ID")
    saved = config.read_bytes()
    rows = {model["id"]: model for model in json.loads(saved)["providers"][0]["models"]}
    assert set(rows) == {"agy/claude-sonnet-5-5-high", "fixture", "gpt-4.1", "unknown-meta"}
    assert (rows["unknown-meta"]["contextWindow"], rows["unknown-meta"]["maxTokens"]) == (32000, 4000)
    assert rows["unknown-meta"]["presetSource"] == "manual-context-window"
    assert rows["fixture"]["contextWindow"] == 32768
    assert rows["agy/claude-sonnet-5-5-high"]["contextWindow"] == 1_000_000
    assert rows["gpt-4.1"]["contextWindow"] > 500_000

    key_file.unlink()
    models = subprocess.check_output([*args, "--list-models", "wb-test/fixture"])
    assert b"wb-test" not in models and not key_file.exists()
    assert config.read_bytes() == saved


def smoke_migration(directory):
    args = pi_args(directory)
    config = directory / "model-workbench/config.json"
    config.parent.mkdir(parents=True)
    fixture = Path(__file__).with_name("fixtures") / "legacy-v2.json"
    original = json.dumps({**json.loads(fixture.read_bytes()), "language": "zh-CN"}).encode()
    config.write_bytes(original)
    with Terminal(args) as pi:
        pi.menu()
        pi.expect("迁移旧版凭据")
        pi.send(b"m")
        pi.expect("输入旧主密码")
        pi.secret(b"wrong-password")
        pi.expect("旧主密码不正确")
        assert config.read_bytes() == original and not config.with_name("vault.key").exists()
        pi.expect("迁移旧版凭据")
        pi.send(b"m")
        pi.expect("输入旧主密码")
        pi.secret(PASSWORD)
        pi.expect("凭据已迁移")
    migrated = json.loads(config.read_bytes())
    assert migrated["vault"]["mode"] == "local"
    models = subprocess.check_output([*args, "--list-models", "wb-test/fixture"])
    assert b"wb-test" in models


def smoke_language_and_delete(directory):
    args = pi_args(directory)
    config = directory / "model-workbench/config.json"
    config.parent.mkdir(parents=True)
    model = {"id": "fixture", "contextWindow": 32768, "maxTokens": 256, "reasoning": False, "input": ["text"]}
    endpoints = [{"id": f"wb-{name}", "api": "openai-completions", "baseUrl": "http://127.0.0.1:9/v1",
                  "auth": None, "models": [model]} for name in ("keep", "delete")]
    original = json.dumps({"version": 3, "vault": None, "presets": {}, "providers": endpoints}).encode()
    config.write_bytes(original)
    with Terminal(args) as pi:
        pi.menu("/model-setup / Endpoints")
        pi.expect("D/Del Delete endpoint")
        pi.send(DOWN + b"D")  # Uppercase shortcut targets the second row.
        pi.expect("Delete endpoint?")
        pi.expect("Remove wb-delete")
        pi.expect("Cancel (keep endpoint)")
        pi.send(ENTER)
        pi.expect("/model-setup / Endpoints")
        assert config.read_bytes() == original
        pi.send(b"l")
        pi.expect("简体中文")
        pi.send(DOWN + ENTER)
        pi.expect("语言已保存")
        pi.expect("接入总览")
    assert json.loads(config.read_bytes())["language"] == "zh-CN"
    with Terminal(args) as pi:
        pi.menu()
        pi.expect("D/Del 删除接入")
        pi.send(DOWN + b"\t")
        pi.expect("Language / 语言 (简体中文)")
        # Actions menu has New, Presets, Language, Delete in that order.
        pi.send(DOWN * 3 + ENTER)
        pi.expect("删除接入？")
        pi.expect("wb-delete")
        pi.expect("删除接入及其模型")
        pi.send(DOWN + ENTER)
        pi.expect("已删除 wb-delete")
        pi.expect("接入总览")
        pi.send(b"\x1b[3~")  # Delete key opens the same confirmation.
        pi.expect("删除接入？")
        pi.expect("wb-keep")
        pi.send(b"\x1b")
    assert [item["id"] for item in json.loads(config.read_bytes())["providers"]] == ["wb-keep"]
    models = subprocess.check_output([*args, "--list-models", "fixture"])
    assert b"wb-delete" not in models and b"wb-keep" in models


def smoke_other_transports(directory, base_url):
    args = pi_args(directory)
    config = directory / "model-workbench/config.json"
    config.parent.mkdir(parents=True)
    model = {"id": "fixture", "contextWindow": 32768, "maxTokens": 256, "reasoning": False, "input": ["text"]}
    fixture = {"id": "gateway", "baseUrl": base_url, "auth": "missing", "models": [model]}
    for api in ("anthropic-messages", "openai-responses"):
        provider = {**fixture, "api": api}
        if api == "anthropic-messages":
            provider.update(anthropicAuth="bearer", headers={"X-Title": "Test gateway"})
        config.write_text(json.dumps({"version": 3, "vault": None, "presets": {}, "providers": [provider]}))
        with Terminal(args) as pi:
            pi.menu("/model-setup / Endpoints")
            pi.send(ENTER)
            pi.expect("Edit endpoint")
            pi.send(b"e")
            pi.expect("API protocol")
            pi.send(ENTER)
            pi.expect("API Base URL")
            pi.send(ENTER)
            pi.expect("Enter API key (encrypted locally)")
            pi.send(ENTER)
            pi.expect("(hidden)")
            pi.secret(API_KEY)
            pi.expect("Saved to")
        with Terminal(args) as pi:
            pi.send(b"/model gateway/fixture\r")
            pi.expect("Model: fixture")
            pi.send(b"Local auth smoke test\r")
            pi.expect("workbench-fixture-auth-confirmed")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="workbench-vault-") as directory, HTTPServer(("127.0.0.1", 0), Endpoint) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            smoke(Path(directory) / "fresh", f"http://127.0.0.1:{server.server_port}/v1")
            smoke_migration(Path(directory) / "legacy")
            smoke_language_and_delete(Path(directory) / "language")
            smoke_other_transports(Path(directory) / "transports", f"http://127.0.0.1:{server.server_port}/v1")
        finally:
            server.shutdown()
    print("Pi terminal vault smoke test passed")
