import path from "node:path";
import { execFileSync } from "node:child_process";

const key = "Software\\Google\\Chrome\\NativeMessagingHosts\\com.cbg.access_bridge";
const system32 = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32");
const run = (file, args) =>
  execFileSync(path.win32.join(system32, file), args, {
    windowsHide: true,
    timeout: 5000,
    encoding: "utf8",
  });
export const windowsRegistry = {
  read() {
    // Read Unicode paths without parsing localized reg.exe output. Detect stale 32-bit entries.
    const script = [
      "$ErrorActionPreference='Stop'",
      "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
      "foreach($view in 'Registry32','Registry64') {",
      "$h=[Microsoft.Win32.RegistryKey]::OpenBaseKey('CurrentUser',$view)",
      "$v=$h.OpenSubKey('" + key + "')",
      "if($null -ne $v){[Console]::WriteLine([string]$v.GetValue(''));break}",
      "}",
    ].join("\n");
    const value = run("WindowsPowerShell\\v1.0\\powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ]);
    return value.trimEnd() || null;
  },
  write(file) {
    const base = ["HKCU\\" + key, "/ve"];
    if (file === null) run("reg.exe", ["delete", ...base, "/f"]);
    else run("reg.exe", ["add", ...base, "/t", "REG_SZ", "/d", file, "/f"]);
  },
};
