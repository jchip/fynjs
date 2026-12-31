import { describe, it, beforeEach, afterEach, expect, vi } from "vitest";
import Fs from "fs";
import Os from "os";
import Path from "path";
import cacache from "cacache";
import ssri from "ssri";
import { verify } from "run-verify";
import FynCentral from "../../lib/fyn-central";
import FynGlobal from "../../lib/fyn-global";
import FynCli from "../../cli/fyn-cli";
import { run as runCli } from "../../cli/main";
import fynTil from "../../lib/util/fyntil";
import logger from "../../lib/logger";
import { getBucketPath, getContentPath } from "../../lib/cacache-util";
import { DAY, formatBytes, pruneCache, touchEntry } from "../../lib/prune-cache";

describe("prune-cache", () => {
  let root: string;

  beforeEach(() => {
    root = Fs.realpathSync(Fs.mkdtempSync(Path.join(Os.tmpdir(), "fyn-prune-cache-")));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    Fs.rmSync(root, { recursive: true, force: true });
  });

  const age = (path: string, days: number) => {
    const time = new Date(Date.now() - days * DAY);
    Fs.utimesSync(path, time, time);
  };
  const ageOf = (path: string) => (Date.now() - Fs.statSync(path).mtimeMs) / DAY;

  /** make a store entry last used `days` ago */
  const addEntry = (store: string, id: string, days: number) => {
    const integrity = ssri.fromData(id).toString();
    const { contentPath } = new FynCentral({ centralDir: store })._analyze(integrity);
    Fs.mkdirSync(Path.join(contentPath, "package"), { recursive: true });
    Fs.writeFileSync(Path.join(contentPath, "package", "index.js"), `// ${id}\n`);
    Fs.writeFileSync(Path.join(contentPath, "tree.json"), JSON.stringify({ _: 2, $: { "/": { "index.js": 1 } } }));
    age(contentPath, days);
    return { integrity, contentPath };
  };
  const prune = (opts = {}) => pruneCache({ fynDir: root, olderThanDays: 30, ...opts });
  const named = (results: any[], name: string) => results.find(r => r.name === name);

  describe("recording last use", () => {
    it("marks a store entry an install finds, at most every half day", () => {
      const store = Path.join(root, "_central-storage");
      const old = addEntry(store, "old", 40);
      const recent = addEntry(store, "recent", 0.25);
      return verify(
        () => new FynCentral({ centralDir: store }).has(old.integrity),
        (has: boolean) => {
          expect(has).toBe(true);
          expect(ageOf(old.contentPath)).toBeLessThan(0.01);
        },
        () => new FynCentral({ centralDir: store }).has(recent.integrity),
        () => expect(ageOf(recent.contentPath)).toBeGreaterThan(0.2)
      );
    });

    it("ignores an entry it can't mark", () =>
      verify(() => touchEntry(Path.join(root, "missing"), 0)));
  });

  describe("central store", () => {
    it("removes entries by age and keeps a project's hardlinked files", () => {
      const store = Path.join(root, "_central-storage");
      const old = addEntry(store, "old", 40);
      const used = addEntry(store, "used", 20);
      const linked = Path.join(root, "linked.js");
      Fs.linkSync(Path.join(old.contentPath, "package", "index.js"), linked);
      return verify(
        () => prune(),
        (results: any[]) => {
          expect(named(results, "central store")).toMatchObject({ removed: 1, kept: 1 });
          expect(Fs.existsSync(old.contentPath)).toBe(false);
          expect(Fs.existsSync(used.contentPath)).toBe(true);
          expect(Fs.readFileSync(linked, "utf8")).toBe("// old\n");
          // nothing is left behind, such as the renamed entry
          expect(Fs.readdirSync(Path.dirname(old.contentPath))).toEqual([]);
        }
      );
    });

    it("doesn't count hardlinked files as freed", () => {
      const store = Path.join(root, "_central-storage");
      const { contentPath } = addEntry(store, "old", 40);
      let before: number;
      return verify(
        () => prune({ dryRun: true }),
        (results: any[]) => {
          before = named(results, "central store").removedBytes;
          Fs.linkSync(Path.join(contentPath, "package", "index.js"), Path.join(root, "linked.js"));
        },
        () => prune({ dryRun: true }),
        (results: any[]) => expect(named(results, "central store").removedBytes).toBeLessThan(before)
      );
    });

    it("removes nothing in a dry run", () => {
      const { contentPath } = addEntry(Path.join(root, "_central-storage"), "old", 40);
      return verify(
        () => prune({ dryRun: true }),
        (results: any[]) => {
          expect(named(results, "central store")).toMatchObject({ removed: 1, kept: 0 });
          expect(Fs.existsSync(contentPath)).toBe(true);
        }
      );
    });

    it("leaves a live install's marker and removes a dead one's temp dir", () => {
      const { contentPath } = addEntry(Path.join(root, "_central-storage"), "used", 1);
      const live = `${contentPath}.extracting`;
      const dead = `${contentPath}.tmp-123-abcd`;
      Fs.mkdirSync(live);
      Fs.mkdirSync(dead);
      age(dead, 1);
      return verify(
        () => prune(),
        () => {
          expect(Fs.existsSync(live)).toBe(true);
          expect(Fs.existsSync(dead)).toBe(false);
        }
      );
    });

    it("prunes the fynpo store when given", () => {
      const fynpoStoreDir = Path.join(root, "repo", ".fynpo", "_store");
      const { contentPath } = addEntry(fynpoStoreDir, "old", 40);
      return verify(
        () => prune({ fynpoStoreDir }),
        (results: any[]) => {
          expect(named(results, "fynpo store")).toMatchObject({ removed: 1, dir: fynpoStoreDir });
          expect(Fs.existsSync(contentPath)).toBe(false);
        }
      );
    });

    it("does nothing when no cache exists", () =>
      verify(
        () => prune({ fynDir: Path.join(root, "missing") }),
        (results: any[]) => expect(results.every(r => r.removed === 0 && r.kept === 0)).toBe(true)
      ));
  });

  describe("global packages", () => {
    const globalRoot = () => Path.join(root, "global");
    const store = () => Path.join(root, "_central-storage");
    const lockOf = (...values: string[]) => values.map((v, i) => `p${i}:\n  1.0.0:\n    $: ${v}\n`).join("");
    const addPkg = (runtime: string, gId: string, ...values: string[]) => {
      const dir = Path.join(globalRoot(), runtime, "packages", gId);
      Fs.mkdirSync(dir, { recursive: true });
      Fs.writeFileSync(Path.join(dir, "fyn-lock.yaml"), lockOf(...values));
      return dir;
    };
    const makeGlobal = () =>
      new FynGlobal({ globalDir: globalRoot(), nodeVersion: "24", fynOpts: { fynDir: root } });
    const register = (dir: string) =>
      Fs.writeFileSync(
        Path.join(globalRoot(), "v24", "installed.json"),
        JSON.stringify({ packages: { a: { versions: [{ version: "1.0.0", dir, bins: [] }] } } })
      );

    it("prune-cache keeps old entries that any runtime's lockfiles list", () => {
      const v22 = addEntry(store(), "v22", 400);
      const installedOnly = addEntry(store(), "installed-only", 400);
      const unlisted = addEntry(store(), "unlisted", 40);
      // npm has only a shasum for some old packages, and the lockfile keeps it as hex
      const shasum = "0ca993ae7b9f724087561fa30232d4e9123e7a4f";
      const sha1 = Path.join(store(), "sha1", "0c", "a9", shasum.slice(4));
      Fs.mkdirSync(sha1, { recursive: true });
      age(sha1, 400);
      addPkg("v22", "g1", v22.integrity, shasum, "local");
      const fv = Path.join(addPkg("v24", "g1"), "node_modules", ".f");
      Fs.mkdirSync(fv, { recursive: true });
      Fs.writeFileSync(Path.join(fv, "lock.yaml"), lockOf(installedOnly.integrity));
      return verify(
        () => prune(),
        (results: any[]) => {
          expect(named(results, "central store")).toMatchObject({ removed: 1, kept: 3 });
          expect(Fs.existsSync(unlisted.contentPath)).toBe(false);
        }
      );
    });

    it("prune-cache never touches global/_central-storage", () => {
      const { contentPath } = addEntry(Path.join(globalRoot(), "_central-storage"), "a", 400);
      return verify(
        () => prune({ olderThanDays: 0 }),
        (results: any[]) => {
          expect(results.some(r => r.dir.startsWith(globalRoot()))).toBe(false);
          expect(Fs.existsSync(contentPath)).toBe(true);
        }
      );
    });

    it("removing a package drops only its own unused entries", () => {
      const old = addEntry(store(), "old", 8);
      const shared = addEntry(store(), "shared", 400);
      const project = addEntry(store(), "project", 400);
      addPkg("v22", "g1", shared.integrity);
      addPkg("v24", "g1", old.integrity, shared.integrity);
      register("g1");
      const fynGlobal = makeGlobal();
      return verify(
        () => fynGlobal.removeVersion("a", "g1"),
        () => fynGlobal.pruneStore(),
        () => {
          expect(Fs.existsSync(old.contentPath)).toBe(false);
          expect(Fs.existsSync(shared.contentPath)).toBe(true);
          expect(Fs.existsSync(project.contentPath)).toBe(true);
        }
      );
    });

    it("removes an entry used lately in a later command, once unused for a week", () => {
      const { contentPath, integrity } = addEntry(store(), "a", 1);
      addPkg("v24", "g1", integrity);
      register("g1");
      const fynGlobal = makeGlobal();
      return verify(
        () => fynGlobal.removeVersion("a", "g1"),
        () => fynGlobal.pruneStore(),
        () => {
          expect(Fs.existsSync(contentPath)).toBe(true);
          age(contentPath, 8);
        },
        () => makeGlobal().pruneStore(),
        () => expect(Fs.existsSync(contentPath)).toBe(false)
      );
    });

    it("only warns when cleanup fails", () => {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as any);
      const { contentPath, integrity } = addEntry(store(), "a", 40);
      addPkg("v24", "g1", integrity);
      register("g1");
      // a lockfile that can't be read must not make its packages look unused
      Fs.mkdirSync(Path.join(globalRoot(), "v24", "packages", "g2", "fyn-lock.yaml"), { recursive: true });
      const fynGlobal = makeGlobal();
      return verify(
        () => fynGlobal.removeVersion("a", "g1"),
        () => fynGlobal.pruneStore(),
        () => {
          expect(warn.mock.calls[0][0]).toContain("Failed to clean up the central store");
          expect(Fs.existsSync(contentPath)).toBe(true);
        }
      );
    });

    it("installs from the shared store, without changing the environment", () => {
      vi.stubEnv("FYN_CENTRAL_DIR", undefined);
      const fyn: any = makeGlobal()._createFyn(root, false);
      fyn._installConfig = {};
      return verify(
        () => fyn._initCentralStore(),
        (central: any) => {
          expect(central._centralDir).toBe(store());
          expect(process.env.FYN_CENTRAL_DIR).toBe(undefined);
        }
      );
    });

    it("cleans up after global cleanup", () => {
      const pruneStore = vi.spyOn(FynGlobal.prototype, "pruneStore").mockResolvedValue(undefined);
      return verify(
        () => runCli(["global", "cleanup", "--dir", globalRoot()], 0),
        () => expect(pruneStore).toHaveBeenCalledTimes(1)
      );
    });
  });

  describe("package cache", () => {
    it("removes old content with its index, by the later of their times", () => {
      const cache = Path.join(root, "_cacache");
      const paths: Record<string, { bucket: string; content: string }> = {};
      const put = async (key: string, bucketDays: number, contentDays: number) => {
        const integrity = await cacache.put(cache, key, `data of ${key}`);
        const bucket = getBucketPath(cache, key);
        const content = getContentPath(cache, ssri.parse(integrity, { single: true }) as any);
        age(bucket, bucketDays);
        age(content, contentDays);
        paths[key] = { bucket, content };
      };
      return verify(
        () => put("old", 40, 40),
        () => put("used", 40, 1),
        () => put("refreshed", 1, 40),
        () => prune(),
        (results: any[]) => {
          expect(named(results, "package cache")).toMatchObject({ removed: 1, kept: 2 });
          expect(Fs.existsSync(paths.old.bucket)).toBe(false);
          expect(Fs.existsSync(paths.old.content)).toBe(false);
          // a bucket's mtime is fyn's refresh time, so pruning must not change it
          expect(ageOf(paths.used.bucket)).toBeGreaterThan(39);
        },
        () => cacache.get(cache, "used"),
        ({ data }: any) => expect(data.toString()).toBe("data of used"),
        () => cacache.get(cache, "refreshed"),
        ({ data }: any) => expect(data.toString()).toBe("data of refreshed")
      );
    });

    it("adds up the sizes of everything it removes", () => {
      const cache = Path.join(root, "_cacache");
      const data = Buffer.alloc(100_000);
      return verify(
        async () => {
          for (let i = 0; i < 10; i++) {
            data[0] = i;
            const integrity = await cacache.put(cache, `k${i}`, data);
            age(getBucketPath(cache, `k${i}`), 40);
            age(getContentPath(cache, ssri.parse(integrity, { single: true }) as any), 40);
          }
        },
        () => prune({ dryRun: true }),
        (results: any[]) => {
          expect(named(results, "package cache").removed).toBe(10);
          expect(named(results, "package cache").removedBytes).toBeGreaterThanOrEqual(1_000_000);
        }
      );
    });

    it("removes metadata not refreshed recently", () => {
      const dir = Path.join(root, "_cacache", "fyn-packuments");
      Fs.mkdirSync(dir, { recursive: true });
      for (const [name, days] of [["old.json", 40], ["new.json", 1]] as const) {
        Fs.writeFileSync(Path.join(dir, name), "{}");
        age(Path.join(dir, name), days);
      }
      return verify(
        () => prune(),
        () => expect(Fs.readdirSync(dir)).toEqual(["new.json"])
      );
    });
  });

  describe("command", () => {
    it("parses its options and prunes fynDir", () => {
      const { contentPath } = addEntry(Path.join(root, "_central-storage"), "a", 10);
      const args = ["--fyn-dir", root, "--cwd", root, "prune-cache"];
      return verify(
        () => runCli(args, 0),
        () => expect(Fs.existsSync(contentPath)).toBe(true),
        () => runCli([...args, "--older-than", "7d", "--dry-run"], 0),
        () => expect(Fs.existsSync(contentPath)).toBe(true),
        () => runCli([...args, "--older-than", "7"], 0),
        () => expect(Fs.existsSync(contentPath)).toBe(false)
      );
    });

    it("rejects an age that isn't a number of days", () => {
      const exit = vi.spyOn(fynTil, "exit").mockImplementation((() => undefined) as any);
      const error = vi.spyOn(logger, "error").mockImplementation(() => undefined as any);
      const { contentPath } = addEntry(Path.join(root, "_central-storage"), "a", 400);
      return verify(
        () => new FynCli({ opts: { cwd: root, fynDir: root }, _fynpo: {} } as any).pruneCache({ opts: { olderThan: "2w" } }),
        () => {
          expect(exit).toHaveBeenCalledWith(1);
          expect(error.mock.calls[0][0]).toContain("--older-than must be a number of days");
          expect(Fs.existsSync(contentPath)).toBe(true);
        }
      );
    });
  });

  it("formats sizes", () =>
    verify(() => {
      expect(formatBytes(512)).toBe("512 B");
      expect(formatBytes(24_280_000_000)).toBe("24.3 GB");
    }));
});
