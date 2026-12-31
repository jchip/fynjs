import Fs from "../lib/util/file-ops";
import Os from "os";
import Path from "path";
import AveAzul from "aveazul";
import Fyn from "../lib/fyn";
import * as _ from "lodash-es";
import PkgInstaller from "../lib/pkg-installer";
import semver from "semver";
import * as semverUtil from "../lib/util/semver";
import chalk from "chalk";
import logger from "../lib/logger";
import PromiseQueue from "../lib/util/promise-queue";
import sortObjKeys from "../lib/util/sort-obj-keys";
import fyntil from "../lib/util/fyntil";
import showStat from "./show-stat";
import showOutdated from "./show-outdated";
import type { OutdatedRecord } from "../lib/pkg-outdated-provider";
import { InstallScripts } from "../lib/install-scripts";
import showAudit from "./show-audit";
import showUpdates from "./show-updates";
import { runNpmScript, addNpmLifecycle } from "../lib/util/run-npm-script";
import { makeNpmEnv } from "../lib/util/make-npm-env";
import runScript from "@npmcli/run-script";
import xaa from "../lib/util/xaa";
import { scanFileStats } from "../lib/util/stat-dir";
import { checkPkgNewVersionEngine } from "check-pkg-new-version-engine";
import { fynFetch } from "@fynjs/fetch";
import myPkg from "./mypkg";
import { cleanErrorStack } from "@jchip/error";
import { setupNodeGypEnv } from "../lib/util/setup-node-gyp";
import { findFynCli } from "../lib/lifecycle-scripts";
import { clean } from "../lib/prod-prune";
import FynGlobal from "../lib/fyn-global";
import { formatBytes, pruneCache } from "../lib/prune-cache";
import { FV_DIR, FYN_INSTALL_CONFIG_FILE } from "../lib/constants";
import * as hardLinkDir from "../lib/util/hard-link-dir";
import xsh from "xsh";
import type { InstallPkgJson, PackageJson } from "../lib/types";
import {
  FETCH_META,
  FETCH_PACKAGE,
  LOAD_PACKAGE,
  INSTALL_PACKAGE,
  spinner
} from "../lib/log-items";

import { syncLocalExports, localExportsScanIgnores } from "../lib/local-exports";

/**
 * Resolution and registry failures are flagged `expected`. An AggregateError is expected only when
 * all its causes are, since a wrapper can also hold a real bug.
 */
const isExpectedFailure = (err: Error): boolean =>
  Boolean((err as { expected?: boolean }).expected) ||
  (err instanceof AggregateError && err.errors.length > 0 && err.errors.every(isExpectedFailure));

/** Log an error's message, then each cause's, indented */
const logCauses = (msg: string, err: Error, indent = ""): void => {
  logger.error(msg, `${indent}${err.message}`);
  if (err instanceof AggregateError) {
    for (const cause of err.errors) {
      logCauses(msg, cause, `${indent}  `);
    }
  }
};

/** Fyn CLI options */
export interface FynCliOpts {
  cwd: string;
  concurrency?: number;
  saveLogs?: string;
  [key: string]: unknown;
}

/** Fynpo configuration */
export interface FynpoConfig {
  config?: Record<string, unknown>;
  dir?: string;
  [key: string]: unknown;
}

/** FynCli configuration */
export interface FynCliConfig {
  opts: FynCliOpts;
  noStartupInfo?: boolean;
  _fynpo: FynpoConfig;
  [key: string]: unknown;
}

/** Add command arguments */
interface AddArgv {
  packages?: string[];
  dev?: string[];
  optional?: string[];
  peer?: string[];
  pkgFyn?: boolean;
}

/** Remove command arguments */
interface RemoveArgv {
  packages?: string[];
}

/** Install command arguments */
interface InstallArgv {
  opts?: {
    audit?: boolean;
    auditFile?: string;
    /** `fyn update`: packages to unlock, or empty for all */
    update?: string[];
    [key: string]: unknown;
  };
}

/** Stat command arguments */
interface StatArgv {
  args: {
    packages?: string[];
  };
}

/** Outdated command arguments */
interface OutdatedArgv {
  args?: {
    packages?: string[];
  };
  opts?: {
    json?: boolean;
  };
}

/** Audit command arguments */
interface AuditArgv {
  opts?: {
    json?: boolean;
    omit?: string[];
    auditLevel?: string;
    cache?: boolean;
  };
}

/** prune-cache command arguments */
interface PruneCacheArgv {
  opts: { olderThan?: string; dryRun?: boolean };
}

