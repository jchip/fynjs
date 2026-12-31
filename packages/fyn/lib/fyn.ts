import Path from "path";
import Os from "os";
import util from "util";
import assert from "assert";
import semver from "semver";
import * as _ from "lodash-es";
import logger from "./logger";
import PkgDepResolver from "./pkg-dep-resolver";
import PkgDistFetcher from "./pkg-dist-fetcher";
import PkgSrcManager from "./pkg-src-manager";
import PkgDepLocker from "./pkg-dep-locker";
import DepData from "./dep-data";
import fynConfig from "./fyn-config";
import * as semverUtil from "./util/semver";
import Fs from "./util/file-ops";
import fynTil from "./util/fyntil";
import FynCentral from "./fyn-central";
import xaa from "./util/xaa";
import { checkPkgNeedInstall } from "./util/check-pkg-need-install";
import { localLinkNeedsRefresh } from "./util/hard-link-dir";
import { loadReflinkCloneDir, loadReflinkCloneFiles } from "./util/reflink";
import lockfile from "lockfile";
import ck from "chalker/chalk";
import {
  PACKAGE_RAW_INFO,
  DEP_ITEM,
  type PackageJson,
  type FynpoGraph,
  type PkgVersionInfo,
  type InstalledPkgJson
} from "./types";
import {
  FYN_LOCK_FILE,
  FYN_INSTALLED_LOCK_FILE,
  FYN_INSTALL_CONFIG_FILE,
  FV_DIR,
  PACKAGE_FYN_JSON
} from "./constants";
import { parseYarnLock } from "../yarn";
import { Minimatch } from "minimatch";
import npmConfigEnv from "./util/npm-config-env";
import PkgOptResolver from "./pkg-opt-resolver";
import { LocalPkgBuilder } from "./local-pkg-builder";
import pathUpEach from "./util/path-up-each";
import { localExportsNeedInstall } from "./local-exports";
import type { PlacedPkgJson } from "./util/place-files";
import {
  mergeAllowScripts,
  normalizeScriptPolicy,
  normalizeScriptPolicyIfSet,
  strictestScriptPolicy,
  DEFAULT_SCRIPT_POLICY
} from "./util/lifecycle-script-policy";

/** Value form of an allow-scripts entry: `true`/`"*"` allows all lifecycle
 * scripts; a string or array allows only those script names. */
type AllowScriptsValue = boolean | string | string[];

/** `fyn.allowScripts` whitelist - maps `name@spec` or `name@version` to the
 * lifecycle scripts allowed for non-registry packages. */
type AllowScriptsMap = Record<string, AllowScriptsValue>;

/** CLI source tracking for options */
interface CliSource {
  flattenTop?: string;
  layout?: string;
  production?: string;
  [key: string]: string | undefined;
}

/** Fyn options from configuration */
interface FynOptions {
  cwd?: string;
  initCwd?: string;
  lockTime?: string;
  flattenTop?: boolean;
  layout?: string;
  production?: boolean;
  pkgFile?: string;
  pkgData?: PackageJson;
  fynDir: string;
  fynCacheDir: string;
  targetDir: string;
  registry?: string;
  lockfile?: boolean;
  ignoreLockUrl?: boolean;
  copy?: string[];
  centralStore?: boolean;
  hardlink?: boolean;
  reflink?: boolean;
  copyFallback?: boolean;
  forceCache?: boolean;
  offline?: boolean;
  fynlocal?: boolean;
  lockOnly?: boolean;
  showDeprecated?: boolean;
  refreshOptionals?: boolean;
  concurrency?: number;
  extractConcurrency?: number;
  deepResolve?: boolean;
  preferLock?: boolean;
  alwaysFetchDist?: boolean;
  runNpm?: string[];
  buildLocal?: boolean;
  npmLock?: boolean;
  /** keep .map files when hard-linking a package's files into place */
  sourceMaps?: boolean;
  enforceRegistryDeps?: boolean;
  scriptPolicy?: string;
  allowScripts?: AllowScriptsMap | string[] | string;
  denyScripts?: AllowScriptsMap | string[] | string;
  allowTopLevelScripts?: AllowScriptsValue;
  reviewLocalPackages?: boolean;
  allowScriptsPin?: boolean;
  allowScriptsPending?: boolean;
  pkgSrcMgr?: PkgSrcManager;
  data?: DepData;
  refreshMeta?: boolean;
  metaMemoize?: string;
  [key: string]: unknown;
}

/** Dependency item reference stashed on PkgVersionInfo's [DEP_ITEM] symbol */
interface FynDepItemRef {
  name: string;
  version: string;
  _resolveByLock?: boolean;
  [key: string]: unknown;
}

/** A package whose install scripts the lifecycle-script policy blocked */
interface BlockedScriptRecord {
  name: string;
  version: string;
  key?: string;
  scripts: string[];
  urlType?: string;
  reason?: string;
  topLevel: boolean;
  local: boolean;
}

/** Install configuration saved to node_modules */
interface InstallConfig {
  time: number;
  centralDir?: string | false;
  production?: boolean;
  fynlocal?: boolean;
  layout?: string;
  shortPkgDir?: boolean;
  localPkgLinks?: Record<string, LocalPkgLink>;
  localsByDepth?: string[][];
  localExports?: unknown;
  /** packages whose install scripts the policy blocked on the last install */
  blockedScripts?: BlockedScriptRecord[];
  /** packages that would need approval under "review", from --allow-scripts-pending */
  pendingScripts?: BlockedScriptRecord[];
  /** false when the central store copies files instead of hardlinking them */
  hardlink?: boolean;
  [key: string]: unknown;
}

/** Local package link info */
interface LocalPkgLink {
  srcDir: string;
  [key: string]: unknown;
}

/** Fynpo configuration */
interface FynpoConfig {
  centralDir?: string;
  /** monorepo-wide fyn options, applied to every package in the repo */
  fyn?: {
    options?: Partial<FynOptions>;
  };
  resolutions?: Record<string, string>;
  overrides?: Record<string, string | Record<string, string>>;
  command?: {
    bootstrap?: {
      npmRunScripts?: string | string[] | (string | string[])[];
    };
  };
  [key: string]: unknown;
}

/** Fynpo data */
interface FynpoData {
  config?: FynpoConfig;
  dir?: string;
  graph?: FynpoGraph;
  indirects?: unknown[];
  [key: string]: unknown;
}

/** Resolution matcher */
interface ResolutionMatcher {
  mm: Minimatch;
  res: string;
}

/** Override matcher */
interface OverrideMatcher {
  pkgName: string;
  versionConstraint: string | null;
  parentPath: string;
  replacement: string;
}

