import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { t } from "./i18n.ts";

// DPAPI binds the file to the current Windows user. Key bytes travel on stdin,
// never in a command line, environment variable, or error message.
export function windowsKey(operation: "Protect" | "Unprotect", input: Buffer): Buffer {
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
$result = [System.Security.Cryptography.ProtectedData]::${operation}($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Write([Convert]::ToBase64String($result))`;
  const executable = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const encoded = Buffer.from(input.toString("base64"), "ascii");
  try {
    const result = spawnSync(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      input: encoded, windowsHide: true, timeout: 10000, maxBuffer: 8192,
    });
    try {
      if (result.status === 0 && result.stdout.length) return Buffer.from(result.stdout.toString("ascii"), "base64");
      throw new Error(t("Windows could not access vault.key through DPAPI. Use the original Windows account and check that Windows PowerShell is available.", "Windows 无法通过 DPAPI 访问 vault.key；请使用原 Windows 账户并检查 Windows PowerShell 是否可用。"));
    } finally {
      result.stdout?.fill(0);
    }
  } finally {
    encoded.fill(0);
  }
}
