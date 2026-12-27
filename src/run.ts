import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Run a command and return its raw stdout. */
export async function run(cmd: string, args: string[]): Promise<Buffer> {
  const { stdout } = await execFileAsync(cmd, args, {
    encoding: "buffer",
    maxBuffer: 256 * 1024 * 1024,
    // Pages are processed in parallel, so each tesseract process gets one thread.
    env: { ...process.env, OMP_THREAD_LIMIT: "1" },
  });
  return stdout;
}

/** Map over items with at most `limit` running at once, keeping order. */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