/** npm lock data structure */
interface NpmLockData {
  name?: string;
  version?: string;
  lockfileVersion?: number;
  packages?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Yarn lock parsed data */
export interface YarnLockData {
  [key: string]: {
    version: string;
    resolved?: string;
    integrity?: string;
    dependencies?: Record<string, string>;
  };
}

/** Constructor options for Fyn */
interface FynConstructorOptions {
  opts?: Partial<FynOptions>;
  _cliSource?: CliSource;
  _fynpo?: boolean | FynpoData | Record<string, unknown>;
}

/** Local package install check result */
interface LocalPkgInstallResult {
  changed?: boolean;
  install?: boolean;
  [key: string]: unknown;
}

/** A local package to build, identified by where its source lives */
interface LocalDepInfo {
  fullPath?: string;
}

const createLock = util.promisify(lockfile.lock);
const unlock = util.promisify(lockfile.unlock);
const { posixify } = fynTil;

/** FYN_SHORT_PKG_DIR is on only for "1" or "true" (any case); any other value is off. */
export function shortPkgDirFromEnv(): boolean {
  const v = (process.env.FYN_SHORT_PKG_DIR || "").toLowerCase();
  return v === "1" || v === "true";
}

/**
 * Whether an install lock was left by a process on this host that no longer runs. A lock
 * without an owner, from an older fyn, is left to lockfile's stale time.
 */
export async function installLockOwnerGone(fname: string): Promise<boolean> {
  try {
    const { pid, host } = JSON.parse(await Fs.readFile(fname, "utf8"));
    if (host !== Os.hostname() || !Number.isInteger(pid)) return false;
    process.kill(pid, 0);
    return false;
  } catch (err) {
    // ESRCH: no such process. EPERM means it runs as another user.
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}


class Fyn {
  //
  // The members below without `private` are the ones collaborators read off a `Fyn` through
  // their `FynFor*` views (FJM-22). TypeScript's `private` is compile-time only, so marking
  // them private did not stop the access - it just made `Fyn` fail to satisfy the very views
  // it is passed as, since a private member is not assignable to a public one of the same
  // name. They are documented here as the collaborator surface instead (FJM-154).
  //
  private _cliSource: CliSource;
  _shownMissingFiles: Set<string>;
  _localCopiesInfo: { pkgName: string; depSec: string; names: string }[];
  _skipBuildLocalPaths: string[];
  _staleLockEntries: string[];
  _options: FynOptions;
  _cwd: string;
  private _initCwd: string;
  private _lockTime?: Date;
  _installConfig: InstallConfig;
  private _noPkgDirMatchName: boolean;
  _fynpo?: FynpoData;
  _pkg!: PackageJson;
  private _pkgFile!: string;
  private _pkgFyn?: Record<string, unknown>;
  _pkgSrcMgr!: PkgSrcManager;
  _depLocker!: PkgDepLocker;
  /** set in `resolveDependencies`, before the collaborators that read it exist */
  _distFetcher!: PkgDistFetcher;
  /** set in `resolveDependencies`, before the collaborators that read it exist */
  _depResolver!: PkgDepResolver;
  private _optResolver?: PkgOptResolver;
  /** set in `resolveDependencies`, before any collaborator that reads it exists */
  _data!: DepData;
  private _central?: FynCentral | false;
  /** the configured central dir, kept in .fyn.json when this install skipped the store */
  private _skippedCentralDir?: string;
  private _npmLockData?: NpmLockData | null;
  private _yarnLock?: YarnLockData;
  _runNpm?: any;
  _resolutions?: Record<string, string>;
  _resolutionsMatchers?: ResolutionMatcher[];
  private _overrides?: Record<string, string | Record<string, string>>;
  _overridesMatchers?: OverrideMatcher[];
  _changeProdMode?: string;
  private _layout?: string;
  private _localPkgInstall?: Record<string, LocalPkgInstallResult>;
  _localPkgBuilder?: LocalPkgBuilder;
  private _npmConfigEnv?: Record<string, string>;
  _shortPkgDir: boolean;
  private _allowScripts?: AllowScriptsMap;
  private _denyScripts?: AllowScriptsMap;
  private _allowTopLevelScripts?: AllowScriptsValue;
  private _enforceRegistryDeps?: boolean;
  private _scriptPolicy?: string;
  private _reviewLocalPackages?: boolean;
  private _blockedScripts?: BlockedScriptRecord[];
  private _pendingScripts?: BlockedScriptRecord[];

  /** Local packages with nested dependencies - written by the dep linker, never read back */
  localPkgWithNestedDep: unknown[];

  constructor({ opts = {}, _cliSource = {}, _fynpo = true }: FynConstructorOptions) {
    this._cliSource = { ..._cliSource };
    // Track shown "not found" messages to avoid duplicates
    this._shownMissingFiles = new Set();
    this._localCopiesInfo = [];
    this._skipBuildLocalPaths = [];
    this._staleLockEntries = [];
    const options = (this._options = fynConfig(opts) as FynOptions);

    this._cwd = options.cwd || process.cwd();
    // initCwd is where fyn was originally invoked from (used for INIT_CWD in lifecycle scripts)
    // This may differ from _cwd for global installs where _cwd is a temp directory
    this._initCwd = options.initCwd || this._cwd;
    logger.debug(`fyn options`, JSON.stringify(fynTil.removeAuthInfo(options)));
    this.localPkgWithNestedDep = [];
    if (options.lockTime) {
      this._lockTime = new Date(options.lockTime);
      logger.info("dep lock time set to", this._lockTime.toString());
    }
    this._installConfig = { time: 0 };
    // when true, store path is .f/_/<name>/<version>/<name>;
    // when false (default), it's .f/_/<name>/<version>/node_modules/<name>
    // so the package's real path ends in node_modules/<name> for bundlers
    // (turbopack et al) that use that as the package boundary marker.
    // can be overridden by an existing install's recorded value in .fyn.json.
    this._shortPkgDir = shortPkgDirFromEnv();
    if (!_fynpo) {
      this._fynpo = {};
    } else if (typeof _fynpo === "object") {
      this._fynpo = _fynpo as FynpoData;
    }
  }

  checkLayoutOption(): void {
    const { _options, _cliSource } = this;

    if (_options.flattenTop === false && _cliSource.flattenTop !== "default") {
      //
      if (_options.layout !== "detail") {
        if (_cliSource.layout === "default") {
          logger.info(
            `flatten-top option turned off by ${_cliSource.flattenTop}, so switching node_modules layout to detail`
          );
          _options.layout = "detail";
          _cliSource.layout = _cliSource.flattenTop;
        } else {
          logger.warn(
            `you try to turn off flatten-top but set node_modules layout to ${_options.layout} and they are not compatible`
          );
        }
      }
    }
  }

  checkFynLockExist(): boolean {
    const fname = Path.join(this._cwd, FYN_LOCK_FILE);
    return Fs.existsSync(fname);
  }

  updateConfigInLockfile(name: string, newValue: unknown): void {
    const valueInLock = this._depLocker.getConfig(name);
    if (valueInLock !== undefined && valueInLock !== newValue) {
      if (this._cliSource[name] === "cli") {
        logger.info(`You are changing ${name} in your lockfile from ${valueInLock} to ${newValue}`);
        this._depLocker.setConfig(name, newValue);
      } else {
        logger.info(`Setting ${name} to ${valueInLock} from your lockfile`);
        (this._options as Record<string, unknown>)[name] = valueInLock;
        this._cliSource[name] = "lock";
      }
    } else {
      this._depLocker.setConfig(name, newValue);
    }
  }

  async readLockFiles(): Promise<boolean | null> {
    if (this._depLocker) {
      return null;
    }

    this._npmLockData = null;

    this._depLocker = new PkgDepLocker(Boolean(this.lockOnly), Boolean(this._options.lockfile), this);

    let foundLock = await this._depLocker.read(Path.join(this._cwd, FYN_LOCK_FILE));
    if (!foundLock && !this.lockOnly && this._options.lockfile) {
      foundLock = await this._depLocker.readInstalled(this.getInstalledLockFile());
      if (foundLock) {
        logger.info(
          `${FYN_LOCK_FILE} not found - using lock data from last install.` +
            ` Remove ${this._options.targetDir} to resolve everything again.`
        );
      }
    }
    this.updateConfigInLockfile("layout", this._options.layout);
    this.updateConfigInLockfile("flattenTop", this._options.flattenTop);
    this.checkLayoutOption();
    if (this._options.npmLock === true) {
      // force load npm lock data
    } else if (foundLock || this._options.npmLock === false) {
      return Boolean(foundLock);
    }

    // try to read and consume npm's lockfile
    // https://docs.npmjs.com/files/shrinkwrap.json.html
    for (const npmLockFile of ["npm-shrinkwrap.json", "package-lock.json"]) {
      this._npmLockData = await Fs.readFile(Path.join(this._cwd, npmLockFile))
        .then((data: Buffer | string) => JSON.parse(data.toString()) as NpmLockData)
        .catch(() => null);
      if (this._npmLockData) {
        logger.info(`using lock data from ${npmLockFile}.`);
        return true;
      }
    }

    // try to read and consume yarn's lockfile
    const yarnLockName = Path.join(this._cwd, "yarn.lock");
    if (Fs.existsSync(yarnLockName)) {
      logger.info("Reading yarn.lock");
      const yarnLockData = await Fs.readFile(yarnLockName, "utf-8");
      this._yarnLock = parseYarnLock(yarnLockData) as YarnLockData;
    }

    return false;
  }

  get isFynpo(): boolean {
    return Boolean(this._fynpo && this._fynpo.config);
  }

  get isNormalLayout(): boolean {
    return this._options.layout === "normal";
  }

  /** The fynpo monorepo's central store. Only call this when `isFynpo`. */
  async getFynpoCentralDir(): Promise<string> {
    const { config, dir } = this._fynpo!;
    if (config!.centralDir) {
      return config!.centralDir;
    }
    // when the monorepo is a git worktree, share the central store from the
    // main worktree instead of duplicating a .fynpo store per worktree
    const storeBaseDir = await fynTil.resolveGitMainWorktreeDir(dir!);
    if (storeBaseDir !== dir) {
      logger.info(
        `fynpo monorepo is a git worktree; sharing central store from main worktree ${storeBaseDir}`
      );
    }
    return Path.join(storeBaseDir, ".fynpo", "_store");
  }

  async _initCentralStore(): Promise<FynCentral | false> {
    const options = this._options;
    let centralDir: string | undefined;

    if (this._installConfig.centralDir) {
      centralDir = this._installConfig.centralDir as string;
      logger.debug(`Enabling central store using dir from install config ${centralDir}`);
    } else if ((centralDir = process.env.FYN_CENTRAL_DIR)) {
      // env wins
      if (fynTil.strToBool(centralDir) === false) {
        logger.debug(`Disabling central store by env FYN_CENTRAL_DIR set to ${centralDir}`);
        return (this._central = false);
      }
      if (fynTil.isTrueStr(centralDir)) {
        centralDir = Path.join(this.fynDir, "_central-storage");
      }
      logger.debug(`Enabling central store by env FYN_CENTRAL_DIR using dir ${centralDir}`);
    } else if (options.centralStore) {
      centralDir = Path.join(this.fynDir, "_central-storage");
      logger.debug(`Enabling central store by CLI flag using dir ${centralDir}`);
    } else if (!this._fynpo?.config) {
      if (!(await this._defaultCentralStore())) {
        return (this._central = false);
      }
      centralDir = Path.join(this.fynDir, "_central-storage");
      logger.debug(`Enabling central store by default using dir ${centralDir}`);
    } else {
      centralDir = await this.getFynpoCentralDir();
      logger.info(`Enabling central store by fynpo monorepo using dir ${centralDir}`);
    }

    const reason = await this._centralCopyOnlyReason(centralDir);
    if (reason) {
      logger.info(`Skipping central store at ${centralDir}: ${reason}, so it would only copy files`);
      this._skippedCentralDir = centralDir;
      return (this._central = false);
    }

    return (this._central = new FynCentral({
      centralDir,
      hardlink: this.hardlink,
      reflink: this.reflink,
      copyFallback: this.copyFallback
    }));
  }

  /**
   * A new install uses the central store on macOS when @fynjs/reflink can clone dirs, and on
   * Linux when it can hardlink or clone, since warm installs then run 2-3x faster than copying.
   * Files are cloned where possible, else hardlinked, else copied. A .fyn.json that saved
   * centralDir false keeps copying, and --no-central-store opts out.
   */
  async _defaultCentralStore(): Promise<boolean> {
    if (this._options.centralStore !== undefined || this._installConfig.centralDir !== undefined) {
      return false;
    }
    if (process.platform === "darwin") {
      return this.reflink && Boolean(await loadReflinkCloneDir());
    }
    if (process.platform === "linux") {
      return this.hardlink || (this.reflink && Boolean(await loadReflinkCloneFiles()));
    }
    return false;
  }

  /**
   * The central store only pays off when node_modules links or clones from it. Copying out of
   * it writes every file twice, so it's skipped when neither is known to be possible.
   */
  async _centralCopyOnlyReason(centralDir: string): Promise<string | undefined> {
    // with copies forbidden, keep the store so a file that can't clone fails the install
    if (!this.copyFallback) {
      return undefined;
    }
    if (!this.hardlink && !this.reflink) {
      return "hardlink and reflink are off";
    }
    // libuv never clones on macOS or Windows, so with linking off replicate copies.
    // @fynjs/reflink clones there, so it keeps the store.
    if (
      !this.hardlink &&
      ["darwin", "win32"].includes(process.platform) &&
      !(await loadReflinkCloneFiles())
    ) {
      return "hardlink is off and @fynjs/reflink isn't loaded";
    }
    // the store dir may not exist yet, so stat its closest existing parent
    const deviceOf = async (dir: string): Promise<number> => {
      for (;;) {
        try {
          return (await Fs.stat(dir)).dev;
        } catch {
          const parent = Path.dirname(dir);
          if (parent === dir) return -1;
          dir = parent;
        }
      }
    };
    const [storeDev, projectDev] = await Promise.all([deviceOf(centralDir), deviceOf(this.cwd)]);
    if (storeDev !== projectDev) {
      return "it's on a different volume than the project";
    }
    return undefined;
  }

  async _initialize({ noLock = false }: { noLock?: boolean } = {}): Promise<void> {
    await this._initializePkg();
    if (!noLock) {
      await this.readLockFiles();
    }
    await this._startInstall();
  }

  /**
   * Check user production mode option against saved install config in node_modules
   *
   * @remarks - this._installConfig must've been initialized
   * @returns nothing
   */
  checkProductionMode(): void {
    if (this._installConfig.production) {
      if (this.production) {
        // user still want production mode, do nothing
      } else if (this._cliSource.production === "default") {
        // user didn't specify any thing about production mode, assume no change
        logger.info(
          ck`<orange>Setting production mode</> because existing node_modules is production mode.
  To force no production mode, pass --no-production flag.`
        );
        this._options.production = true;
      } else {
        logger.info(`Changing existing node_modules to NO production mode`);
        this._changeProdMode = this._cliSource.production;
      }
    } else if (this.production) {
      if (!this._installConfig.production) {
        logger.info(`Changing existing node_modules to production mode`);
        this._changeProdMode = this._cliSource.production;
      }
    }
  }

  checkNoFynLocal(name: string): boolean {
    const noFynLocal = ["dependencies", "devDependencies", "optionalDependencies"].find(sec => {
      const semv = _.get(this._pkg, ["fyn", sec, name]) as string | boolean | undefined;
      return semv === false || (typeof semv === "string" && semv.includes("no-fyn-local"));
    });

    return Boolean(noFynLocal);
  }

  // are we installing modules for the top level fynpo dir
  isTopLevelFynpoInstall(): boolean {
    if (this._fynpo?.config) {
      return this._fynpo.dir === this._cwd;
    }
    return false;
  }

  /**
   * Options a fynpo config must never supply. `cwd`/`initCwd` are where fyn was
   * invoked; a monorepo config that relocated the install would be changing
   * which package.json is being installed.
   */
  static FYNPO_OPTIONS_DENY = ["cwd", "initCwd"];

  /**
   * Options with precedence rules of their own - allowlists union across scopes
   * with a denial winning at any level, the blacklist only ever unions, and the
   * policy mode may only be tightened by a package. The `allowScripts` /
   * `denyScripts` / `scriptPolicy` / `reviewLocalPackages` getters read the
   * fynpo config directly, so the generic merge must leave these alone rather
   * than flattening them here.
   */
  static FYNPO_OPTIONS_OWN_MERGE = [
    "allowScripts",
    "denyScripts",
    "allowTopLevelScripts",
    "scriptPolicy",
    "reviewLocalPackages"
  ];

  /**
   * Merge the monorepo's `fyn.options` (from fynpo.json / fynpo.config.js) into
   * this instance's options.
   *
   * Precedence is CLI > rc > fynpo config: `_cliSource[key]` records where each
   * option came from, and anything other than `"default"` means the user asked
   * for that value, so the monorepo config must not override it.
   */
  mergeFynpoOptions(): void {
    const fynpoOptions = _.get(this, ["_fynpo", "config", "fyn", "options"]) as
      | Record<string, unknown>
      | undefined;

    if (_.isEmpty(fynpoOptions)) {
      return;
    }

    for (const key of Object.keys(fynpoOptions)) {
      if (Fyn.FYNPO_OPTIONS_DENY.includes(key) || Fyn.FYNPO_OPTIONS_OWN_MERGE.includes(key)) {
        continue;
      }

      const source = this._cliSource[key];
      if (source && source !== "default") {
        logger.debug(`fynpo config option ${key} ignored - already set by ${source}`);
        continue;
      }

      const value = fynpoOptions[key];
      const existing = this._options[key];
      // deep merge object options, but a key the user set still wins
      this._options[key] =
        _.isPlainObject(value) && _.isPlainObject(existing)
          ? _.merge({}, value, existing)
          : value;
    }

    logger.debug("applied fynpo fyn.options", JSON.stringify(fynpoOptions));
  }

  async _initializePkg(): Promise<void> {
    if (!this._fynpo) {
      this._fynpo = (await fynTil.loadFynpo(this._cwd)) as FynpoData;
      this.mergeFynpoOptions();
    }

    this.checkLayoutOption();

    if (!this._pkg) {
      const options = this._options;

      await this.loadPkg(options);
      this._pkgSrcMgr =
        options.pkgSrcMgr || new PkgSrcManager(Object.assign({ fyn: this }, options));
      // this._data = options.data || new DepData();

      // check if there's existing installed node_modules with a fyn config file
      // to get the central store config used.
      const filename = this.getInstallConfigFile();
      try {
        const fynInstallConfig = JSON.parse(await Fs.readFile(filename, "utf8")) as InstallConfig;
        logger.debug("loaded fynInstallConfig", fynInstallConfig);
        const { layout } = fynInstallConfig;
        if (layout && layout !== this._options.layout) {
          if (this._cliSource.layout !== "default") {
            logger.warn(
              `Forcing layout to ${layout} from ${this._options.layout} because your existing node_modules uses that. To change it, please remove node_modules first.`
            );
          }
          // use the layout the existing node_modules was built with; _options.layout
          // is the single source of truth read by isNormalLayout at runtime.
          this._options.layout = layout;
        }
        // absent shortPkgDir on an existing .fyn.json means it was written before
        // the long-pkg-dir layout shipped, i.e. the store is in short form.
        const recordedShort =
          fynInstallConfig.shortPkgDir === undefined ? true : fynInstallConfig.shortPkgDir;
        if (recordedShort !== this._shortPkgDir) {
          if (process.env.FYN_SHORT_PKG_DIR !== undefined) {
            logger.warn(
              `Forcing pkg-dir to ${recordedShort ? "short" : "long"} form because your existing node_modules uses that. To change it, please remove node_modules first.`
            );
          }
          this._shortPkgDir = recordedShort;
        }
        this._installConfig = { ...this._installConfig, ...fynInstallConfig, layout };
      } catch (err) {
        const msgKey = `fynInstallConfig:${filename}`;
        if (!this._shownMissingFiles.has(msgKey)) {
          this._shownMissingFiles.add(msgKey);
          logger.debug("failed loaded fynInstallConfig from", filename, err);
        }
      }

      this.checkProductionMode();
      // resolve the script policy now so a bad `--script-policy` fails here
      // rather than partway through an install
      logger.debug("install script policy", this.scriptPolicy);

      let fynpoNpmRun: string | string[] | (string | string[])[] | boolean | undefined;

      if (this._fynpo?.config) {
        if (this._fynpo.graph?.getPackageAtDir(this._cwd)) {
          // the command.bootstrap.npmRunScripts can be
          // - a string
          // - an array of strings
          // - an array of strings and/or array of strings - each sub array indicates a list of
          //   script names and fyn will run only the first one that exist
          fynpoNpmRun = _.get(this, "_fynpo.config.command.bootstrap.npmRunScripts", undefined) as
            | string
            | string[]
            | (string | string[])[]
            | boolean
            | undefined;
          if (_.isArray(fynpoNpmRun) && !_.isEmpty(fynpoNpmRun)) {
            logger.verbose("fynpo monorepo: npm run scripts", fynpoNpmRun);
          } else if (fynpoNpmRun !== false) {
            fynpoNpmRun = ["build"];
            logger.verbose("fynpo monorepo: default to auto run npm scripts:", fynpoNpmRun);
          }
        } else if (this._cwd !== this._fynpo.dir) {
          logger.info(
            "package at",
            this._cwd,
            "is not part of fynpo's packages. fynpo top dir is",
            this._fynpo.dir
          );
        }
      }

      this._runNpm = _.uniq(
        ([] as unknown[]).concat(this._options.runNpm, fynpoNpmRun).filter(x => x) as string[]
      );

      const resData: Record<string, string> = {
        ...this._pkg.resolutions,
        ...(_.get(this._fynpo, ["config", "resolutions"]) as Record<string, string> | undefined)
      };

      if (!_.isEmpty(resData)) {
        this._resolutions = resData;
        this._resolutionsMatchers = Object.keys(resData).map(depPath => {
          const unslashedPath = fynTil.unSlashNpmScope(depPath);
          const pts = unslashedPath.split("/");
          // spec can only contain ** between slashes
          assert(
            !pts.find(x => !(!x.includes("*") || x === "**")),
            `resolution path '${depPath}' can only contain '**' for wildcard matching`
          );
          const finalPath = pts.length === 1 ? `**/${unslashedPath}` : unslashedPath;
          return { mm: new Minimatch(finalPath), res: resData[depPath] };
        });
      }

      // Process npm-style overrides
      const overridesData: Record<string, string | Record<string, string>> = {
        ...this._pkg.overrides,
        ...(_.get(this._fynpo, ["config", "overrides"]) as
          | Record<string, string | Record<string, string>>
          | undefined)
      };

      if (!_.isEmpty(overridesData)) {
        this._overrides = overridesData;
        this._overridesMatchers = this._processOverrides(overridesData);
      }
    }
  }

  /**
   * Process npm-style overrides into matchers
   *
   * npm overrides support:
   * 1. Simple: "package-name": "version"
   * 2. Nested: "parent-pkg": { "child-pkg": "version" }
   * 3. Version-conditional: "package@^1.0.0": "1.0.5"
   * 4. Reference: "$package-name" to reference a direct dependency version
   *
   * @param overrides - The overrides object from package.json
   * @param parentPath - The parent path for nested overrides
   * @returns Array of override matcher objects
   */
  _processOverrides(
    overrides: Record<string, string | Record<string, string>>,
    parentPath = ""
  ): OverrideMatcher[] {
    const matchers: OverrideMatcher[] = [];

    for (const key of Object.keys(overrides)) {
      const value = overrides[key];

      // Parse the key which may be "package" or "package@version"
      let pkgName = key;
      let versionConstraint: string | null = null;

      const atIdx = key.lastIndexOf("@");
      // Handle scoped packages (@scope/pkg) - @ at position 0 is scope, not version
      if (atIdx > 0) {
        pkgName = key.substring(0, atIdx);
        versionConstraint = key.substring(atIdx + 1);
      }

      if (typeof value === "string") {
        // Simple override or reference ($)
        let resolvedValue = value;

        // Handle $ reference syntax - reference to direct dependency version
        if (value.startsWith("$")) {
          const refPkgName = value.substring(1);
          const directDepVersion = this._getDirectDependencyVersion(refPkgName);
          if (directDepVersion) {
            resolvedValue = directDepVersion;
          } else {
            logger.warn(
              `Override reference $${refPkgName} not found in direct dependencies, using as-is`
            );
            resolvedValue = value;
          }
        }

        matchers.push({
          pkgName,
          versionConstraint,
          parentPath,
          replacement: resolvedValue
        });
      } else if (typeof value === "object" && value !== null) {
        // Nested override - the key is the parent package
        const newParentPath = parentPath ? `${parentPath}/${pkgName}` : pkgName;
        const nestedMatchers = this._processOverrides(value as Record<string, string>, newParentPath);
        matchers.push(...nestedMatchers);
      }
    }

    return matchers;
  }

  /**
   * Get the version of a direct dependency from package.json
   * @param pkgName - Package name to look up
   * @returns The version or null if not found
   */
  _getDirectDependencyVersion(pkgName: string): string | null {
    const sections = ["dependencies", "devDependencies", "optionalDependencies"] as const;
    for (const section of sections) {
      const version = _.get(this._pkg, [section, pkgName]) as string | undefined;
      if (version) {
        return version;
      }
    }
    return null;
  }

  async _startInstall(): Promise<void> {
    if (!this._distFetcher) {
      await this._initCentralStore();
      this._distFetcher = new PkgDistFetcher({
        pkgSrcMgr: this._pkgSrcMgr,
        fyn: this
      });
    }
  }

  async saveFynpoIndirects(): Promise<void> {
    if (!this.isFynpo || this._fynpo?.dir === this.cwd || _.isEmpty(this._fynpo?.indirects)) {
      return;
    }

    const lockFile = Path.join(this._fynpo!.dir!, ".fynpo/fynpo-data.lock");
    const { indirects } = this._fynpo!;

    try {
      const dataFile = Path.join(this._fynpo!.dir!, ".fynpo-data.json");
      await Fs.$.mkdirp(Path.join(this._fynpo!.dir!, ".fynpo"));
      await Fs.$.acquireLock(lockFile, {
        wait: 5000,
        pollPeriod: 100,
        stale: 8000,
        retries: 10,
        retryWait: 500
      });
      const path = posixify(Path.relative(this._fynpo!.dir!, this.cwd));
      const fynpoData = (await fynTil.readJson(dataFile, { indirects: { [path]: [] } })) as {
        indirects: Record<string, unknown[]>;
        __timestamp?: number;
      };
      if (JSON.stringify(indirects) !== JSON.stringify(fynpoData.indirects[path])) {
        logger.info(
          `saving indirect dep to .fynpo-data.json. fyn recommends that you commit the file.`
        );
        fynpoData.indirects[path] = indirects!;
        fynpoData.__timestamp = Date.now();
        await Fs.writeFile(dataFile, `${JSON.stringify(fynpoData, null, 2)}\n`);
      }
    } finally {
      await Fs.$.releaseLock(lockFile);
    }
  }

  async getLocalPkgInstall(localFullPath: string): Promise<LocalPkgInstallResult> {
    if (!this._localPkgInstall) {
      this._localPkgInstall = {};
    }

    if (!this._localPkgInstall[localFullPath]) {
      this._localPkgInstall[localFullPath] = await checkPkgNeedInstall(
        localFullPath,
        this._installConfig.time
      );
    }

    return this._localPkgInstall[localFullPath];
  }

  async checkLocalPkgFromInstallConfigNeedInstall(): Promise<boolean> {
    const localPkgs = _.get(this._installConfig, "localPkgLinks", {}) as Record<
      string,
      LocalPkgLink
    >;
    for (const nmDir in localPkgs) {
      const localPkg = localPkgs[nmDir];
      const fullPath = Path.join(this._cwd, localPkg.srcDir);
      if ((await this.getLocalPkgInstall(fullPath)).changed) {
        return true;
      }
      if (await localLinkNeedsRefresh(fullPath, Path.join(this._cwd, nmDir), this._installConfig.time)) {
        return true;
      }
    }

    if (
      await localExportsNeedInstall({
        cwd: this._cwd,
        manifest: this._installConfig.localExports
      })
    ) {
      return true;
    }

    return false;
  }

  setLocalDeps(localsByDepth: LocalDepInfo[][]): void {
    const pathsOnly = localsByDepth.map(locals => {
      return locals.map(x => Path.relative(this._cwd, x.fullPath));
    });
    this._installConfig.localsByDepth = pathsOnly;
  }

  getInstallConfigFile(): string {
    return Path.join(this.getFvDir(FYN_INSTALL_CONFIG_FILE));
  }

  getInstalledLockFile(): string {
    return this.getFvDir(FYN_INSTALLED_LOCK_FILE);
  }

  setLocalPkgLinks(localLinks: Record<string, LocalPkgLink>): void {
    this._installConfig.localPkgLinks = localLinks;
  }

  setLocalExports(manifest: unknown): void {
    this._installConfig.localExports = manifest;
  }

  // save the config to outputDir
  async saveInstallConfig(): Promise<void> {
    const outputDir = this.getOutputDir();
    // a skipped store is still saved, so turning linking back on brings it back.
    // _central is unset when a no-change install exits early, so keep the saved dir.
    const centralDir = ((this._central === undefined
      ? this._installConfig.centralDir
      : (_.get(this, "_central._centralDir") ?? this._skippedCentralDir)) ?? false) as string | false;
    const filename = this.getInstallConfigFile();

    if (!(await Fs.exists(outputDir))) {
      return;
    }

    try {
      const outputConfig: InstallConfig = {
        ...this._installConfig,
        // add 5ms to ensure it's newer than fyn-lock.yaml, which was just saved
        // immediately before this
        time: Date.now() + 5,
        centralDir,
        production: this.production,
        fynlocal: Boolean(this.fynlocal),
        layout: this._options.layout,
        shortPkgDir: this._shortPkgDir,
        hardlink: this.hardlink,
        blockedScripts: this._blockedScripts || this._installConfig.blockedScripts || [],
        pendingScripts: this._pendingScripts || this._installConfig.pendingScripts || []
        // not a good idea to save --run-npm options to install config because
        // future fyn install will automatically run them and would be unexpected.
        // if fynpo bootstrap should run certain npm scripts, user should set those
        // in fynpo config.  and fyn should look into those when detected a fynpo.
        // runNpm: this._runNpm
      };
      await Fs.writeFile(filename, `${JSON.stringify(outputConfig, null, 2)}\n`);
    } catch (err) {
      logger.debug(`saving install config file failed`, err);
    }
  }

  async loadPkgFyn(): Promise<Record<string, unknown> | undefined> {
    this._pkgFyn = await xaa.try(() =>
      fynTil.readJson(Path.resolve(this._cwd, PACKAGE_FYN_JSON))
    );
    return this._pkgFyn;
  }

  async savePkgFyn(pkg?: Record<string, unknown>): Promise<void> {
    pkg = !_.isEmpty(pkg) ? pkg : this._pkgFyn;
    if (!_.isEmpty(pkg)) {
      await xaa.try(() =>
        Fs.writeFile(
          Path.resolve(this._cwd, PACKAGE_FYN_JSON),
          `${JSON.stringify(pkg || this._pkgFyn, null, 2)}\n`
        )
      );
    }
  }

  async loadPkg(_options?: FynOptions): Promise<void> {
    const options = _options || this._options;

    if (options.pkgFile) {
      let pkgFile: string;

      //
      // An explicitly given cwd is an instruction, not a hint, so don't search up from it.
      // Searching up would silently retarget the whole install at an ancestor package and
      // hand that ancestor's directory to lifecycle scripts as INIT_CWD, which is how a
      // package's postinstall came to rewrite an unrelated package's manifest.  See FPM-74.
      //
      const cwdIsExplicit = Boolean(this._cliSource.cwd) && this._cliSource.cwd !== "default";

      // Search upward for package.json
      if (options.pkgFile === "package.json" && !cwdIsExplicit) {
        let foundDir: string | null = null;

        // pathUpEach stops when callback returns true, but doesn't include that path
        // So we need to check and capture the directory ourselves
        pathUpEach(this._cwd, (path: string) => {
          const testPath = Path.join(path, "package.json");
          if (Fs.existsSync(testPath)) {
            foundDir = path;
            return true; // Stop searching
          }
          return false; // Continue searching
        });

        if (foundDir) {
          // Found package.json - use it
          pkgFile = Path.join(foundDir, "package.json");
          // Update cwd to the directory containing package.json
          this._cwd = foundDir;
        } else {
          // Fallback to original behavior if not found
          pkgFile = Path.resolve(this._cwd, options.pkgFile);
        }
      } else {
        // If a custom pkgFile is specified, use it as-is
        pkgFile = Path.resolve(this._cwd, options.pkgFile);
      }

      logger.debug("package.json file", pkgFile);
      this._pkgFile = pkgFile;
      try {
        this._pkg = (await fynTil.readPkgJson(pkgFile, true)) as PackageJson;
      } catch (err) {
        logger.error("failed to read package.json file", pkgFile);
        logger.error((err as Error).message);
        if (cwdIsExplicit) {
          logger.error(
            `cwd was set explicitly by ${this._cliSource.cwd}, so fyn did not search parent directories for a package.json`
          );
        }
        fynTil.exit(err);
      }
      const pkgFyn = await this.loadPkgFyn();
      if (pkgFyn) {
        logger.debug(`found ${PACKAGE_FYN_JSON}`, pkgFyn);
        _.merge(this._pkg, pkgFyn);
      }
    } else {
      this._pkg = options.pkgData as PackageJson;
    }
  }

  savePkg(): void {
    Fs.writeFileSync(this._pkgFile, `${JSON.stringify(this._pkg, null, 2)}\n`);
  }

  get npmConfigEnv(): Record<string, string> {
    if (!this._npmConfigEnv) {
      const options = { ...this._options, cache: this._options.fynDir };
      this._npmConfigEnv = npmConfigEnv(this._pkg, options);
    }

    return this._npmConfigEnv;
  }

  get allrc(): FynOptions {
    return this._options;
  }

  get copy(): string[] {
    return this._options.copy || [];
  }

  get central(): FynCentral | false | undefined {
    return this._central;
  }

  get depLocker(): PkgDepLocker {
    return this._depLocker;
  }

  get cwd(): string {
    return this._cwd;
  }

  get initCwd(): string {
    return this._initCwd;
  }

  get forceCache(): string | false {
    return this._options.forceCache && "force-cache";
  }

  get registry(): string | undefined {
    return this._options.registry;
  }

  // offline will disable all remote retrieving
  get offline(): string | false {
    return this._options.offline && "offline";
  }

  get fynlocal(): boolean | undefined {
    return this._options.fynlocal;
  }

  // lock-only allows skip meta retrieval but still retrieve tgz
  get lockOnly(): string | false {
    return this._options.lockOnly && "lock-only";
  }

  get lockTime(): Date | undefined {
    return this._lockTime;
  }

  get showDeprecated(): string | false {
    return this._options.showDeprecated && "show-deprecated";
  }

  /**
   * The monorepo's `fyn.options` block, when installing inside a fynpo repo.
   * This is the repo-wide baseline for the script policy - one allowlist,
   * reviewed once, instead of a copy in every package.
   *
   * @returns {object} the fynpo `fyn.options`, or an empty object
   */
  get fynpoFynOptions(): Record<string, unknown> {
    return (_.get(this, ["_fynpo", "config", "fyn", "options"]) ||
      {}) as Record<string, unknown>;
  }

  // The effective `fyn.allowScripts` whitelist - maps `name`, `name@spec` or
  // `name@version` to the lifecycle scripts allowed for the package.
  //
  // Scopes merge loosest to tightest: the fynpo repo-wide allowlist, then this
  // package.json, then the CLI. Approvals accumulate; a `false` at any level is
  // final, so a package cannot approve what the monorepo denied.
  get allowScripts(): AllowScriptsMap {
    if (this._allowScripts === undefined && this._pkg) {
      this._allowScripts = mergeAllowScripts(
        this.fynpoFynOptions.allowScripts,
        _.get(this._pkg, ["fyn", "allowScripts"]),
        this._options.allowScripts
      ) as AllowScriptsMap;
    }
    return this._allowScripts || {};
  }

  // `fyn.denyScripts` - the blacklist. Same map shape and key grammar as
  // `allowScripts`, because it answers the same two questions: which versions,
  // which scripts. An entry with no `semver` denies every version; one with no
  // `scripts` denies every install script.
  //
  // Every scope unions, unlike allowScripts' loosest-to-tightest merge: a
  // denial is only ever a tightening, so neither a package nor the CLI can drop
  // what the monorepo denied. That is why `mergeAllowScripts` is reused here -
  // it already refuses to let a later scope overwrite an earlier entry's
  // denial - and why deny needs no second precedence system: the evaluator
  // folds this map before it folds any approval.
  get denyScripts(): AllowScriptsMap {
    if (this._denyScripts === undefined && this._pkg) {
      this._denyScripts = mergeAllowScripts(
        this.fynpoFynOptions.denyScripts,
        _.get(this._pkg, ["fyn", "denyScripts"]),
        this._options.denyScripts
      ) as AllowScriptsMap;
    }
    return this._denyScripts || {};
  }

  // `fyn.allowTopLevelScripts` - opt-in (default off) to trust the lifecycle
  // scripts of packages declared directly in the top-level package.json,
  // without per-package `fyn.allowScripts` entries. `true`/`"*"` allows all
  // lifecycle scripts; an array allows only those script names. Transitive deps
  // stay blocked. Precedence: CLI > package.json > fynpo config.
  get allowTopLevelScripts(): AllowScriptsValue {
    if (this._allowTopLevelScripts === undefined && this._pkg) {
      const values = [
        this._options.allowTopLevelScripts,
        _.get(this._pkg, ["fyn", "allowTopLevelScripts"]),
        this.fynpoFynOptions.allowTopLevelScripts
      ];
      this._allowTopLevelScripts = (values.find(v => v !== undefined) ||
        false) as AllowScriptsValue;
    }
    return this._allowTopLevelScripts || false;
  }

  // `fyn.scriptPolicy` - which trust model gates install scripts:
  //
  //   "source" (default) - a registry or workspace-local package runs its
  //     scripts; a github/git/url package needs an allowlist entry.
  //   "review"           - nothing but workspace-local packages runs without an
  //     allowlist entry (npm 12 parity).
  //   "off"              - nothing runs, allowlist not consulted.
  //
  // The CLI is a one-off and wins outright. Otherwise a package may only
  // tighten the mode the monorepo asked for, never loosen it.
  get scriptPolicy(): string {
    if (this._scriptPolicy === undefined) {
      const cliOpt = this._options.scriptPolicy;
      if (cliOpt) {
        this._scriptPolicy = normalizeScriptPolicy(cliOpt);
      } else if (this._pkg) {
        this._scriptPolicy = strictestScriptPolicy(
          normalizeScriptPolicyIfSet(this.fynpoFynOptions.scriptPolicy),
          normalizeScriptPolicyIfSet(_.get(this._pkg, ["fyn", "scriptPolicy"]))
        );
      }
    }
    return this._scriptPolicy || DEFAULT_SCRIPT_POLICY;
  }

  // `fyn.reviewLocalPackages` - opt in to reviewing workspace-local packages
  // like any other. Off by default: monorepo source is reviewed by the PR that
  // changed it, and an approval step there teaches approving without reading.
  // Tighten-only, so any scope turning it on turns it on.
  get reviewLocalPackages(): boolean {
    if (this._reviewLocalPackages === undefined && this._pkg) {
      this._reviewLocalPackages = Boolean(
        this._options.reviewLocalPackages ||
          _.get(this._pkg, ["fyn", "reviewLocalPackages"]) ||
          this.fynpoFynOptions.reviewLocalPackages
      );
    }
    return Boolean(this._reviewLocalPackages);
  }

  /**
   * The options every lifecycle-script policy evaluation needs, so the two
   * enforcement points (installer and optional-dep probe) cannot drift.
   *
   * @returns {object} options for `evaluateScriptPolicy`
   */
  get scriptPolicyOptions(): {
    mode: string;
    allowTopLevel: AllowScriptsValue;
    reviewLocalPackages: boolean;
    denyScripts: AllowScriptsMap;
  } {
    return {
      mode: this.scriptPolicy,
      allowTopLevel: this.allowTopLevelScripts,
      reviewLocalPackages: this.reviewLocalPackages,
      denyScripts: this.denyScripts
    };
  }

  // `--no-allow-scripts-pin` - when pinning is on (the default, as in npm) the
  // approvals fyn suggests and writes name the reviewed version, so a later
  // release comes back for review.
  get allowScriptsPin(): boolean {
    const opt = this._options.allowScriptsPin;
    return opt === undefined ? true : Boolean(opt);
  }

  /**
   * Forget the merged allowlist so the next read rebuilds it from the config
   * this instance holds. Used after the install-time review prompt writes new
   * approvals - {@link applyAllowScripts} is what puts them in memory to be
   * rebuilt from.
   *
   * @returns {void}
   */
  resetAllowScripts(): void {
    this._allowScripts = undefined;
    this._denyScripts = undefined;
    this._pkg = this._pkg && { ...this._pkg };
  }

  /**
   * Adopt install-script approvals that were just written to a config file.
   *
   * The review prompt writes the approval to disk, but `allowScripts` merges
   * from the config this instance already holds - `_pkg` for a package.json
   * target, the fynpo config for a fynpo.json one - and neither is re-read
   * mid-install. Without this the install that asked re-evaluates against the
   * policy from before the approval, leaves the package blocked, and reports
   * it as unreviewed right after saying it was approved. FPM-125.
   *
   * @param {object} allowScripts the merged allowlist written to the file
   * @param {object} [options] options
   * @param {boolean} [options.fynpo] the approval went to the fynpo.json target
   * @returns {void}
   */
  applyAllowScripts(allowScripts: AllowScriptsMap, { fynpo = false } = {}): void {
    if (fynpo) {
      _.set(this, ["_fynpo", "config", "fyn", "options", "allowScripts"], allowScripts);
    } else if (this._pkg) {
      _.set(this._pkg, ["fyn", "allowScripts"], allowScripts);
    }
    this.resetAllowScripts();
  }

  // `--allow-scripts-pending` - also report which packages would need approval
  // under `"review"`, without changing what this install runs.
  get allowScriptsPending(): boolean {
    return Boolean(this._options.allowScriptsPending);
  }

  /**
   * Record the packages whose install scripts were blocked, and those that
   * would need approval under `"review"`, so they are saved with the install
   * config and `fyn install-scripts ls` can list them without re-resolving the
   * tree.
   *
   * @param {object[]} blocked blocked-scripts records
   * @param {object[]} [pending] would-be-blocked-under-review records
   * @returns {void}
   */
  setBlockedScripts(blocked: BlockedScriptRecord[], pending?: BlockedScriptRecord[]): void {
    this._blockedScripts = blocked || [];
    if (pending !== undefined) {
      this._pendingScripts = pending;
    }
  }

  /**
   * @returns {object[]} packages whose install scripts were blocked - from this
   *   run when there was one, else what the last install recorded
   */
  get blockedScripts(): BlockedScriptRecord[] {
    return this._blockedScripts || this._installConfig.blockedScripts || [];
  }

  /**
   * @returns {object[]} packages that would need approval under `"review"` -
   *   only populated when the install ran with `--allow-scripts-pending`
   */
  get pendingScripts(): BlockedScriptRecord[] {
    return this._pendingScripts || this._installConfig.pendingScripts || [];
  }

  // Security policy: transitive (non-top-level) dependencies must resolve from
  // a published registry. git/github/url-tarball sources and unparseable semver
  // are rejected (hard error). Local (file:/link:/symlink, incl. fynpo
  // siblings) and `npm:` aliases are accepted. Only the top-level package.json
  // may declare non-registry deps.
  //
  // Default ON. Disable explicitly with the CLI flag
  // `--no-enforce-registry-deps` or package.json `fyn.enforceRegistryDeps:false`.
  // Precedence: CLI option (when given) > package.json fyn flag > default (on).
  get enforceRegistryDeps(): boolean {
    // an explicit CLI option always wins (e.g. --no-enforce-registry-deps)
    const cliOpt = this._options.enforceRegistryDeps;
    if (cliOpt !== undefined) {
      return Boolean(cliOpt);
    }
    if (this._enforceRegistryDeps === undefined && this._pkg) {
      const pkgOpt = _.get(this._pkg, ["fyn", "enforceRegistryDeps"]);
      // default on; only an explicit `false` in package.json disables it.
      this._enforceRegistryDeps = pkgOpt === undefined ? true : Boolean(pkgOpt);
    }
    // if package.json not loaded yet, default on
    return this._enforceRegistryDeps === undefined ? true : this._enforceRegistryDeps;
  }

  get refreshOptionals(): boolean | undefined {
    return this._options.refreshOptionals;
  }

  get production(): boolean | undefined {
    return this._options.production;
  }

  /**
   * Whether the central store hardlinks files into node_modules. --no-hardlink or
   * FYN_HARDLINK=false turns it off, and .fyn.json keeps the choice for later installs.
   * Precedence: CLI or rc, then env, then .fyn.json, then on.
   */
  get hardlink(): boolean {
    if (this._options.hardlink !== undefined) {
      return this._options.hardlink !== false;
    }
    if (process.env.FYN_HARDLINK !== undefined) {
      return fynTil.strToBool(process.env.FYN_HARDLINK);
    }
    return this._installConfig.hardlink !== false;
  }

  /** --no-reflink never clones store files into node_modules, so @fynjs/reflink isn't used */
  get reflink(): boolean {
    return this._options.reflink !== false;
  }

  /** --no-copy-fallback fails the install on a store file that can't be cloned or hardlinked */
  get copyFallback(): boolean {
    return this._options.copyFallback !== false;
  }

  get concurrency(): number | undefined {
    return this._options.concurrency;
  }

  get extractConcurrency(): number | undefined {
    return this._options.extractConcurrency;
  }

  get deepResolve(): boolean | undefined {
    return this._options.deepResolve;
  }

  get preferLock(): boolean | undefined {
    return this._options.preferLock;
  }

  get remoteMetaDisabled(): string | false {
    // force-cache only force use cache when it exists but if it's
    // cache miss then we should retrieve from remote
    return this.lockOnly || this.offline || false;
  }

  get remoteTgzDisabled(): string | false {
    // force-cache only force use cache when it exists but if it's
    // cache miss then we should retrieve from remote
    return this.offline || false;
  }

  get pkgSrcMgr(): PkgSrcManager {
    return this._pkgSrcMgr;
  }

  get fynDir(): string {
    return this._options.fynDir;
  }

  get targetDir(): string {
    return this._options.targetDir;
  }

  get alwaysFetchDist(): boolean | undefined {
    return this._options.alwaysFetchDist;
  }

  get fynTmp(): string {
    return Path.join(this.fynDir, "tmp");
  }

  addLocalPkgWithNestedDep(depInfo: unknown): void {
    this.localPkgWithNestedDep.push(depInfo);
  }

  deDupeLocks(): boolean {
    let deDupe = false;

    _.each(this._data!.pkgs, (pkg, pkgName) => {
      const versions = Object.keys(pkg.versions);
      const byMaj = _.groupBy(versions, x => {
        const pts = x.split(".");
        // when major is 0, minor becomes major, ie: 0.x.y => x major
        if (pts[0] === "0") {
          if (pts[1] === "0") {
            return `${pts[0]}.${pts[1]}.${pts[2]}`;
          }
          return `${pts[0]}.${pts[1]}`;
        } else {
          return pts[0];
        }
      });
      const majVersions = Object.keys(byMaj);

      // if all major versions different, then no need to de-dupe anything
      if (majVersions.length === versions.length) {
        return;
      }

      majVersions.forEach(maj => {
        if (byMaj[maj].length > 1) {
          const removed = byMaj[maj].filter(ver => {
            const item = (pkg.versions[ver] as PkgVersionInfo)[DEP_ITEM] as FynDepItemRef | undefined;
            if (item?._resolveByLock || this._npmLockData) {
              deDupe = true;
              this._depLocker.remove(item!, true);
              return true;
            }
            return false;
          });
          if (removed.length > 0) {
            logger.debug("de-dupe locks by removing versions of", pkgName, removed);
          }
          // TODO: by removing all versions, it will update to the latest, which may be newer
          // than the newest version in lock data, so we should keep newest locked and update
          // all removed ones to it
        }
      });
    });

    return deDupe;
  }

  createLocalPkgBuilder(localsByDepth: LocalDepInfo[][]): LocalPkgBuilder {
    if (!this._localPkgBuilder) {
      this._localPkgBuilder = new LocalPkgBuilder({
        fyn: this,
        localsByDepth
      });
      this.setLocalDeps(localsByDepth);
    }

    return this._localPkgBuilder;
  }

  async resolveDependencies(): Promise<void> {
    await this._initialize();

    this._optResolver = new PkgOptResolver({ fyn: this });

    const doResolve = async ({
      shrinkwrap,
      yarnLock,
      buildLocal = true,
      deDuping = false
    }: {
      shrinkwrap?: NpmLockData | null;
      yarnLock?: YarnLockData;
      buildLocal?: boolean;
      deDuping?: boolean;
    }): Promise<void> => {
      this._data = this._options.data || new DepData();
      this._depResolver = new PkgDepResolver(this._pkg, {
        fyn: this,
        data: this._data,
        shrinkwrap,
        yarnLock,
        optResolver: this._optResolver,
        buildLocal,
        deDuping
      });
      this._depResolver.start();
      await this._depResolver.wait();
    };

    await doResolve({
      shrinkwrap: this._npmLockData,
      yarnLock: this._yarnLock,
      buildLocal: this._options.buildLocal
    });

    if (this._npmLockData) {
      this.depLocker.generate(this._data!);
    }

    if (
      (this._yarnLock || this._npmLockData || this.depLocker.pkgDepChanged) &&
      this.deDupeLocks()
    ) {
      logger.info("changed dependencies and duplicate versions detected => de-duping");
      await doResolve({ buildLocal: false, deDuping: true });
    }

    if (this._localCopiesInfo.length > 0) {
      const lines = this._localCopiesInfo.map(
        ({ pkgName, depSec, names }) => `   ${pkgName} ${depSec}: ${names}`
      );
      logger.info(
        `Following package and their dependencies using local copies from monorepo:\n${lines.join("\n")}`
      );
    }

    if (this._staleLockEntries.length > 0) {
      logger.verbose(
        `lockfile stale for following entries - refreshing:\n   ${this._staleLockEntries.join(", ")}`
      );
    }

    if (this._skipBuildLocalPaths.length > 0) {
      const lines = this._skipBuildLocalPaths.map(x => `   ${x}`);
      logger.info(
        `installing fynpo top level modules - skip build local for packages at:\n${lines.join("\n")}`
      );
    }
  }

  async fetchPackages(data?: DepData): Promise<unknown> {
    await this._initialize();
    this._distFetcher!.start(data || this._data || this._depResolver!._data);
    return await this._distFetcher!.wait();
  }

  /**
   * Create a lock in FV dir during install, to prevent multiple install
   * being run at the same time.
   *
   * This would just cause second installs to fail instead of causing random
   * weird issues.
   *
   * - Rare but could occur if fyn is used for monorepo and user has script
   *   that run concurrent installs
   *
   * @returns if lock was acquired
   */
  async createInstallLock(): Promise<boolean> {
    await this.createDir(this.getFvDir());
    const fname = this.getFvDir(".installing.lock");
    // take over a lock left by an install that died, without waiting out its stale time
    if (await installLockOwnerGone(fname)) {
      logger.debug(`taking over ${fname}, its install process is gone`);
      await Fs.unlink(fname).catch(() => undefined);
    }
    await createLock(fname, {
      wait: 3000,
      // consider 30 minutes lockfile stale
      stale: 30 * 60 * 1000
    });
    // the owner, so a later install can tell a lock left by a process that died
    await Fs.writeFile(fname, JSON.stringify({ pid: process.pid, host: Os.hostname() }));
    return true;
  }

  /**
   * Remove lock during install
   *
   * @returns none
   */
  async removeInstallLock(): Promise<void> {
    const fname = this.getFvDir(".installing.lock");
    return await unlock(fname);
  }

  /**
   * Get the directory where a package should be installed/extracted into
   *
   * @param name - name of the package
   * @param version - version of the package
   * @param pkg - pkg data
   *
   * @returns dir for package
   */
  getInstalledPkgDir(name = "", version = "", pkg?: PkgVersionInfo): string {
    // in normal layout, promoted package should go to top node_modules dir directly
    if (this.isNormalLayout && pkg && pkg.promoted) {
      return Path.join(this.getOutputDir(), name);
    }

    // each package's real path ends in node_modules/<name> so tools (turbopack,
    // webpack, etc) that use the node_modules/<name> suffix as a package
    // boundary marker can identify the package root.
    // short form (.../<version>/<name>) is preserved for legacy installs and
    // can be opted into for new installs via FYN_SHORT_PKG_DIR=1.
    if (version) {
      if (this._shortPkgDir) {
        return Path.join(this.getOutputDir(), FV_DIR, "_", name, version, name);
      }
      return Path.join(this.getOutputDir(), FV_DIR, "_", name, version, "node_modules", name);
    }

    return Path.join(this.getOutputDir(), FV_DIR, "_", name);
  }

  getFvDir(x?: string): string {
    return Path.join(this._cwd, this._options.targetDir, FV_DIR, x || "");
  }

  getOutputDir(x?: string): string {
    return Path.join(this._cwd, this._options.targetDir, x || "");
  }

  getExtraDir(x?: string): string {
    return Path.join(this._cwd, this._options.targetDir, ".extra", x || "");
  }

  clearPkgOutDir(dir: string): Promise<void> {
    return Fs.readdir(dir).each((f: string) => Fs.$.rimraf(Path.join(dir, f)));
  }

  /**
   * Scan FV_DIR for modules saved in the ${name}/${version} format
   * @returns pkgs under fv dir with their versions
   */
  async loadFvVersions(): Promise<Record<string, string[]>> {
    const fvVersions: Record<string, string[]> = {};
    // get dir where all packages are extracted to
    const pkgStoreDir = this.getFvDir("_");
    try {
      for (const pkgName of await Fs.readdir(pkgStoreDir)) {
        if (pkgName === "node_modules" || pkgName.startsWith(".")) {
          continue; //
        }

        const readVersionsOfPkg = async (name: string): Promise<void> => {
          if (!fvVersions[name]) {
            fvVersions[name] = [];
          }

          for (const version of await Fs.readdir(Path.join(pkgStoreDir, name))) {
            fvVersions[name].push(version);
          }
        };

        if (pkgName.startsWith("@")) {
          // handle scoped package names
          for (const name2 of await Fs.readdir(Path.join(pkgStoreDir, pkgName))) {
            const pkgName2 = `${pkgName}/${name2}`;
            await readVersionsOfPkg(pkgName2);
          }
        } else {
          await readVersionsOfPkg(pkgName);
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        logger.error("loadFvVersions failed", err);
      }
    }

    return fvVersions;
  }

  async createPkgOutDir(dir: string, keep?: boolean): Promise<void> {
    try {
      const r = await Fs.$.mkdirp(dir);
      // fs.mkdirSync(recursive) returns the first created dir path, or undefined
      // when the dir already existed (it never returns null). An existing dir
      // means a reinstall, so clear it to prepare for installing the package.
      if (r === undefined && !keep && dir !== this.getOutputDir()) {
        await this.clearPkgOutDir(dir);
      }
    } catch (err) {
      // mkdirp fails with EEXIST if file exist and is not a directory
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        // remove it and create as a directory
        await Fs.$.rimraf(dir);
        await Fs.$.mkdirp(dir);
      } else {
        throw err;
      }
    }
  }

  async createDir(dir: string): Promise<void> {
    try {
      await Fs.$.mkdirp(dir);
    } catch (err) {
      // mkdirp fails with EEXIST if file exist and is not a directory
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        // remove it and create as a directory
        await Fs.$.rimraf(dir);
        await Fs.$.mkdirp(dir);
      } else {
        throw err;
      }
    }
  }

  // fyn's directory to store all local package linking file
  get linkDir(): string {
    return Path.join(this._options.fynDir, "links");
  }

  async readJson<T = Record<string, unknown>>(file: string, fallback?: T): Promise<T> {
    try {
      return JSON.parse(await Fs.readFile(file, "utf8")) as T;
    } catch (e) {
      return (fallback !== undefined ? fallback : {}) as T;
    }
  }

  async moveToFv(dir: string, pkg: PkgVersionInfo, pkgJson: InstalledPkgJson): Promise<void> {
    const toDir = this.getInstalledPkgDir(pkgJson.name, pkgJson.version);

    try {
      await Fs.access(toDir);
      // a copy already exist in FV dir, so remove it
      logger.warn(
        `Removing ${dir} because its version ${pkgJson.version} is different from ${pkg.version}`
      );
      await Fs.$.rimraf(dir);
    } catch (err) {
      logger.debug(`Moving ${dir} to ${toDir} to replace with version ${pkg.version}`);
      await Fs.$.mkdirp(Path.dirname(toDir));
      await Fs.rename(dir, toDir);
    }
  }

  async unlinkLocalPackage(dir: string, reason: string): Promise<void> {
    logger.warn(`Removing ${dir} because it's ${reason}`);
    return await Fs.$.rimraf(dir);
  }

  //
  // A pkg that's to be extracted must:
  //
  // - not have its target dir exist
  // - if exist then must be a dir and have a package.json
  //   with the right name and version
  //
  // If dir exist with proper package.json, then returns it,
  // else returns undefined.
  //
  async ensureProperPkgDir(pkg: PkgVersionInfo, dir?: string): Promise<InstalledPkgJson | null> {
    const fullOutDir = dir || this.getInstalledPkgDir(pkg.name, pkg.version, pkg);

    let ostat: Awaited<ReturnType<typeof Fs.lstat>>;

    try {
      ostat = await Fs.lstat(fullOutDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      return null;
    }

    if (ostat.isSymbolicLink()) {
      await this.unlinkLocalPackage(fullOutDir, "a symlink");
    } else if (!ostat.isDirectory()) {
      await this.unlinkLocalPackage(fullOutDir, "not a directory");
    } else {
      try {
        const pkgJson = await this.loadJsonForPkg(pkg, fullOutDir);
        if (!pkgJson._invalid) {
          return pkgJson;
        }
        await this.moveToFv(fullOutDir, pkg, pkgJson);
      } catch (err) {
        logger.warn(`ensureProperPkgdir:`, err);
      }
    }

    return null;
  }

  /** @param placed - package.json as an fs worker placed it, so it isn't read back */
  async loadJsonForPkg(pkg: PkgVersionInfo, dir?: string, placed?: PlacedPkgJson): Promise<InstalledPkgJson> {
    const fullOutDir = dir || this.getInstalledPkgDir(pkg.name, pkg.version, pkg);
    const json = (await fynTil.readPkgJson(fullOutDir, true, false, placed?.str)) as InstalledPkgJson;

    const pkgId = `${pkg.name}@${pkg.version}`;
    const id = `${json.name}@${json.version}`;
    if (json.version !== pkg.version) {
      const cleanVersion = semver.valid(json.version) || semverUtil.clean(json.version);

      if (cleanVersion !== json.version) {
        assert(
          semver.valid(cleanVersion),
          `Pkg ${id} version is not valid semver and fyn was unable to fix it.`
        );
        json._origVersion = json.version;
        json.version = cleanVersion!;
      }
    }

    if (pkg._hasShrinkwrap) json._hasShrinkwrap = true;

    // An _id fyn wrote (it writes _fyn with it) must match in full: its version tells a local
    // link (-fynlocal_h) from the registry copy. An _id that came in the tarball can be stale
    // (dom-helpers 5.2.1 ships "dom-helpers@5.2.0"), so only its name has to match, and the
    // version check below decides the version.
    const idMatches =
      !json._id ||
      (json._fyn ? json._id === pkgId : json._id.slice(0, json._id.lastIndexOf("@")) === pkg.name);
    if (!idMatches) {
      logger.debug(`readPkgJson - json._id ${json._id} not matched pkg ${pkgId}`);
      json._invalid = true;
      return json;
    }

    //
    // The directory has to hold the version being asked for, and `_id` cannot establish
    // that: pkg-installer writes it from the version fyn believed it was installing, and
    // `pkgId` is built from that same belief, so the two always agree. A directory left
    // holding a different version therefore passed as a match, its content became this
    // package's json, and its dependency ranges became a lock entry's - recorded under
    // the version key fyn asked for. That is what makes a lock report its own entries as
    // "not satisfiable within the lock" on the next run.
    //
    // The version is the thing to compare, because it comes from the package rather than
    // from fyn. `semverUtil.equal` is fynlocal-aware, since a linked package's version
    // carries a `-fynlocal_h` tag that the directory on disk does not. The name is
    // deliberately not compared: an aliased install (`npm:pkg-alias`) legitimately has a
    // different one.
    //
    if (!semverUtil.equal(json.version, pkg.version)) {
      logger.debug(`readPkgJson - ${id} in ${fullOutDir} does not match ${pkgId}`);
      json._invalid = true;
      return json;
    }

    pkg.dir = json[PACKAGE_RAW_INFO]!.dir;
    pkg.str = json[PACKAGE_RAW_INFO]!.str;

    const hasGyp =
      placed?.gyp ??
      (await Fs.lstat(Path.join(fullOutDir, "binding.gyp")).then(
        () => true,
        () => false
      ));
    if (hasGyp) {
      json.gypfile = true;
      const scr = json.scripts;
      if (_.isEmpty(scr) || (!scr!.install && !scr!.postinstall && !(scr as Record<string, string>).postInstall)) {
        _.set(json, "scripts.install", "node-gyp rebuild");
      }
    }

    pkg.json = json;

    return json;
  }

  async createSubNodeModulesDir(dir: string): Promise<string> {
    const nmDir = Path.join(dir, "node_modules");

    if (!(await Fs.exists(nmDir))) {
      await Fs.$.mkdirp(nmDir);
    }

    return nmDir;
  }
}

export default Fyn;
export type {
  FynOptions,
  FynConstructorOptions,
  PackageJson,
  InstallConfig,
  LocalPkgLink,
  FynpoData,
  FynpoConfig,
  CliSource,
  LocalDepInfo,
  LocalPkgInstallResult
};
