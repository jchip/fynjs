/*
 * Prune fyn's caches. An entry's mtime is when an install last used it, because access time
 * isn't reliable: macOS and Linux relatime mostly don't update it, and cloning a dir never does.
 *
 * Deleting an entry never breaks a node_modules. Hardlinks and clones keep their data, so the
 * only cost is downloading the package again.
 */

import Path from "path";
import ssri from "ssri";
import * as xaa from "xaa";
import Fs from "./util/file-ops";
import logger from "./logger";
import { getContentPath } from "./cacache-util";
import { STALE_MS, uniqueSuffix } from "./util/store-entry";

const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;

/** an entry used within this long isn't marked again, so most installs write nothing */
export const TOUCH_INTERVAL = 12 * HOUR;

/**
 * After a global package is updated or removed, the store entries it leaves behind stay this
 * long past their last use, since projects share the store. Must be longer than TOUCH_INTERVAL,
 * so an install that's running keeps its packages.
 */
export const UNREFERENCED_GRACE = 7 * DAY;

const CONCURRENCY = 20;

export interface PruneResult {
  name: string;
  dir: string;
  kept: number;
  removed: number;
  /** bytes held by removed entries, without files that a node_modules also hardlinks */
  removedBytes: number;
}

interface PruneOptions {
  name: string;
  dir: string;
  dryRun?: boolean;
}

/** Mark a cache entry as used now, unless it was marked recently. Never fails the install. */
export async function touchEntry(path: string, mtimeMs: number): Promise<void> {
  const now = Date.now();
  if (now - mtimeMs < TOUCH_INTERVAL) return;
  try {
    await Fs.utimes(path, new Date(now), new Date(now));
  } catch (err) {
    // a read-only cache, or a concurrent prune removed the entry
    logger.debug(`can't mark cache entry ${path} as used: ${(err as Error).message}`);
  }
}

