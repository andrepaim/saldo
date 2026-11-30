// The `--smoke` runner: named checks in order, one line each, stopping at the first failure, under one deadline so
// a check that hangs still ends the run with its name.

export interface Check { name: string; run: () => Promise<void> | void }

export async function runChecks(checks: Check[], options: { deadlineMs: number; log: (line: string) => void }): Promise<{ ok: true } | { ok: false; failed: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let current = "start";
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`did not finish within ${options.deadlineMs} ms`)), options.deadlineMs);
  });
  try {
    for (const check of checks) {
      current = check.name;
      await Promise.race([Promise.resolve().then(check.run), deadline]);
      options.log(`ok   ${check.name}`);
    }
    return { ok: true };
  } catch (error) {
    options.log(`FAIL ${current}: ${error instanceof Error ? error.message : String(error)}`);
    return { ok: false, failed: current };
  } finally {
    clearTimeout(timer);
  }
}

/** Throws with the message when the condition is false. */
export function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
