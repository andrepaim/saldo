import { spawn } from "node:child_process";

/** The command that waits for a process to end and then removes a directory. Chromium writes its profile files
 * while it shuts down, after the last line of our code runs, so a smoke run's temporary userData can only be removed
 * from outside. The directory and the process id go in the environment, never into the command text. */
export function removeAfterExitCommand(platform: NodeJS.Platform, pid: number, directory: string): { command: string; args: string[]; env: Record<string, string> } {
  const env = { SALDO_CLEANUP_PID: String(pid), SALDO_CLEANUP_DIR: directory };
  if (platform === "win32") {
    const script = "Wait-Process -Id ([int]$env:SALDO_CLEANUP_PID) -Timeout 60 -ErrorAction SilentlyContinue; foreach ($try in 1..10) { Remove-Item -LiteralPath $env:SALDO_CLEANUP_DIR -Recurse -Force -ErrorAction SilentlyContinue; if (-not (Test-Path -LiteralPath $env:SALDO_CLEANUP_DIR)) { break }; Start-Sleep -Milliseconds 500 }";
    return { command: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", script], env };
  }
  const script = 'n=0; while kill -0 "$SALDO_CLEANUP_PID" 2>/dev/null && [ "$n" -lt 300 ]; do sleep 0.2; n=$((n+1)); done; rm -rf -- "$SALDO_CLEANUP_DIR"';
  return { command: "/bin/sh", args: ["-c", script], env };
}

/** Starts the remover detached, so it outlives this process. */
export function removeAfterExit(directory: string) {
  const { command, args, env } = removeAfterExitCommand(process.platform, process.pid, directory);
  try {
    spawn(command, args, { env: { ...process.env, ...env }, detached: true, stdio: "ignore", windowsHide: true }).unref();
  } catch (error) { console.error("saldo: could not schedule the removal of", directory, error); }
}