/** prod-prune command arguments */
interface ProdPruneArgv {
  args: {
    dir?: string;
  };
  opts: {
    maxKb?: number;
    maxFiles?: number;
    force?: boolean;
  };
}

/** Run command arguments */
interface RunArgv {
  args?: {
    script?: string;
    args?: string[];
    _?: string[];
  };
  opts?: {
    ifPresent?: boolean;
    list?: boolean;
  };
  _?: string[];
}

/** Parsed CLI result */
interface ParsedResult {
  _?: string[];
  [key: string]: unknown;
}

/** Package add item */
interface AddItem {
  $: string;
  name: string;
  semver: string;
  semverPath?: string;
  localType?: string;
  section: string;
  parent?: any;
  found?: string;
  fullPath?: string;
  version?: string;
  resolutionName?: string;
  specifier?: string;
}

/** Package.json with optional fields for partial loading */
type CliPackageJson = Partial<InstallPkgJson>;

function checkNewVersion(npmConfig: any): void {
  checkPkgNewVersionEngine({
    pkg: _.pick(myPkg, ["name", "version"]),
    npmConfig,
    checkIsNewer: (
      pkg: { version: string },
      distTags: Record<string, string>,
      tag: string
    ): { isNewer: boolean; version: string } => {
      const isNewer = semver.gt(distTags[tag], pkg.version);
      return { isNewer, version: distTags[tag] };
    },
    fetchJSON: async (url: string, options: Record<string, unknown>): Promise<unknown> => {
      return await fynFetch.json(url, { timeout: 10_000, ...options });
    }
  });
}

const myDir = Path.join(__dirname, "..");

class FynCli {
  private _config: FynCliConfig;
  private _opts: FynCliOpts;
  private _fyn: Fyn | undefined;

  constructor(config: FynCliConfig) {
    this._config = config;
    this._opts = config.opts;
    if (config.noStartupInfo !== true) this.showStartupInfo();
    this._fyn = undefined;
  }

  get fyn(): Fyn {
    if (!this._fyn) {
      this._fyn = new Fyn(this._config as any);
    }
    return this._fyn;
  }

  showStartupInfo(): void {
    logger.verbose(chalk.green("fyn"), "version", myPkg.version, "at", chalk.magenta(myDir));
    logger.verbose(
      chalk.green("NodeJS"),
      "version",
      process.version,
      "at",
      chalk.magenta(process.execPath)
    );
    logger.verbose("env NODE_OPTIONS is", chalk.magenta(process.env.NODE_OPTIONS));
    logger.verbose("working dir is", chalk.magenta(this._opts.cwd));
    logger.verbose("Max network concurrency is", this._opts.concurrency);
  }

  async saveLogs(dbgLog: string): Promise<void> {
    return Fs.writeFile(Path.resolve(this._opts.cwd, dbgLog), logger.logData.join("\n") + "\n");
  }

  async fail(msg: string, err: Error): Promise<void> {
    const dbgLog =
      this._opts.saveLogs || Path.join(Os.tmpdir(), `fyn-debug-${process.pid}-${Date.now()}.log`);
    
    // Skip redundant output if error was already logged with improved formatting
    const alreadyLogged = (err as any)?._fynAlreadyLogged;
    
    logger.freezeItems(true);
    
    if (!alreadyLogged) {
      logger.error(msg, `CWD ${this.fyn.cwd}`);
      logger.debug("process.argv", process.argv);
      logger.error(msg, "Please check for any errors that occur above.");
      const lessCmd = chalk.magenta(`less -R ${dbgLog}`);
      logger.error(
        msg,
        `Also check ${chalk.magenta(dbgLog)} for more details. ${lessCmd} if you are on Un*x.`
      );
      if (isExpectedFailure(err)) {
        // the messages say what went wrong; the stack is in the saved log
        logCauses(msg, err);
        logger.debug(msg, cleanErrorStack(err));
      } else if (err.stack) {
        logger.error(msg, cleanErrorStack(err));
      } else if (err.message) {
        logger.error(msg, err.message);
      }
    } else {
      // Just save logs and exit silently since error was already displayed
      logger.prefix("").error(""); // Add blank line for spacing
    }
    
    await this.saveLogs(dbgLog);
    fyntil.exit(err);
  }

  add(argv: AddArgv): Promise<boolean> {
    return this.fyn._initialize().then(() => this._add(argv));
  }

