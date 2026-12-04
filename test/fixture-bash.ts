import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

// The Windows system bash.exe launches WSL. These fixtures need Git Bash,
// which understands the native paths passed by Win32 Pi and Claude.
export const fixtureBash = process.platform === "win32"
  ? resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe")
  : "bash";