const readdir = async (dir: string): Promise<string[]> => {
  try {
    return await Fs.readdir(dir);
  } catch (err) {
    if (["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code!)) return [];
    throw err;
  }
};

/** Stat a path that a concurrent install or prune may remove */
const statIfExist = async (path: string): Promise<import("fs").Stats | undefined> => {
  try {
    return await Fs.lstat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
};

/** Paths exactly `depth` levels under `dir` */
async function listAtDepth(dir: string, depth: number): Promise<string[]> {
  const paths = (await readdir(dir)).map(name => Path.join(dir, name));
  if (depth <= 1) return paths;
  const nested = await xaa.map(paths, (p: string) => listAtDepth(p, depth - 1), { concurrency: CONCURRENCY });
  return nested.flat();
}

/** Bytes that deleting `path` frees. A file with other hardlinks frees nothing. */
async function freeableBytes(path: string): Promise<number> {
  const stat = await statIfExist(path);
  if (!stat) return 0;
  if (stat.isDirectory()) {
    let total = 0;
    for (const name of await readdir(path)) total += await freeableBytes(Path.join(path, name));
    return total;
  }
  if (stat.nlink > 1) return 0;
  // Windows has no blocks
  return stat.blocks === undefined ? stat.size : stat.blocks * 512;
}

/** Remove a store entry if it's expired, and count it in `result` */
async function pruneEntry(
  path: string,
  mtimeMs: number,
  isExpired: (lastUsed: number) => boolean,
  result: PruneResult,
  dryRun?: boolean
): Promise<void> {
  if (!isExpired(mtimeMs)) {
    result.kept++;
    return;
  }
  const bytes = await freeableBytes(path);
  if (!dryRun) {
    // sizing takes a while, so check again that no install used it meanwhile
    const again = await statIfExist(path);
    if (!again) return;
    if (!isExpired(again.mtimeMs)) {
      result.kept++;
      return;
    }
    // rename first, so an install never finds a half deleted entry. The parent dirs stay,
    // since a running install may be about to write in them.
    const trash = `${path}.del-${uniqueSuffix()}`;
    try {
      await Fs.rename(path, trash);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    await Fs.$.rimraf(trash);
  }
  result.removed++;
  result.removedBytes += bytes;
}

/**
 * Remove central store entries that `isExpired` picks.
 *
 * @param isExpired - gets the entry's `<algorithm>/<hex>` and when it was last used
 */
export async function pruneStore(
  { name, dir, dryRun }: PruneOptions,
  isExpired: (id: string, lastUsed: number) => boolean
): Promise<PruneResult> {
  const result: PruneResult = { name, dir, kept: 0, removed: 0, removedBytes: 0 };

  await xaa.map(
    await listAtDepth(dir, 4),
    async (path: string) => {
      const [algorithm, ...segments] = Path.relative(dir, path).split(Path.sep);
      const id = `${algorithm}/${segments.join("")}`;
      const stat = await statIfExist(path);
      if (!stat) return;

      if (!/^[0-9a-f]+$/.test(segments[2])) {
        // a marker, temp or trash dir. An install that died leaves these behind.
        if (!dryRun && /\.(extracting$|tmp-|del-)/.test(segments[2]) && Date.now() - stat.mtimeMs > Math.max(STALE_MS, HOUR)) {
          await Fs.$.rimraf(path);
        }
        return;
      }

      await pruneEntry(path, stat.mtimeMs, lastUsed => isExpired(id, lastUsed), result, dryRun);
    },
    { concurrency: CONCURRENCY }
  );

  return result;
}

/** The content file of a cacache index bucket's latest entry, undefined if it can't be read */
async function bucketContent(cacheDir: string, bucket: string): Promise<string | undefined> {
  try {
    const last = (await Fs.readFile(bucket, "utf8")).trimEnd().split("\n").pop()!;
    const { integrity } = JSON.parse(last.slice(last.indexOf("\t") + 1));
    return getContentPath(cacheDir, ssri.parse(integrity, { single: true }) as never);
  } catch {
    return undefined;
  }
}

/**
 * Remove cacache content not used since `cutoff`, and the index buckets that point to it. A
 * bucket's mtime is when its data was refreshed (see cacache-util), so content counts as used at
 * the later of its own mtime and its buckets'. `cacache.verify` isn't used because it rewrites
 * every bucket, which would make stale data look fresh.
 */
export async function pruneCacache(
  { name, dir, dryRun }: PruneOptions,
  cutoff: number
): Promise<PruneResult> {
  const result: PruneResult = { name, dir, kept: 0, removed: 0, removedBytes: 0 };
  const names = await readdir(dir);
  const listAll = async (prefix: string, depth: number): Promise<string[]> =>
    (await Promise.all(names.filter(n => n.startsWith(prefix)).map(n => listAtDepth(Path.join(dir, n), depth)))).flat();

  const lastUsed = new Map<string, number>();
  await xaa.map(
    await listAll("content-v", 4),
    async (file: string) => {
      const stat = await statIfExist(file);
      if (stat) lastUsed.set(file, stat.mtimeMs);
    },
    { concurrency: CONCURRENCY }
  );

  const buckets: { file: string; content?: string; mtimeMs: number }[] = [];
  await xaa.map(
    await listAll("index-v", 3),
    async (file: string) => {
      const stat = await statIfExist(file);
      if (!stat) return;
      const content = await bucketContent(dir, file);
      buckets.push({ file, content, mtimeMs: stat.mtimeMs });
      if (content && lastUsed.has(content)) {
        lastUsed.set(content, Math.max(lastUsed.get(content)!, stat.mtimeMs));
      }
    },
    { concurrency: CONCURRENCY }
  );

  const remove = async (file: string): Promise<void> => {
    // awaited first: `+= await` reads the total before waiting, so concurrent calls lose updates
    const bytes = await freeableBytes(file);
    result.removedBytes += bytes;
    if (!dryRun) await Fs.$.rimraf(file);
  };

  // buckets go first, so an install never finds one whose content is gone
  await xaa.map(
    buckets,
    async ({ file, content, mtimeMs }: (typeof buckets)[number]) => {
      if (((content && lastUsed.get(content)) ?? mtimeMs) < cutoff) await remove(file);
    },
    { concurrency: CONCURRENCY }
  );
  await xaa.map(
    [...lastUsed],
    async ([file, used]: [string, number]) => {
      if (used >= cutoff) {
        result.kept++;
        return;
      }
      await remove(file);
      result.removed++;
    },
    { concurrency: CONCURRENCY }
  );

  return result;
}

/** Remove the files directly in `dir` that were last written before `cutoff` */
export async function pruneFiles(
  { name, dir, dryRun }: PruneOptions,
  cutoff: number
): Promise<PruneResult> {
  const result: PruneResult = { name, dir, kept: 0, removed: 0, removedBytes: 0 };
  await xaa.map(
    await listAtDepth(dir, 1),
    async (file: string) => {
      const stat = await statIfExist(file);
      if (!stat) return;
      if (stat.mtimeMs >= cutoff) {
        result.kept++;
        return;
      }
      const bytes = await freeableBytes(file);
      result.removedBytes += bytes;
      result.removed++;
      if (!dryRun) await Fs.$.rimraf(file);
    },
    { concurrency: CONCURRENCY }
  );
  return result;
}

/** Store ids of every package in a lockfile. sha1 is saved as plain hex when that's all npm has. */
function lockfileIds(lock: string): string[] {
  const ids: string[] = [];
  for (const [, quoted, plain] of lock.matchAll(/^\s+\$: (?:["']([^"']+)["']|(\S.*?))\s*$/gm)) {
    const value = quoted ?? plain;
    if (/^[0-9a-f]{40}$/.test(value)) {
      ids.push(`sha1/${value}`);
    } else if (/^sha\d+-/.test(value)) {
      const sri = ssri.parse(value, { single: true });
      if (sri) ids.push(`${sri.algorithm}/${sri.hexDigest()}`);
    }
  }
  return ids;
}

/** Store ids in the lockfiles of the global package installed at `pkgDir` */
export async function globalPackageIds(pkgDir: string): Promise<string[]> {
  const ids: string[] = [];
  for (const file of ["fyn-lock.yaml", Path.join("node_modules", ".f", "lock.yaml")]) {
    try {
      ids.push(...lockfileIds(await Fs.readFile(Path.join(pkgDir, file), "utf8")));
    } catch (err) {
      if (!["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code!)) throw err;
    }
  }
  return ids;
}

/** Store ids that the global packages of any runtime version list */
async function allGlobalIds(globalRoot: string): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const runtime of await readdir(globalRoot)) {
    if (!/^(v|bun)\d+$/.test(runtime)) continue;
    const packagesDir = Path.join(globalRoot, runtime, "packages");
    for (const pkg of await readdir(packagesDir)) {
      for (const id of await globalPackageIds(Path.join(packagesDir, pkg))) ids.add(id);
    }
  }
  return ids;
}

/**
 * Remove store entries that updated or removed global packages left behind, once no global
 * package lists them and no install used them for UNREFERENCED_GRACE. Entries still in that
 * time are saved in the global root, for a later call to remove.
 *
 * @param dropped - store ids the packages just updated or removed had listed
 */
export async function pruneDropped(
  globalRoot: string,
  storeDir: string,
  dropped: Iterable<string>
): Promise<PruneResult> {
  const result: PruneResult = { name: "central store", dir: storeDir, kept: 0, removed: 0, removedBytes: 0 };
  const file = Path.join(globalRoot, "dropped-packages.json");
  let saved: string[] = [];
  try {
    saved = JSON.parse(await Fs.readFile(file, "utf8"));
  } catch (err) {
    // a half written file only loses track of entries, which prune-cache removes by age
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" && !(err instanceof SyntaxError)) throw err;
  }
  const ids = new Set([...saved, ...dropped]);
  if (ids.size === 0) return result;

  const referenced = await allGlobalIds(globalRoot);
  const cutoff = Date.now() - UNREFERENCED_GRACE;
  const waiting: string[] = [];
  await xaa.map(
    [...ids].filter(id => !referenced.has(id)),
    async (id: string) => {
      const [algorithm, hex] = id.split("/");
      const path = Path.join(storeDir, algorithm, hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
      const stat = await statIfExist(path);
      if (!stat) return;
      await pruneEntry(path, stat.mtimeMs, lastUsed => lastUsed < cutoff, result);
      if (await statIfExist(path)) waiting.push(id);
    },
    { concurrency: CONCURRENCY }
  );
  await Fs.writeFile(file, JSON.stringify(waiting));
  return result;
}

/**
 * Prune the caches under fynDir, and a fynpo monorepo's store when given.
 *
 * @param olderThanDays - remove entries not used for this many days
 */
export async function pruneCache({
  fynDir,
  globalRoot = Path.join(fynDir, "global"),
  fynpoStoreDir,
  olderThanDays,
  dryRun
}: {
  fynDir: string;
  /** packages that the global packages here list are kept in the central store */
  globalRoot?: string;
  fynpoStoreDir?: string;
  olderThanDays: number;
  dryRun?: boolean;
}): Promise<PruneResult[]> {
  const cutoff = Date.now() - olderThanDays * DAY;
  const expired = (_id: string, lastUsed: number): boolean => lastUsed < cutoff;
  const globalIds = await allGlobalIds(globalRoot);
  const cacheDir = Path.join(fynDir, "_cacache");

  const results = [
    await pruneStore(
      { name: "central store", dir: Path.join(fynDir, "_central-storage"), dryRun },
      (id, lastUsed) => !globalIds.has(id) && expired(id, lastUsed)
    )
  ];
  if (fynpoStoreDir) {
    results.push(await pruneStore({ name: "fynpo store", dir: fynpoStoreDir, dryRun }, expired));
  }
  results.push(
    await pruneCacache({ name: "package cache", dir: cacheDir, dryRun }, cutoff),
    await pruneFiles({ name: "metadata cache", dir: Path.join(cacheDir, "fyn-packuments"), dryRun }, cutoff),
    await pruneCacache({ name: "audit cache", dir: Path.join(fynDir, "audit"), dryRun }, cutoff)
  );
  return results;
}

export function formatBytes(bytes: number): string {
  const units = ["B", "kB", "MB", "GB"];
  let ix = 0;
  while (bytes >= 1000 && ix < units.length - 1) {
    bytes /= 1000;
    ix++;
  }
  return `${ix ? bytes.toFixed(1) : bytes} ${units[ix]}`;
}