  async _add(argv: AddArgv): Promise<boolean> {
    const addSec = async (section: string, packages: string[] | undefined): Promise<AddItem[]> => {
      if (_.isEmpty(packages)) return [];

      const items = await xaa.map(packages!, async (pkgSemver: string) => {
        // Resolve relative to fyn's cwd, not process.cwd()
        const baseDir = this.fyn.cwd || process.cwd();
        const xfp = Path.resolve(baseDir, pkgSemver);
        const stat = await xaa.try(() => Fs.stat(xfp));
        let resolvedPkgSemver = pkgSemver;
        if (stat && stat.isDirectory()) {
          resolvedPkgSemver = Path.relative(baseDir, xfp);
          if (!resolvedPkgSemver.startsWith(`..${Path.sep}`)) {
            resolvedPkgSemver = `.${Path.sep}${resolvedPkgSemver}`;
          }
        }

        const posixPath = resolvedPkgSemver.replace(/\\/g, "/");
        const semverPath = this.fyn.pkgSrcMgr.getSemverAsFilepath(posixPath);

        logger.info("found semverPath", semverPath);
        if (semverPath) {
          return {
            $: posixPath,
            name: "",
            semver: posixPath,
            semverPath,
            localType: "hard",
            section,
            parent: {}
          };
        }
        const aliasAt = posixPath.indexOf("@npm:");
        if (aliasAt > 0) {
          const name = posixPath.substring(0, aliasAt);
          const specifier = posixPath.substring(aliasAt + 1);
          const analysis = semverUtil.analyze(specifier, name);
          return {
            $: posixPath,
            name,
            semver: analysis.$,
            resolutionName: analysis.alias!.name,
            specifier,
            section,
            parent: {}
          };
        }
        const atX = posixPath.lastIndexOf("@");
        return {
          $: posixPath,
          name: atX > 0 ? posixPath.substring(0, atX) : posixPath,
          semver: atX > 0 ? posixPath.substring(atX + 1) : "latest",
          section,
          parent: {}
        };
      });

      if (!_.isEmpty(items)) {
        logger.info(`Adding packages to ${section}:`, packages!.join(", "));
      }

      return items;
    };

    const sections: Record<string, keyof AddArgv> = {
      dependencies: "packages",
      devDependencies: "dev",
      optionalDependencies: "optional",
      peerDependencies: "peer"
    };

    let items: AddItem[] = [];
    for (const section in sections) {
      const argKey = sections[section];
      items = items.concat(await addSec(section, argv[argKey] as string[] | undefined));
    }

    if (_.isEmpty(items)) {
      logger.error("No packages to add");
      fyntil.exit(1);
    }

    logger.addItem({ name: FETCH_META, color: "green", spinner });
    logger.updateItem(FETCH_META, "loading meta...");

    const results: AddItem[] = [];

    return new PromiseQueue({
      concurrency: 10,
      stopOnError: true,
      processItem: (item: AddItem) => {
        let found: string | undefined;
        return xaa
          .wrap(() => (item.specifier ? null : this._fyn!._pkgSrcMgr.fetchLocalItem(item)))
          .then((meta: unknown) => meta || this.fyn.pkgSrcMgr.fetchMeta(item))
          .then((meta: { local?: boolean; name?: string; json?: { version?: string }; "dist-tags"?: Record<string, string>; versions?: Record<string, unknown> } | null) => {
            if (!meta) {
              logger.error("Unable to retrieve meta for package", item.name);
              return;
            }
            // look at dist tags
            const tags = meta["dist-tags"];
            if (meta.local) {
              logger.info("adding local package at", item.fullPath);
              item.name = meta.name!;
              item.version = _.get(meta, "json.version");
              found = Path.relative(this.fyn.cwd, item.fullPath!).replace(/\\/g, "/");
              if (found !== item.fullPath && !found.startsWith(".")) {
                found = `./${found}`;
              }
            } else if (tags && tags[item.semver]) {
              logger.debug("adding with dist tag for", item.name, item.semver, tags[item.semver]);
              found = `^${tags[item.semver]}`;
              if (!semver.validRange(found)) found = tags[item.semver];
            } else {
              // search
              const versions = Object.keys(meta.versions || {}).filter((v: string) =>
                semver.satisfies(v, item.semver)
              );
              if (versions.length > 0) {
                found = item.semver;
              } else {
                logger.error(chalk.red(`no matching version found for ${item.$}`));
              }
            }
            if (found) {
              if (item.specifier) found = item.specifier;
              logger.info(`found ${found} for ${item.$}`);
              item.found = found;
              results.push(item);
            }
          });
      },
      watchTime: 5000
    })
      .addItems(items)
      .resume()
      .wait()
      .then(async () => {
        logger.removeItem(FETCH_META);

        if (results.length === 0) {
          logger.info("No packages found for add");
          return false;
        }

        const added: Record<string, string[]> = _.mapValues(sections, () => [] as string[]);

        const pkg = this.fyn._pkg as PackageJson;
        const pkgFyn = (argv.pkgFyn ? (await this.fyn.loadPkgFyn()) || {} : pkg) as PackageJson;

        results.forEach((item: AddItem) => {
          if (item.semverPath) {
            // set in package-fyn
            if (!this._fyn!.isFynpo || !this._fyn!._fynpo.graph.getPackageByName(item.name)) {
              _.set(pkgFyn, ["fyn", item.section, item.name], item.found);
            }
            // set in package if it's not there
            if (!_.get(pkg, [item.section, item.name])) {
              _.set(pkg, [item.section, item.name], item.version ? `^${item.version}` : item.found);
            }
          } else {
            _.set(pkg, [item.section, item.name], item.found);
          }
          added[item.section].push(item.name);
        });

        Object.keys(sections).forEach((sec: string) => {
          const pkgAny = pkg as Record<string, any>;
          if (added[sec].length > 0 && pkgAny[sec]) {
            pkgAny[sec] = sortObjKeys(pkgAny[sec]);
            if (_.get(pkgFyn, ["fyn", sec])) {
              pkgFyn.fyn![sec] = sortObjKeys(pkgFyn.fyn![sec]);
            }
            logger.info(`Packages added to ${sec}:`, added[sec].join(", "));
          }
        });

        await this.fyn.savePkg();
        if (argv.pkgFyn) {
          await this.fyn.savePkgFyn(pkgFyn as any);
        }
        return true;
      });
  }

