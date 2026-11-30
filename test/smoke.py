"""Offline smoke test against the real Pi RPC runtime (Python stdlib only)."""

import json
import subprocess
import tempfile
from pathlib import Path

ENTRY = Path(__file__).resolve().parents[1] / "src/index.ts"


class Pi:
    def __init__(self, directory):
        self.process = subprocess.Popen(
            [
                "pi", "--agent-dir", str(directory), "--mode", "rpc",
                "--no-extensions", "--no-mcp", "--no-skills", "--no-session",
                "--no-approve", "--offline", "-e", str(ENTRY),
            ],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        )
        stdin, stdout = self.process.stdin, self.process.stdout
        assert stdin is not None and stdout is not None
        self.stdin = stdin
        self.stdout = stdout

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        self.stdin.close()
        try:
            self.process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
        self.stdout.close()

    def send(self, **record):
        self.stdin.write(json.dumps(record).encode("utf-8") + b"\n")
        self.stdin.flush()

    def wait(self, **fields):
        for line in self.stdout:
            record = json.loads(line)
            if record.get("notifyType") == "error":
                raise AssertionError(record)
            if all(record.get(key) == value for key, value in fields.items()):
                return record
        raise AssertionError(f"Pi exited waiting for {fields}")

    def dialog(self, method):
        return self.wait(type="extension_ui_request", method=method)

    def reply(self, dialog, **response):
        self.send(type="extension_ui_response", id=dialog["id"], **response)

    def select(self, prefix):
        dialog = self.dialog("select")
        matches = [option for option in dialog["options"] if option.startswith(prefix)]
        assert len(matches) == 1, dialog
        self.reply(dialog, value=matches[0])

    def input(self, value):
        self.reply(self.dialog("input"), value=value)

    def open(self):
        self.send(id="open", type="prompt", message="/model-setup")

    def close(self):
        self.reply(self.dialog("select"), cancelled=True)
        response = self.wait(id="open", type="response")
        assert response.get("success"), response

    def models(self):
        self.send(id="models", type="get_available_models")
        response = self.wait(id="models", type="response")
        assert response.get("success"), response
        return {m["id"]: m for m in response["data"]["models"] if m["provider"] == "my-gateway"}


def smoke(directory):
    with Pi(directory) as pi:
        pi.open()
        pi.select("+ New endpoint")
        pi.input("openai")  # The built-in name is rejected; retry with a new ID.
        pi.input("my-gateway")
        pi.select("openai-completions")
        pi.input("http://127.0.0.1:9/v1")
        pi.select("No authentication")
        pi.select("Edit presets")
        pi.reply(pi.dialog("editor"), value=json.dumps({"fast": "openai/gpt-4.1"}))
        pi.select("my-gateway ·")
        pi.select("+ Add model")
        pi.input("unknown-test-model")
        unknown = pi.dialog("select")
        assert "Context window: Not set" in unknown["options"], unknown
        pi.reply(unknown, value="Save model")
        pi.reply(pi.dialog("select"), cancelled=True)
        pi.select("my-gateway ·")
        pi.select("+ Add model")
        pi.input("fast")
        form = pi.dialog("select")
        assert "openai/gpt-4.1" in form["title"], form
        assert "Context window: Not set" not in form["options"], form
        pi.reply(form, value="Save model")
        pi.close()
        model = pi.models()["fast"]
        assert model["contextWindow"] > 500_000 and model["maxTokens"] > 0, model
        assert "unknown-test-model" not in pi.models()

        pi.open()
        pi.select("my-gateway ·")
        pi.select("fast ·")
        pi.select("Max output:")
        pi.input("8k")
        pi.select("Set pricing")
        pi.reply(pi.dialog("editor"), value=json.dumps({"input": 1.5, "output": 4}))
        pi.select("Save model")
        pi.close()
        assert pi.models()["fast"]["maxTokens"] == 8000
        assert pi.models()["fast"]["cost"] == {"input": 1.5, "output": 4, "cacheRead": 0, "cacheWrite": 0}

    with Pi(directory) as pi:
        assert pi.models()["fast"]["maxTokens"] == 8000
        pi.open()
        pi.select("my-gateway ·")
        pi.select("fast ·")
        pi.select("Delete model")
        pi.reply(pi.dialog("confirm"), confirmed=True)
        pi.close()
        assert pi.models() == {}


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="workbench-pi-") as directory:
        smoke(Path(directory))
    print("Pi RPC smoke test passed")