  async remove(argv: RemoveArgv): Promise<boolean> {
    await this.fyn._initialize();
    return this._remove(argv);
  }

  _remove(argv: RemoveArgv): boolean {
    if (_.isEmpty(argv.packages)) {
      logger.error("No packages to remove");
      fyntil.exit(1);
    }

    const sections = [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies"
    ];

    const packages: (string | undefined)[] = argv.packages!.slice();
    const removed: string[] = [];

    const removeFromSection = (sec: string): void => {
      const section = _.get(this.fyn._pkg, sec) as Record<string, string> | undefined;
      const fynSection = _.get(this.fyn._pkg, ["fyn", sec], {}) as Record<string, string>;

      if (_.isEmpty(section) && _.isEmpty(fynSection)) return;
      for (let i = 0; i < packages.length; i++) {
        const pkgName = packages[i];
        if (!pkgName) continue;
        let found = false;
        if (Object.prototype.hasOwnProperty.call(fynSection, pkgName)) {
          delete fynSection[pkgName];
          found = true;
        }
        if (section && Object.prototype.hasOwnProperty.call(section, pkgName)) {
          delete section[pkgName];
          found = true;
        }
        if (found) {
          removed.push(pkgName);
          packages[i] = undefined;
        }
      }

      if (_.isEmpty(section)) {
        _.unset(this.fyn._pkg, sec);
      }

      if (_.isEmpty(fynSection)) {
        _.unset(this.fyn._pkg, ["fyn", sec]);
      }
    };

    sections.forEach(removeFromSection);

    const remaining = packages.filter((x): x is string => Boolean(x));
    if (!_.isEmpty(remaining)) {
      logger.error("These packages don't exist in your package.json:", remaining.join(", "));
    }

    if (_.isEmpty((this.fyn._pkg as PackageJson).fyn)) {
      _.unset(this.fyn._pkg, "fyn");
    }

    if (removed.length > 0) {
      logger.info("removed packages from package.json:", removed.join(", "));
      this.fyn.savePkg();
      return true;
    }

    logger.error("No package was removed");

    return false;
  }

  async syncLocalLinks(): Promise<void> {
    await this.fyn._initializePkg();

    const { localPkgLinks, localExports } = this.fyn._installConfig;
    let refreshed = false;
    if (!_.isEmpty(localPkgLinks)) {
      for (const vdir in localPkgLinks) {
        const tgtDir = Path.join(this.fyn._cwd, vdir);
        const srcDir = Path.join(this.fyn._cwd, localPkgLinks[vdir].srcDir);
        await hardLinkDir.link(srcDir, tgtDir, { sourceMaps: Boolean(localPkgLinks[vdir].sourceMaps) });
      }
      refreshed = true;
    }
    if (localExports) {
      await syncLocalExports({ cwd: this.fyn._cwd, manifest: localExports });
      refreshed = true;
    }
    if (refreshed) {
      logger.info(`refreshed linked files for local packages`);
    } else {
      logger.info(`There are no local packages`);
    }
  }

  /*
   * npm scripts execution order on install
   * 1. preinstall
   * 1b. install node_modules
   * 2. install
   * 3. postinstall
   * 4. prepare
   */
  install(argv: InstallArgv = {}): Promise<void | Error | undefined> {
    let failure: Error | undefined;
    let installLocked: boolean | undefined;
    const start = Date.now();
    const runAudit = argv.opts?.audit !== false;
    const auditFile = argv.opts?.auditFile;
    const update = argv.opts?.update;
    let lockedBefore: Record<string, string[]> | undefined;
    const auditAfterInstall = async () => {
      if (!runAudit) return;
      try {
        await showAudit(this.fyn, {
          colors: this.fyn._options.colors !== false,
          summary: true,  // Show brief summary, not full report
          auditFile
        });
      } catch (err) {
        // Audit failures should not fail the install
        logger.warn("Security audit failed:", err.message);
      }
    };
    return AveAzul.try(() => this.fyn._initializePkg())
      .then(async () => {
        checkNewVersion(this.fyn._options);

        if (
          !this.fyn._changeProdMode &&
          !this.fyn._options.forceInstall &&
          this.fyn._installConfig.fynlocal === Boolean(this.fyn.fynlocal) &&
          this.fyn._installConfig.time
        ) {
          const stats = await scanFileStats(this.fyn.cwd, {
            moreIgnores: localExportsScanIgnores(this.fyn._pkg),
            // fyn's cache and store may sit inside the project, and walking them is slow
            skipDirs: [this.fyn.fynDir, this.fyn._installConfig.centralDir].filter(Boolean) as string[]
          });
          const { latestMtimeMs } = stats;
          logger.debug(
            "time check from install config - last install time",
            this.fyn._installConfig.time,
            "latest file time",
            latestMtimeMs
          );
          logger.debug("stats", JSON.stringify(stats, null, 2));
          if (
            latestMtimeMs < this.fyn._installConfig.time &&
            !(await this.fyn.checkLocalPkgFromInstallConfigNeedInstall()) &&
            // if fyn-lock.yaml has been removed, then run install also
            this.fyn.checkFynLockExist()
          ) {
            throw new Error("No Change");
          }
        }
        installLocked = await this.fyn.createInstallLock();
        await this.fyn.readLockFiles();
        if (update) lockedBefore = this.unlockForUpdate(update);
        await this.fyn._startInstall();
        const pkg = this.fyn._pkg;
        const preinstall = _.get(pkg, "scripts.preinstall");
        if (preinstall) {
          logger.addItem({ name: INSTALL_PACKAGE, color: "green", spinner });
          return runNpmScript({
            appDir: this.fyn.cwd,
            scripts: ["preinstall"],
            fyn: this.fyn,
            depInfo: { name: pkg.name, version: pkg.version, dir: this.fyn.cwd }
          }).then(() => {
            logger.removeItem(INSTALL_PACKAGE);
          });
        }
      })
      .then(() => {
        logger.addItem({ name: FETCH_META, color: "green", spinner });
        logger.updateItem(FETCH_META, "resolving dependencies...");
        return this.fyn.resolveDependencies();
      })
      .then(() => {
        logger.removeItem(FETCH_META);
        logger.addItem({ name: FETCH_PACKAGE, color: "green", spinner });
        logger.updateItem(FETCH_PACKAGE, "fetching packages...");
        logger.addItem({ name: LOAD_PACKAGE, color: "green", spinner });
        logger.updateItem(LOAD_PACKAGE, "loading packages...");
        return this.fyn.fetchPackages();
      })
      .then(() => {
        logger.removeItem(FETCH_PACKAGE);
        logger.removeItem(LOAD_PACKAGE);
        logger.addItem({ name: INSTALL_PACKAGE, color: "green", spinner });
        logger.updateItem(INSTALL_PACKAGE, "installing packages...");
        const installer = new PkgInstaller({ fyn: this.fyn });

        return installer.install();
      })
      .then(async () => {
        const pkg = this.fyn._pkg;
        const pkgScripts = pkg.scripts || {};
        const npmInstallScripts = ["install", "postinstall", "prepare"];
        // https://docs.npmjs.com/cli/v6/using-npm/scripts#npm-install
        // Intentionally skipping the deprecated prepublish
        const scripts = npmInstallScripts.filter(x => pkgScripts[x] !== undefined);
        if (scripts.length > 0) {
          await runNpmScript({
            appDir: this.fyn.cwd,
            scripts,
            fyn: this.fyn,
            depInfo: { name: pkg.name, version: pkg.version, dir: this.fyn.cwd }
          });
        }
        // run npm scripts from fynpo, with lifecycle scripts added
        const _runNpm = this.fyn._runNpm.map(s =>
          Array.isArray(s) ? s.find(s1 => pkgScripts[s1] !== undefined) : s
        );
        const fynpoNpmScripts = addNpmLifecycle(
          _.without(_runNpm, ...npmInstallScripts),
          pkgScripts
        );
        if (this.fyn._options.autoRun && fynpoNpmScripts.length > 0) {
          await runNpmScript({
            appDir: this.fyn.cwd,
            scripts: fynpoNpmScripts,
            fyn: this.fyn,
            depInfo: { name: pkg.name, version: pkg.version, dir: this.fyn.cwd }
          });
        }
        if (scripts.length > 0 || (this.fyn._options.autoRun && fynpoNpmScripts.length > 0)) {
          // Lifecycle builds can replace local output after the installer hardlinked it.
          // Refresh packed files without discarding installed metadata or dependency links.
          const localPkgLinks = this.fyn._installConfig.localPkgLinks || {};
          for (const vdir in localPkgLinks) {
            const localPkg = localPkgLinks[vdir];
            await hardLinkDir.link(
              Path.join(this.fyn.cwd, localPkg.srcDir),
              Path.join(this.fyn.cwd, vdir),
              { sourceMaps: Boolean(localPkg.sourceMaps), preserveInstall: true }
            );
          }
        }
      })
      .then(async () => {
        logger.removeItem(INSTALL_PACKAGE);
        const end = Date.now();

        await this.fyn.saveFynpoIndirects();

        logger.info(
          chalk.green("complete in total"),
          chalk.magenta(`${(end - start) / 1000}`) + "secs"
        );

        if (lockedBefore) showUpdates(lockedBefore, this.fyn.depLocker.lockedVersions());

        // Run security audit after install (like npm)
        await auditAfterInstall();
      })
      .catch(async err => {
        if (err.message === "No Change") {
          logger.info(`No changes detected since last fyn install - nothing to be done.
  To force install, run 'fyn install --force-install' or 'fyn install --fi'`);
          // new advisories can appear without any install change, and fynpo reads this report
          await auditAfterInstall();
        } else {
          failure = err;
        }
      })
      .finally(async () => {
        const localPkgBuild = this.fyn._localPkgBuilder?.waitForDone();
        if (localPkgBuild) {
          try {
            await localPkgBuild;
          } catch (err) {
            failure ||= err as Error;
          }
        }

        if (installLocked === true) {
          await this.fyn.removeInstallLock();
        }

        if (failure) {
          await this.fail(chalk.red("install failed:"), failure);
          return failure;
        }

        if (this._opts.saveLogs) {
          await this.saveLogs(this._opts.saveLogs);
        }

        await this.fyn.saveInstallConfig();

        fyntil.exit(0);
      });
  }

  /**
   * Drop lock data for `fyn update` so the resolver picks the newest in-range versions
   *
   * @param names - packages to update, or empty for all
   * @returns the locked versions from before
   */
  unlockForUpdate(names: string[]): Record<string, string[]> {
    const locker = this.fyn.depLocker;
    const before = locker.lockedVersions();
    const missing = names.filter(name => !before[name]);
    if (missing.length > 0) {
      throw new Error(`not found in lock data: ${missing.join(", ")}`);
    }
    const unlocked = locker.unlock(names);
    logger.info(`updating ${unlocked.length} locked packages to the newest versions their ranges allow`);
    return before;
  }

  stat(argv: StatArgv): Promise<void> {
    return showStat(this.fyn, argv.args.packages).finally(() => {
      return this._opts.saveLogs && this.saveLogs(this._opts.saveLogs);
    });
  }

  async outdated(argv: OutdatedArgv): Promise<OutdatedRecord[]> {
    const result = await showOutdated(this.fyn, {
      packages: argv.args?.packages || [],
      json: Boolean(argv.opts?.json),
      colors: this.fyn._options.colors !== false
    });

    if (this._opts.saveLogs) {
      await this.saveLogs(this._opts.saveLogs);
    }
    if (result.records.length > 0) {
      fyntil.exit(1);
    }
    return result.records;
  }

  /**
   * `fyn install-scripts <action>` - review and record which packages may run
   * their install scripts.
   *
   * @param {string} action one of ls / approve / deny / prune
   * @param {object} argv parsed command args and options
   * @returns {Promise<unknown>} the action's result
   */
  async installScripts(
    action: string,
    argv: { args?: Record<string, unknown>; opts?: Record<string, unknown> } = {}
  ): Promise<unknown> {
    const opts = argv.opts || {};
    const packages = ((argv.args || {}).packages as string[]) || [];

    await this.fyn._initializePkg();
    const cmd = new InstallScripts({ fyn: this.fyn });

    try {
      switch (action) {
        case "ls":
          return await cmd.ls({ json: Boolean(opts.json) });
        case "approve":
          return await cmd.approve(packages, {
            all: Boolean(opts.all),
            local: Boolean(opts.local)
          });
        case "deny":
          return await cmd.deny(packages, { local: Boolean(opts.local) });
        case "prune":
          return await cmd.prune({ local: Boolean(opts.local) });
        default:
          throw new Error(`unknown install-scripts action "${action}"`);
      }
    } catch (err) {
      logger.error((err as Error).message);
      fyntil.exit(1);
      return undefined;
    } finally {
      if (this._opts.saveLogs) {
        await this.saveLogs(this._opts.saveLogs);
      }
    }
  }

  async audit(argv: AuditArgv): Promise<void> {
    const opts = {
      json: argv.opts?.json || false,
      omit: argv.opts?.omit || [],
      auditLevel: (argv.opts?.auditLevel as any) || "info",
      noCache: argv.opts?.cache === false
    };
    const exitCode = await showAudit(this.fyn, opts);
    if (this._opts.saveLogs) {
      await this.saveLogs(this._opts.saveLogs);
    }
    // like npm audit, fail when vulnerabilities meet the audit level or the audit errors
    if (exitCode) {
      fyntil.exit(exitCode);
    }
  }

  /**
   * Remove non-runtime files from a production node_modules. Only runs on demand,
   * and refuses a tree that did not come from `fyn install --production` unless forced.
   */
  async prodPrune(argv: ProdPruneArgv): Promise<void> {
    const dir = argv.args.dir
      ? Path.resolve(this.fyn.cwd, argv.args.dir)
      : this.fyn.getOutputDir();
    try {
      if (!argv.opts.force) {
        const configFile = Path.join(dir, FV_DIR, FYN_INSTALL_CONFIG_FILE);
        const installConfig = await Fs.readFile(configFile, "utf8")
          .then((data: string) => JSON.parse(data))
          .catch(() => ({}));
        if (installConfig.production !== true) {
          throw new Error(
            `${dir} is not from a production install (fyn install --production).` +
              ` Use --force to prune it anyway.`
          );
        }
      }
      const result = await clean(dir, argv.opts.maxKb || 0, argv.opts.maxFiles || 0);
      if (!result.withinBudget) {
        fyntil.exit(1);
      }
    } catch (err) {
      logger.error((err as Error).message);
      fyntil.exit(1);
    }
  }

  /** Remove entries not used recently from the caches under fynDir and the fynpo store */
  async pruneCache({ opts }: PruneCacheArgv): Promise<void> {
    try {
      const days = /^(\d+)d?$/.exec(String(opts.olderThan ?? "30d"))?.[1];
      if (days === undefined) {
        throw new Error(`--older-than must be a number of days, such as 30d, not '${opts.olderThan}'`);
      }
      const results = await pruneCache({
        fynDir: this.fyn.fynDir,
        globalRoot: new FynGlobal().globalRoot,
        fynpoStoreDir: this.fyn.isFynpo ? await this.fyn.getFynpoCentralDir() : undefined,
        olderThanDays: Number(days),
        dryRun: opts.dryRun
      });
      const verb = opts.dryRun ? "would remove" : "removed";
      let total = 0;
      for (const { name, dir, kept, removed, removedBytes } of results) {
        total += removedBytes;
        logger.info(`${name}: ${verb} ${removed}, ${formatBytes(removedBytes)}, kept ${kept} - ${dir}`);
      }
      logger.info(`${verb} up to ${formatBytes(total)}. Space still shared with a node_modules isn't freed.`);
    } catch (err) {
      logger.error(`prune-cache failed: ${(err as Error).message}`);
      fyntil.exit(1);
    }
  }

  async runScript(
    pkg: CliPackageJson,
    script: string,
    env: Record<string, string | undefined>,
    scriptArgs: string[] = []
  ): Promise<unknown> {
    const config = (x: string): unknown => this.fyn.allrc[x];

    const options: {
      event: string;
      path: string;
      pkg: CliPackageJson;
      env: Record<string, string | undefined>;
      stdio: string;
      scriptShell?: string;
      args?: string[];
    } = {
      event: script,
      path: this.fyn.cwd,
      pkg,
      env,
      stdio: "inherit"
    };

    const scriptShell = config("script-shell") as string | undefined;
    if (scriptShell) {
      options.scriptShell = scriptShell;
    }

    if (scriptArgs.length > 0) {
      options.args = scriptArgs;
    }

    return runScript(options);
  }

  async runScripts(
    scripts: string[],
    { single, scriptArgs }: { single?: boolean; scriptArgs?: string[] } = {}
  ): Promise<void> {
    if (!this.fyn._pkg) {
      await this.fyn.loadPkg();
    }

    const pkg = Object.assign({}, this.fyn._pkg) as PackageJson;
    (pkg as any)._id = `${pkg.name}@${pkg.version}`;

    const _scripts: string[] = ([] as string[]).concat(
      ...scripts.map((s: string) => {
        if (!single && !s.startsWith("pre") && !s.startsWith("post")) {
          return [`pre${s}`, s, `post${s}`];
        } else {
          return s;
        }
      })
    );

    const env = (makeNpmEnv as any)(pkg, {
      config: this.fyn.allrc,
      production: this.fyn.production
    });

    // add fynpo top dir node_modules/.bin to PATH
    if (this._config._fynpo.config) {
      xsh.envPath.addToFront(Path.join(this._config._fynpo.dir!, "node_modules/.bin"), env);
    }

    setupNodeGypEnv(env);

    // Set additional npm environment variables to match lifecycle-scripts.js
    env.npm_node_execpath = env.NODE = env.NODE || process.execPath;
    // not `new URL("../bin/fyn.mjs", import.meta.url)`: if fyn's bundle is ever embedded in
    // another package's, that is the host's directory and the path it produces does not exist.
    // findFynCli checks that the file is really there.
    env.npm_execpath = findFynCli();
    env.INIT_CWD = this.fyn.cwd;

    // Only pass args to the main script, not pre/post scripts
    const mainScript = scripts[scripts.length - 1];
    await AveAzul.each(
      _scripts,
      (s: string) => {
        if (_.get(pkg, ["scripts", s])) {
          // Only pass args to the main script
          const args = s === mainScript ? scriptArgs : [];
          return this.runScript(pkg, s, Object.assign({}, env), args);
        }
      }
    );
  }

  async run(
    argv: RunArgv,
    script = "",
    _cmd: unknown = null,
    parsed: ParsedResult | null = null
  ): Promise<void> {
    if (!this._config._fynpo) {
      this._config._fynpo = {} as FynpoConfig;
    }

    const resolvedScript = script || argv.args?.script;
    if (argv.opts?.list || !resolvedScript) {
      await this.fyn.loadPkg();
      if (!argv.opts?.list) {
        console.log(`Lifecycle scripts included in ${(this.fyn._pkg as PackageJson).name}:\n`);
      }
      console.log(Object.keys(_.get(this.fyn._pkg, "scripts", {})).join("\n"));
      fyntil.exit(0);
    }

    await this.fyn.loadPkg();

    if (!_.get(this.fyn._pkg, ["scripts", resolvedScript])) {
      if (argv.opts?.ifPresent) return;
      logger.error(
        `Error: missing script: ${JSON.stringify(resolvedScript)} - not found in package.json scripts`
      );
      fyntil.exit(1);
    }

    // Get script arguments from @fynjs/cli-args - it handles the -- separator automatically
    // Arguments after -- are stored in parsed._ (the parsed result's _ property)
    // @fynjs/cli-args passes parsed as the second parameter to exec handlers
    // npm run behavior: ALL arguments (both before and after --) are passed to the script
    // So we combine argv.args.args (args before --) with parsed._ (args after --)
    const argsBeforeDashDash = argv.args?.args || argv.args?._ || argv._ || [];
    const argsAfterDashDash = parsed?._ || [];
    const scriptArgs = [...argsBeforeDashDash, ...argsAfterDashDash];

    return this.runScripts([resolvedScript!], { scriptArgs });
  }
}

export default FynCli;
