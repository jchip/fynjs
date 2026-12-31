//
// Manages all sources that package data could come from.
// - local cache
// - git repo
// - local dir
// - npm registry
//


import Promise from "aveazul";
import { loadCacache, refreshCacheEntry, getCacheInfoWithRefreshTime, getContentPath } from "./cacache-util";
import { touchEntry } from "./prune-cache";
import {
  parseTrimmed,
  readTrimmedPackument,
  touchTrimmedPackument,
  trimmedPackumentFile,
  writeTrimmedPackument,
  type PackumentValidators
} from "./util/trimmed-packument";
import { getFsWorkerPool } from "./util/fs-worker-pool";
import { registryGet, pickRegistryOpts, fetchPackument, type RegistryOpts } from "./util/registry-get";
import type { TarSource } from "./util/fs-worker";
import ssri from "ssri";
import os from "os";
import type Pacote from "pacote";
import * as _ from "lodash-es";
import chalk from "chalk";
import { PassThrough, Readable } from "stream";
import Fs from "./util/file-ops";
import logger from "./logger";
import fs from "fs";
import Path from "path";
import PromiseQueue from "./util/promise-queue";
import Inflight from "./util/inflight";
import logFormat from "./util/log-format";
import * as semverUtil from "./util/semver";
import longPending from "./long-pending";
import { LOCAL_VERSION_MAPS, DEP_ITEM, getPackageRawInfo } from "./types";
import { LONG_WAIT_META, FETCH_META, FETCH_PACKAGE } from "./log-items";
import PkgPreper from "pkg-preper";
import { VisualExec } from "visual-exec";
import fyntil from "./util/fyntil";
import type { PkgJsonData } from "./util/fyntil";
import { MARK_URL_SPEC } from "./constants";
import type { CentralStoreJob } from "./pkg-dist-extractor";
import { AggregateError } from "@jchip/error";
import { prePackObj } from "publish-util";
import { PackageRef } from "@fynpo/base";
import type Arborist from "@npmcli/arborist";
// Import the module object (not a named binding) so execFileSync is resolved at
// call time — tests stub childProcess.execFileSync on the CJS module object.
import childProcess from "child_process";
import { fynFetch, drain } from "@fynjs/fetch";
import type {
  NativePromise,
  PackageRawInfoSymbols,
  FynpoPackage,
  PkgVersionInfo,
  PackageVersionMeta
} from "./types";
import type { DepItem } from "./dep-item";
// type-only, so it adds no module cycle: `FynpoData` is declared next to `Fyn` because it
// carries the whole fynpo.json config shape
import type { FynpoData } from "./fyn";
import type { Inflight as InflightType, ItemQueue, WatchData } from "item-queue";

// pacote and the network stack under it load on first use, so an install that finds nothing
// changed never evaluates them.
let pacoteLoad: Promise<typeof Pacote> | undefined;
const loadPacote = (): Promise<typeof Pacote> =>
  (pacoteLoad ??= Promise.resolve(import("pacote")).then(m => m.default));


/** Options for PkgSrcManager constructor */
interface PkgSrcManagerOptions {
  registry?: string;
  fynCacheDir?: string;
  fyn: FynForSrcManager;
  email?: string;
  "always-auth"?: boolean;
  username?: string;
  password?: string;
  [key: string]: unknown;
}

/** Fyn instance interface for the package source manager */
interface FynForSrcManager {
  concurrency: number;
  cwd?: string;
  _options: {
    refreshMeta?: boolean;
    metaMemoize?: string;
  };
  _fynpo?: FynpoData;
  isFynpo: boolean;
  forceCache: boolean | string;
  remoteMetaDisabled: boolean | string;
  remoteTgzDisabled: boolean | string;
  /** resolve as of this time, which needs full packuments for their `time` */
  lockTime?: Date;
  /** `false` when the central store is off - reads of it guard on that first */
  central?: FynCentralInstance | false;
  copy: string[];
}

/**
 * FynCentral instance interface
 *
 * NativePromise throughout: `Promise` in this module is aveazul's (FPO-41), while
 * `FynCentral`'s methods are plain `async` and return the global one.
 */
interface FynCentralInstance {
  allow(integrity: string): NativePromise<boolean>;
  has(integrity: string): NativePromise<boolean>;
  validate(integrity: string): NativePromise<boolean>;
  getContentPath(integrity: string): NativePromise<string>;
  delete(integrity: string): NativePromise<void>;
  storeTarStream(
    tarId: string,
    integrity: string,
    tarStream: () => NativePromise<Readable>,
    deferIfBusy?: boolean,
    tarSource?: () => NativePromise<TarSource | undefined>
  ): NativePromise<boolean>;
}

/** Fetch item representing a dependency to fetch */
interface FetchItem {
  name: string;
  resolutionName?: string;
  semver: string;
  semverPath?: string;
  localType?: string;
  urlType?: string;
  fullPath?: string;
  parent?: FetchItem & { localType?: string; fullPath?: string };
  [DEP_ITEM]?: DepItem;
}

/**
 * A pacote/registry manifest, or a raw on-disk package.json read via `readPkgJson`,
 * augmented with fyn's own pack/publish-time tracking fields. This is the
 * publish/pack-tooling domain, distinct from the resolve pipeline's
 * `PkgVersionInfo`/`PackageVersionMeta` - kept as its own type rather than merged.
 */
interface PkgManifestData extends Partial<PackageVersionMeta>, PackageRawInfoSymbols {
  name: string;
  version: string;
  _resolved?: string;
  _integrity?: string;
  _shasum?: string;
  _id?: string;
  _shrinkwrap?: Record<string, unknown>;
  [DEP_ITEM]?: DepItem;
  [key: string]: unknown;
}

/** npm packument (package document) */
interface Packument {
  name: string;
  versions: Record<string, PkgManifestData>;
  "dist-tags": Record<string, string>;
  readme?: string;
  _contentLength?: number;
  _cached?: boolean;
  urlVersions?: Record<string, PkgManifestData>;
  [key: string]: unknown;
}

/** Local package meta */
interface LocalMeta {
  local: string;
  localId: string;
  name: string;
  json: PackageVersionMeta;
  jsonStr: string;
  versions: Record<string, PackageVersionMeta>;
  "dist-tags": Record<string, string>;
  [LOCAL_VERSION_MAPS]: Record<string, string>;
}

/** Deferred promise interface */
interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

/** A cached packument, and what the registry needs to revalidate it */
interface CachedPackument extends PackumentValidators {
  packument: Packument;
  /** fyn's trimmed copy, rather than a full one an older fyn left in cacache */
  trimmed: boolean;
}

/** Queue item for meta fetching */
interface MetaQueueItem {
  type: "meta";
  cacheKey: string;
  item: FetchItem;
  packumentUrl: string;
  defer: Deferred<Packument>;
  cached?: CachedPackument;
}

/** Meta fetch statistics */
interface MetaStat {
  wait: number;
  inTx: number;
  done: number;
}

/** Registry data mapping */
interface RegistryData {
  registry?: string;
  [key: string]: string | undefined;
}

/** Pacote options */
interface PacoteOptions {
  cache: string;
  email?: string;
  alwaysAuth?: boolean;
  username?: string;
  password?: string;
  Arborist?: typeof Arborist;
  [key: string]: unknown;
}

/** a tarball stream, a central store integrity, or a package for the extractor to store first */
type FetchedTarball = Readable | string | CentralStoreJob;

/** Tarball fetch result */
interface TarballFetchResult {
  then: <TResult1 = FetchedTarball, TResult2 = never>(
    onfulfilled?: ((value: FetchedTarball) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ) => Promise<TResult1 | TResult2>;
  catch: <TResult = never>(
    onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null
  ) => Promise<FetchedTarball | TResult>;
  tap: (f: (x: FetchedTarball) => void) => Promise<FetchedTarball>;
  promise: Promise<FetchedTarball>;
  startTime: number;
}

/** Cache info with refresh time */
interface CacheInfoWithRefreshTime {
  metadata?: PkgManifestData;
  integrity?: string;
  refreshTime?: number;
}

/** Publish util config */
interface PublishUtilConfig {
  fynIgnore?: boolean;
  silent?: boolean;
  [key: string]: unknown;
}

/** A local package's package.json, as read by `readPkgJson` */
type LocalPkgJson = PkgJsonData & { publishUtil?: PublishUtilConfig };

const { readPkgJson, missPipe } = fyntil;

const WATCH_TIME = 5000;

// consider meta cache stale after this much time (24 hours)
// This is a fallback - git ls-remote checks for new commits more frequently
const META_CACHE_STALE_TIME = 24 * 60 * 60 * 1000;

// Git refs/committishes are letters, digits and  . _ / - ~ ^  — never shell metacharacters
// and never a leading '-' (which git treats as an option). Reject anything else so a
// dependency spec like "x": "github:a/b#;cmd" can't reach a shell.
const SAFE_GIT_TOKEN = /^[A-Za-z0-9._/~^-]+$/;
function isSafeGitToken(s: unknown): s is string {
  return (
    typeof s === "string" &&
    s.length > 0 &&
    s.length < 256 &&
    SAFE_GIT_TOKEN.test(s) &&
    !s.startsWith("-")
  );
}

// A git dep spec is "pinned" when its committish (the part after '#', or the
// whole spec if there's no '#') is a raw 40-char commit sha. Such a commit is
// immutable, so it must NOT take the ls-remote "has new commits?" path -- that
// path returns nothing for a raw sha and then assumes new commits, defeating
// the prepared-tarball cache on every install.
function isPinnedGitCommit(semver: string | undefined): boolean {
  if (!semver) return false;
  const committish = semver.includes("#") ? semver.split("#")[1] : semver;
  return /^[a-f0-9]{40}$/.test(committish);
}

// Helper to check if git repo has new commits using fast git ls-remote or git rev-parse
async function checkGitRepoHasNewCommits(
  gitUrl: string,
  ref: string | undefined,
  cachedCommitHash: string | null
): NativePromise<boolean | null> {
  if (!cachedCommitHash) return true; // No cache, assume new commits

  try {
    // Handle file:// URLs for local git repos - use git rev-parse instead of ls-remote
    let actualGitUrl = gitUrl;
    let isLocalRepo = false;
    let localRepoPath = null;

    if (gitUrl.startsWith("file://")) {
      // Extract the local path from file:// URL
      isLocalRepo = true;
      localRepoPath = gitUrl.replace(/^file:\/\//, "").replace(/^\/+/, "/");
      if (process.platform === "win32" && localRepoPath.startsWith("/")) {
        // Windows: file:///C:/path -> C:/path
        localRepoPath = localRepoPath.substring(1);
      }
    } else if (!gitUrl.includes("://")) {
      // For local paths without file:// prefix, treat as local
      isLocalRepo = true;
      localRepoPath = Path.resolve(gitUrl);
    }

    if (isLocalRepo && localRepoPath) {
      // For local repos, use git rev-parse to get the current HEAD commit
      // This is more reliable than ls-remote for local repos
      const safeRef = ref || "HEAD";
      if (!isSafeGitToken(safeRef)) {
        logger.debug(`refusing potentially unsafe git ref: ${safeRef}`);
        return null;
      }
      const output = childProcess.execFileSync("git", ["rev-parse", safeRef], {
        cwd: localRepoPath,
        stdio: "pipe",
        encoding: "utf8",
        timeout: 10000 // 10 second timeout
      });

      const latestCommit = output.trim();
      if (!latestCommit.match(/^[a-f0-9]{40}$/)) {
        logger.debug(`git rev-parse returned invalid commit hash: ${latestCommit}`);
        return null; // Can't determine
      }

      return latestCommit !== cachedCommitHash;
    } else {
      // For remote repos, use git ls-remote
      // Normalize git URL format
      if (gitUrl.startsWith("github:")) {
        actualGitUrl = `https://github.com/${gitUrl.replace("github:", "")}.git`;
      } else if (gitUrl.startsWith("git+")) {
        actualGitUrl = gitUrl.replace(/^git\+/, "");
      } else if (!gitUrl.includes("://")) {
        actualGitUrl = `https://github.com/${gitUrl}.git`;
      } else {
        actualGitUrl = gitUrl;
      }

      // Use git ls-remote to get the latest commit for the ref without cloning
      const safeRef = ref || "HEAD";
      if (!isSafeGitToken(safeRef) || actualGitUrl.startsWith("-")) {
        logger.debug(`refusing potentially unsafe git url/ref: ${actualGitUrl}#${safeRef}`);
        return null;
      }
      const output = childProcess.execFileSync("git", ["ls-remote", actualGitUrl, safeRef], {
        stdio: "pipe",
        encoding: "utf8",
        timeout: 10000 // 10 second timeout
      });

      const match = output.match(/^([a-f0-9]{40})\s+/m);
      if (!match) return true; // Can't determine, assume new commits

      const latestCommit = match[1];
      return latestCommit !== cachedCommitHash;
    }
  } catch (err) {
    // If check fails, fall back to time-based staleness check
    logger.debug(`git commit check failed for ${gitUrl}#${ref}: ${err.message}`);
    return null; // Indicates we couldn't check
  }
}

class PkgSrcManager {
  // exposed for tests and CJS-style consumers that read these off the class
  static META_CACHE_STALE_TIME = META_CACHE_STALE_TIME;
  static isPinnedGitCommit = isPinnedGitCommit;

  private _options: PkgSrcManagerOptions;
  private _meta: Record<string, Packument>;
  private _cacheDir: string;
  private _inflights: { meta: InflightType<Promise<Packument>> };
  private _fyn: FynForSrcManager;
  private _localMeta: Record<string, { byPath: Record<string, LocalMeta>; byVersion: Record<string, LocalMeta> }>;
  private _netQ: ItemQueue<MetaQueueItem>;
  private _pacoteOpts: PacoteOptions;
  private _regData: RegistryData;
  private _metaStat: MetaStat;
  /** trimmed packument copies, see util/trimmed-packument */
  private _packumentDir: string;
  private _lastMetaStatus: string;
  private _registryOpts?: RegistryOpts;
  private _fetching?: string[];
  private _fetchingMsg?: string;

  constructor(options: PkgSrcManagerOptions) {
    this._options = _.defaults({}, options, {
      registry: "",
      fynCacheDir: ""
    });
    this._meta = {};
    this._cacheDir = this._options.fynCacheDir!;
    fs.mkdirSync(this._cacheDir, { recursive: true });
    // cacache's own cleanup only touches its content-*, index-* and tmp dirs, so this is safe here
    this._packumentDir = Path.join(this._cacheDir, "fyn-packuments");
    this._inflights = {
      meta: new Inflight()
    };
    this._fyn = options.fyn;

    this._localMeta = {};
    this._netQ = new PromiseQueue({
      concurrency: this._fyn.concurrency,
      stopOnError: true,
      processItem: (x: MetaQueueItem) => this.processItem(x),
      watchTime: WATCH_TIME
    });

    this._netQ.on("fail", (data: unknown) => logger.error(data));
    this._netQ.on("watch", (items: WatchData<MetaQueueItem>) => {
      longPending.onWatch(items, {
        name: LONG_WAIT_META,
        filter: (x: { item: MetaQueueItem }) => x.item.type === "meta",
        makeId: (x: MetaQueueItem) => logFormat.pkgId(x.item),
        _save: false
      });
    });

    const registryData = _.pickBy(
      this._options,
      (v, key) => key === "registry" || key.endsWith(":registry")
    ) as RegistryData;

    const authTokens = _.pickBy(this._options, (v, key) => key.endsWith(":_authToken"));

    logger.debug("pkg src manager registry", JSON.stringify(registryData));

    this._pacoteOpts = Object.assign(
      {
        cache: this._cacheDir,
        email: this._options.email,
        alwaysAuth: this._options["always-auth"],
        username: this._options.username,
        password: this._options.password,
        // Without this, npm-registry-fetch caps sockets at its own default of 12, so
        // raising `concurrency` only lengthens the queue in front of the same 12.
        maxSockets: this._fyn.concurrency
      },
      authTokens,
      registryData
    ) as PacoteOptions;

    this._regData = registryData;
    this.normalizeRegUrlSlash();

    this._metaStat = {
      wait: 0,
      inTx: 0,
      done: 0
    };
    this._lastMetaStatus = "waiting...";
  }

  normalizeRegUrlSlash(): void {
    _.each(this._regData, (v, k) => {
      this._regData[k] = v!.endsWith("/") ? v : `${v}/`;
    });
  }

  getRegistryUrl(pkgName: string): string | undefined {
    let regUrl = this._regData.registry;
    if (pkgName.startsWith("@")) {
      const scope = pkgName.split("/")[0];
      const k = `${scope}:registry`;
      if (this._regData[k]) {
        regUrl = this._regData[k];
      }
    }

    return regUrl;
  }

  makePackumentUrl(pkgName: string): string {
    const escapedName = pkgName.replace("/", "%2f");
    const regUrl = this.getRegistryUrl(pkgName);
    return `${regUrl}${escapedName}`;
  }

  processItem(x: MetaQueueItem): Promise<void> | undefined {
    if (x.type === "meta") {
      return this.netRetrieveMeta(x);
    }
    return undefined;
  }

  makePkgCacheDir(pkgName: string): string {
    const pkgCacheDir = Path.join(this._cacheDir, pkgName);
    fs.mkdirSync(pkgCacheDir, { recursive: true });
    return pkgCacheDir;
  }

  getSemverAsFilepath(semver: string): string | false {
    if (semver.startsWith("file:")) {
      return semver.substring(5);
    } else if (semver.startsWith("/") || semver.startsWith("./") || semver.startsWith("../")) {
      return semver;
    } else if (semver.startsWith("~/")) {
      return Path.join(os.homedir(), semver.substring(1));
    }
    return false;
  }

  getLocalPackageMeta(item: FetchItem, resolved: string): LocalMeta | undefined {
    return _.get(this._localMeta, [item.name, "byVersion", resolved]);
  }

  getAllLocalMetaOfPackage(name: string): Record<string, LocalMeta> | undefined {
    return _.get(this._localMeta, [name, "byVersion"]);
  }

  getPacoteOpts(extra?: Record<string, unknown>): PacoteOptions {
    return Object.assign({}, extra, this._pacoteOpts);
  }

  /**
   * pacote v21+ needs Arborist to prepare git and dir deps. Load it on first use, so installs
   * without such deps skip evaluating it.
   */
  _loadArborist(): Promise<void> {
    if (this._pacoteOpts.Arborist) return Promise.resolve();
    return Promise.resolve(import("@npmcli/arborist")).then(m => {
      this._pacoteOpts.Arborist = m.default;
    });
  }

  getPublishUtil(json: LocalPkgJson, fullPath: string): PublishUtilConfig | undefined {
    let config: PublishUtilConfig | undefined;
    let pkgInfo: FynpoPackage | undefined;
    let configFromFynpo: PublishUtilConfig | undefined;

    if (this._fyn.isFynpo && (pkgInfo = this._fyn._fynpo!.graph!.getPackageAtDir(fullPath))) {
      const fynpoPublishUtil = _.get(this._fyn, "_fynpo.config.publishUtil", {}) as Record<string, PublishUtilConfig>;

      for (const ref in fynpoPublishUtil) {
        const pkgRef = new PackageRef(ref);
        if (pkgRef.match(pkgInfo)) {
          configFromFynpo = fynpoPublishUtil[ref];
          break;
        }
      }
    }

    if (
      json.publishUtil ||
      _.get(json, ["dependencies", "publish-util"]) ||
      _.get(json, ["devDependencies", "publish-util"])
    ) {
      config = json.publishUtil as PublishUtilConfig | undefined;
    }

    return configFromFynpo || config;
  }

  fetchLocalItem(item: FetchItem): false | NativePromise<LocalMeta> {
    const localPath = item.semverPath;

    if (!localPath) {
      return false;
    }

    let fullPath: string;

    if (!Path.isAbsolute(localPath)) {
      const parent = item.parent;
      if (parent?.localType) {
        fullPath = Path.join(parent.fullPath!, localPath);
      } else {
        const baseDir = this._fyn.cwd || process.cwd();
        logger.debug("fetchLocalItem resolving", localPath, "relative to", baseDir);
        fullPath = Path.resolve(baseDir, localPath);
      }
    } else {
      fullPath = localPath;
    }

    item.fullPath = fullPath;

    logger.debug("fetchLocalItem localPath", localPath, "fullPath", fullPath, "cwd", this._fyn.cwd);

    const existLocalMeta = _.get(this._localMeta, [item.name, "byPath", fullPath]) as LocalMeta | undefined;

    if (existLocalMeta) {
      existLocalMeta[LOCAL_VERSION_MAPS][item.semver] = existLocalMeta.localId;
      return Promise.resolve(existLocalMeta);
    }

    return readPkgJson(fullPath, true, true).then((json: LocalPkgJson) => {
      const publishUtilConfig = this.getPublishUtil(json, fullPath);
      if (publishUtilConfig && !publishUtilConfig.fynIgnore) {
        logger.debug(
          `processing local package.json at ${fullPath} with https://www.npmjs.com/package/publish-util prePackObj`
        );
        prePackObj(json, { ...publishUtilConfig, silent: true });
      }

      const version = semverUtil.localify(json.version, item.localType!);
      const name = item.name || json.name;
      json.dist = {
        localPath,
        fullPath
      };
      const localMeta: LocalMeta = {
        local: item.localType!,
        localId: version,
        name,
        json,
        jsonStr: getPackageRawInfo(json)!.str,
        versions: {
          [version]: json
        },
        "dist-tags": {
          latest: version
        },
        [LOCAL_VERSION_MAPS]: {
          [item.semver]: version
        }
      };

      logger.debug(
        "return local meta for",
        item.name,
        item.semver,
        "at",
        fullPath,
        "local version",
        version
      );

      _.set(this._localMeta, [name, "byPath", fullPath], localMeta);
      _.set(this._localMeta, [name, "byVersion", version], localMeta);

      return localMeta;
    });
  }

  updateFetchMetaStatus(_render?: boolean): void {
    const { wait, inTx, done } = this._metaStat;
    const statStr = `(${chalk.red(wait)}⇨ ${chalk.yellow(inTx)}⇨ ${chalk.green(done)})`;
    logger.updateItem(FETCH_META, {
      msg: `${statStr} ${this._lastMetaStatus}`,
      _render,
      _save: _render
    });
  }

  netRetrieveMeta(qItem: MetaQueueItem): Promise<void> {
    const pkgName = qItem.item.resolutionName || qItem.item.name;

    const startTime = Date.now();

    const updateItem = (status?: string | number): void => {
      if (status !== undefined) {
        const statusStr = chalk.cyan(`${status}`);
        const time = logFormat.time(Date.now() - startTime);
        const dispName = chalk.red.bgGreen(pkgName);
        this._lastMetaStatus = `${statusStr} ${time} ${dispName}`;
        this.updateFetchMetaStatus();
      }
    };

    // The response stays gzipped on the main thread. An fs worker unzips, parses, and trims
    // it, and writes the trimmed copy, which is the only copy fyn keeps.
    const registryRequest = async (): NativePromise<Packument> => {
      logger.debug(`fetch packument ${qItem.packumentUrl}`);
      const { cached } = qItem;
      const file = trimmedPackumentFile(this._packumentDir, qItem.packumentUrl);
      try {
        const job = {
          url: qItem.packumentUrl,
          file,
          etag: cached?.etag,
          lastModified: cached?.lastModified,
          // abbreviated, unless lock time needs `time`, or the cached copy to revalidate is full
          full: Boolean(this._fyn.lockTime) || Boolean(cached && !cached.corgi)
        };
        // an fs worker decodes, trims, and writes it, so the main thread only parses the trimmed JSON
        const pool = getFsWorkerPool();
        const res = await fetchPackument(
          job,
          (url, headers) => this.registryGet(url, headers),
          pool ? saveJob => pool.run("savePackument", saveJob) : undefined
        );
        if (res.status === 304) {
          if (cached.trimmed) {
            touchTrimmedPackument(file);
          } else {
            writeTrimmedPackument(file, cached.packument, undefined, cached);
          }
          updateItem("304");
          return cached.packument;
        }
        updateItem("200");
        return parseTrimmed(res.json)!.packument as Packument;
      } catch (err) {
        const msg = `failed fetching packument of ${pkgName}`;
        logger.error(chalk.yellow(msg), chalk.red(err.message));
        // a registry or network failure, so the CLI reports it without a stack trace
        throw Object.assign(new AggregateError([err], msg), { expected: true });
      }
    };

    this._metaStat.wait--;
    this._metaStat.inTx++;

    this.updateFetchMetaStatus(false);

    const promise = qItem.item.urlType ? this.fetchUrlSemverMeta(qItem.item) : Promise.resolve(registryRequest());

    return promise
      .then(x => {
        this._metaStat.inTx--;
        const time = Date.now() - startTime;
        if (time > 20 * 1000) {
          logger.info(
            chalk.red("Fetch meta of package"),
            logFormat.pkgId(qItem.item),
            `took ${logFormat.time(time)}!!!`
          );
        }
        // Handle case where pacote returns null/undefined for missing packages
        if (!x) {
          const msg = `packument fetch returned null/undefined for ${pkgName}`;
          logger.error(chalk.yellow(msg));
          qItem.defer.reject(Object.assign(new AggregateError([new Error(msg)], msg), { expected: true }));
          return;
        }
        qItem.defer.resolve(x);
      })
      .catch(err => {
        this._metaStat.inTx--;
        qItem.defer.reject(err);
      });
  }

  /** the plain values of the pacote options, for util/registry-get */
  get registryOpts(): RegistryOpts {
    return (this._registryOpts ??= pickRegistryOpts(this._pacoteOpts as Record<string, unknown>));
  }

  /** GET from the registry, see util/registry-get */
  registryGet(url: string, extraHeaders: Record<string, string>): NativePromise<any> {
    return registryGet(url, extraHeaders, this.registryOpts);
  }

  hasMeta(item: FetchItem): boolean {
    return Boolean(this._meta[item.resolutionName || item.name]);
  }

  pkgPreperInstallDep(dir: string, displayTitle: string): NativePromise<void> {
    const node = process.env.NODE || process.execPath;
    const fyn = Path.join(__dirname, "../bin/fyn.mjs");
    return new VisualExec({
      displayTitle,
      cwd: dir,
      command: `${node} ${fyn} --pg simple -q v install --no-production`,
      visualLogger: logger
    }).execute();
  }

  _getPacoteDirPacker(): (manifest: PkgManifestData, dir: string) => Readable {
    const pkgPrep = new PkgPreper({
      tmpDir: this._cacheDir,
      installDependencies: this.pkgPreperInstallDep
    });
    return pkgPrep.getDirPackerCb();
  }

  _packDir(manifest: PkgManifestData, dir: string): Readable {
    return this._getPacoteDirPacker()(manifest, dir);
  }

  fetchUrlSemverMeta(item: FetchItem): Promise<Packument> {
    type DirPackerError = Error & { capDir?: string; manifest?: PkgManifestData };
    let dirPacker: (manifest: PkgManifestData, dir: string) => Promise<never> | Readable;

    if (item.urlType!.startsWith("git")) {
      //
      // NOTE: These comments are from 2018 (npm 6.4.0 era) and may be outdated.
      // Current pacote v21+ may have improvements, but fyn still uses this workaround.
      //
      // pacote's implementation clones the repo to get manifest/tarball.
      // To make this more efficient, fyn uses pacote only for cloning the package.
      // Then it moves the cloned dir away for its own use, and throws an
      // exception to make pacote bail out.
      //
      // We optimize further by:
      // 1. Using git ls-remote to check for new commits (fast, no clone needed)
      // 2. Only repacking if there are new commits OR cache is stale by time (24h fallback)
      // 3. Time-based staleness is a fallback when ls-remote fails or for commit hashes
      //
      dirPacker = (manifest: PkgManifestData, dir: string): Promise<never> => {
        const err: DirPackerError = new Error("interrupt pacote");
        const capDir = `${dir}-fyn`;
        return Fs.rename(dir, capDir).then(() => {
          err.capDir = capDir;
          err.manifest = manifest;
          throw err;
        });
      };
    } else {
      dirPacker = this._getPacoteDirPacker();
    }

    // For git deps with branch/tag semvers, pacote handles clone vs cache; the
    // actual commit-freshness check happens in _prepPkgDirForManifest after
    // pacote resolves.
    const pacoteOpts: Record<string, unknown> = { dirPacker };

    return Promise.all([loadPacote(), this._loadArborist()])
      .then(([pacote]) => pacote.manifest(`${item.name}@${item.semver}`, this.getPacoteOpts(pacoteOpts)))
      .then((manifest: PkgManifestData) => {
        manifest = Object.assign({}, manifest);
        return {
          name: item.name,
          versions: {
            [manifest.version]: manifest
          },
          urlVersions: {
            [item.semver]: manifest
          },
          "dist-tags": {}
        } as Packument;
      })
      .catch((err: DirPackerError) => {
        if (!err.capDir) throw err;
        return this._prepPkgDirForManifest(item, err.manifest!, err.capDir);
      });
  }

  async _prepPkgDirForManifest(item: FetchItem, manifest: PkgManifestData, dir: string): NativePromise<Packument> {
    //
    // The full git url with commit hash should be available in manifest._resolved
    // use that as cache key to lookup cached manifest
    //
    // Use semver (URL) for cache key instead of resolved commit hash
    // This allows cache sharing between different commits of the same git ref
    const tgzCacheKey = `fyn-tarball-for-${item.semver}`;
    const tgzCacheInfo = await getCacheInfoWithRefreshTime(this._cacheDir, tgzCacheKey) as CacheInfoWithRefreshTime | null;

    let pkg: PkgManifestData | PkgJsonData | undefined;
    let integrity: string | undefined;
    let shouldRefresh = false;

    if (tgzCacheInfo) {
      // Extract cached commit hash from the cached resolved URL
      const cachedTarball = tgzCacheInfo.metadata?.dist?.tarball;
      const cachedResolved = tgzCacheInfo.metadata?._resolved ||
                            (cachedTarball?.startsWith(MARK_URL_SPEC) ?
                              JSON.parse(cachedTarball.slice(MARK_URL_SPEC.length))._resolved : null);
      const cachedCommitHash = cachedResolved?.match(/#([a-f0-9]{40})$/)?.[1];

      // Primary check: Use git ls-remote or git rev-parse to check for new commits (fast, no clone needed)
      // This works for branch/tag refs, but not for explicit commit hashes
      if (!shouldRefresh && cachedCommitHash && item.semver && !isPinnedGitCommit(item.semver)) {
        // Extract git URL and ref from semver
        // semver format: "github:user/repo#branch" or "git+https://github.com/user/repo.git#branch" or "git+file:///path#branch"
        let gitUrl = item.semver;
        let ref = "HEAD";

        if (gitUrl.includes("#")) {
          const parts = gitUrl.split("#");
          gitUrl = parts[0];
          ref = parts[1];
        }

        // Strip git+ prefix if present (checkGitRepoHasNewCommits will handle file:// URLs)
        if (gitUrl.startsWith("git+")) {
          gitUrl = gitUrl.replace(/^git\+/, "");
        }

        // Normalize git URL format for remote repos (but keep file:// URLs as-is)
        if (gitUrl.startsWith("file://")) {
          // Keep file:// URLs as-is - checkGitRepoHasNewCommits will handle them
        } else if (gitUrl.startsWith("github:")) {
          gitUrl = `https://github.com/${gitUrl.replace("github:", "")}.git`;
        } else if (!gitUrl.includes("://")) {
          gitUrl = `https://github.com/${gitUrl}.git`;
        }

        const hasNewCommits = await checkGitRepoHasNewCommits(gitUrl, ref, cachedCommitHash);
        if (hasNewCommits === true) {
          shouldRefresh = true;
          logger.debug(
            `git cache for '${item.name}' has new commits (cached: ${cachedCommitHash.substring(0, 8)}, checking ${ref}), forcing refresh`
          );
        } else if (tgzCacheInfo.refreshTime) {
          // No new commits OR ls-remote failed - check time-based staleness as fallback
          const stale = Date.now() - tgzCacheInfo.refreshTime;
          const staleByTime = stale >= META_CACHE_STALE_TIME;
          if (staleByTime) {
            shouldRefresh = true;
            const reason = hasNewCommits === null ? "ls-remote failed" : "no new commits";
            logger.debug(
              `git cache for '${item.name}' (${reason}), cache is stale by time (${(stale / 1000 / 60 / 60).toFixed(1)}h old), forcing refresh`
            );
          }
        }
      } else if (!shouldRefresh && tgzCacheInfo.refreshTime) {
        // For explicit commit hashes, fall back to time-based staleness check
        const stale = Date.now() - tgzCacheInfo.refreshTime;
        const staleByTime = stale >= META_CACHE_STALE_TIME;
        if (this._fyn._options.refreshMeta === true || staleByTime) {
          shouldRefresh = true;
          logger.debug(
            `git cache for '${item.name}' (commit hash) is stale by time (${(stale / 1000 / 60).toFixed(1)}min old), forcing refresh`
          );
        }
      }

      if (!shouldRefresh) {
        // Use cached version
        pkg = tgzCacheInfo.metadata;
        integrity = tgzCacheInfo.integrity;
        logger.debug("gitdep package", pkg.name, "using cache for", manifest._resolved);
      }
    }

    if (!tgzCacheInfo || shouldRefresh) {
      // Cache miss or stale - need to refresh
      // Note: The dir was already cloned by pacote in fetchUrlSemverMeta,
      // and manifest._resolved contains the resolved commit hash.
      // If the semver is a branch/tag (not a commit hash), pacote will have
      // resolved it to the latest commit. The dir should already contain the latest code.
      //
      // prepare and pack dir into tgz
      //
      const packStream = this._packDir(manifest, dir);
      await new Promise((resolve, reject) => {
        packStream.on("prepared", resolve);
        packStream.on("error", reject);
      });
      pkg = await readPkgJson(dir);
      logger.debug("gitdep package", pkg.name, "prepared", manifest._resolved);
      //
      // cache tgz (use manifest._resolved as cache key)
      //
      const cacache = await loadCacache();
      const cacheStream = cacache.put.stream(this._cacheDir, tgzCacheKey, { metadata: manifest });
      cacheStream.on("integrity", i => (integrity = i.sha512[0].source));
      await missPipe(packStream, cacheStream);
      logger.debug("gitdep package", pkg.name, "cached with integrity", integrity);

      // Update refresh time for the cache entry
      await refreshCacheEntry(this._cacheDir, tgzCacheKey);
    }

    // embed info into tarball URL as a JSON string
    const tarball = JSON.stringify(
      Object.assign(_.pick(item, ["urlType", "semver"]), _.pick(manifest, ["_resolved", "_id"]))
    );

    manifest = Object.assign(
      {},
      pkg,
      _.pick(manifest, ["_resolved", "_integrity", "_shasum", "_id"]),
      {
        dist: {
          integrity,
          tarball: `${MARK_URL_SPEC}${tarball}`
        }
      }
    );

    await Fs.$.rimraf(dir);

    return {
      name: item.name,
      versions: {
        [manifest.version]: manifest
      },
      urlVersions: {
        [item.semver]: manifest
      },
      "dist-tags": {}
    } as Packument;
  }

  fetchMeta(item: FetchItem, forceRefresh = false): Promise<Packument> {
    const pkgName = item.resolutionName || item.name;
    const pkgKey = `${pkgName}@${item.urlType ? item.urlType : "semver"}`;

    if (!forceRefresh) {
      if (this._meta[pkgKey]) {
        return Promise.resolve(this._meta[pkgKey]);
      }

      const inflight = this._inflights.meta.get(pkgKey);
      if (inflight) {
        return inflight;
      }
    }

    const packumentUrl = this.makePackumentUrl(pkgName);
    const cacheKey = `make-fetch-happen:request-cache:${packumentUrl}`;
    const legacyCacheKey = `make-fetch-happen:request-cache:full:${packumentUrl}`;
    const cacheKeys = [cacheKey, legacyCacheKey];
    const trimmedFile = trimmedPackumentFile(this._packumentDir, packumentUrl);

    let cacheMemoized = false;

    const loadCachedPackument = async (key, memoize = true) => {
      try {
        const cached = await (await loadCacache()).get(this._cacheDir, key, { memoize });
        const info = await getCacheInfoWithRefreshTime(this._cacheDir, key);
        return Object.assign(cached, {
          refreshTime: info && info.refreshTime,
          cacheKey: key
        });
      } catch (err) {
        if (err.code === "ENOENT") {
          return undefined;
        }
        throw err;
      }
    };

    const loadBestCachedPackument = async (memoize = true) => {
      const cachedEntries = (
        await Promise.all(cacheKeys.map(key => loadCachedPackument(key, memoize)))
      ).filter(Boolean);

      if (cachedEntries.length === 0) {
        return undefined;
      }

      return _.maxBy(cachedEntries, cached => cached.refreshTime || 0) || cachedEntries[0];
    };

    const loadPreparedUrlMeta = async () => {
      const info = await getCacheInfoWithRefreshTime(
        this._cacheDir,
        `fyn-tarball-for-${item.semver}`
      );
      const cachedManifest = info && info.metadata;
      if (!(cachedManifest && cachedManifest.version)) {
        return undefined;
      }

      const tarball = JSON.stringify(
        Object.assign(
          _.pick(item, ["urlType", "semver"]),
          _.pick(cachedManifest, ["_resolved", "_id"])
        )
      );
      const manifest = Object.assign({}, cachedManifest, {
        dist: {
          integrity: info.integrity,
          tarball: `${MARK_URL_SPEC}${tarball}`
        }
      });
      return {
        name: item.name,
        versions: { [manifest.version]: manifest },
        urlVersions: { [item.semver]: manifest }
      };
    };

    const readMemoizedPackument = async () => {
      const memoized = (await readTrimmedPackument(trimmedFile)) || (await loadBestCachedPackument(false));
      if (!(memoized && (memoized.packument || memoized.data))) {
        return undefined;
      }
      logger.debug(`using memoized packument cache for '${pkgName}'`);
      cacheMemoized = true;
      this._metaStat.wait--;
      return memoized.packument || JSON.parse(memoized.data.toString());
    };

    let fetchAttempted = false;
    let foundCache;
    let foundPackument;

    // the cached packument, with the validators its cache entry kept
    const revalidate = (packument: Packument): CachedPackument => {
      if (foundCache.packument) {
        const { etag, lastModified, corgi } = foundCache;
        return { packument, trimmed: true, etag, lastModified, corgi };
      }
      const resHeaders = foundCache.metadata?.resHeaders || {};
      return { packument, trimmed: false, etag: resHeaders.etag, lastModified: resHeaders["last-modified"] };
    };

    const queueMetaFetchRequest = (cached?: Packument): Packument | Promise<Packument> => {
      fetchAttempted = true;
      const offline = this._fyn.remoteMetaDisabled;

      if (cached && this._fyn.forceCache) {
        this._metaStat.wait--;
        return cached;
      }

      if (offline) {
        this._metaStat.wait--;
        if (cached) return cached;
        const msg = `option ${offline} has disabled retrieving meta from remote`;
        logger.error(`fetch meta for ${chalk.magenta(pkgName)} error:`, chalk.red(msg));
        throw new Error(`${msg} for ${pkgName}`);
      }

      this.updateFetchMetaStatus(false);

      const netQItem: MetaQueueItem = {
        type: "meta",
        cacheKey,
        item,
        packumentUrl,
        defer: Promise.defer<Packument>(),
        cached: cached && revalidate(cached)
      };

      this._netQ.addItem(netQItem);
      return netQItem.defer.promise;
    };

    this._metaStat.wait++;

    //
    // First check if cache has packument for the package
    //
    // TODO: Maybe pass in offline/prefer-offline/prefer-online flags to pacote so it can
    // handle these directly.
    //
    // Sample cache key created by make-fetch-happen
    // See https://github.com/zkat/make-fetch-happen/blob/508c0af20e02f86445fc9b278382abac811f0393/cache.js#L16
    //
    // "make-fetch-happen:request-cache:https://registry.npmjs.org/electrode-static-paths"
    // "make-fetch-happen:request-cache:https://registry.npmjs.org/@octokit%2frest"
    //
    // Older fyn versions used the non-standard "full:" prefix. Read both so we
    // can consume existing cache entries after upgrading pacote/npm-registry-fetch.
    //

    //
    // Much slower way to get cache with pacote
    //
    // const promise = pacote
    //   .packument(
    //     pkgName,
    //     this.getPacoteOpts({
    //       offline: true,
    //       "full-metadata": true,
    //       "fetch-retries": 3
    //     })
    //   )

    const metaMemoizeUrl = this._fyn._options.metaMemoize;

    let cacheLookup;
    if (item.urlType) {
      // URL metadata doesn't use the registry cache, but offline mode can
      // reconstruct it from fyn's prepared-tarball cache.
      cacheLookup = this._fyn.remoteMetaDisabled
        ? loadPreparedUrlMeta().then(preparedUrlMeta => ({ preparedUrlMeta }))
        : Promise.resolve();
    } else if (forceRefresh) {
      // Skip local cacache + meta-mem so this queues a fresh registry fetch.
      cacheLookup = Promise.resolve();
    } else {
      // the trimmed copy, else the full cacache entry. Lock time needs `time`, which an
      // abbreviated copy doesn't have.
      cacheLookup = readTrimmedPackument(trimmedFile).then(trimmed =>
        trimmed && !(trimmed.corgi && this._fyn.lockTime) ? trimmed : loadBestCachedPackument(true)
      );
    }

    const promise: Promise<Packument> = cacheLookup
      .then(cached => {
        if (cached && cached.preparedUrlMeta) {
          cacheMemoized = true;
          this._metaStat.wait--;
          return cached.preparedUrlMeta;
        }
        foundCache = cached;
        const packument = cached && (cached.packument || (cached.data && JSON.parse(cached.data)));
        foundPackument = packument;

        if (cached && cached.refreshTime) {
          const stale = Date.now() - cached.refreshTime;
          const since = (stale / 1000).toFixed(2);
          logger.debug(
            `found packument cache for '${pkgName}' - refreshed ${since}secs ago at ${cached.refreshTime}`
          );
          if (
            this._fyn._options.refreshMeta !== true &&
            stale < META_CACHE_STALE_TIME
          ) {
            if (!cached.packument) {
              // no trimmed copy yet: make one, keeping the full copy's refresh time
              writeTrimmedPackument(trimmedFile, packument, cached.refreshTime);
            }
            cacheMemoized = true;
            this._metaStat.wait--;
            return packument;
          }
        }

        if (cached && metaMemoizeUrl) {
          const checkMemoizedCache = async () => {
            for (const key of cacheKeys) {
              const encKey = encodeURIComponent(key);
              try {
                const res = await fynFetch(`${metaMemoizeUrl}?key=${encKey}`, {
                  timeout: 3000
                });
                await drain(res);
                if (res.status === 200) {
                  return true;
                }
              } catch {
                // ignore memoize check failure
              }
            }
            return false;
          };

          return checkMemoizedCache().then(
            async hasMemoizedCache => {
              if (hasMemoizedCache) {
                const memoizedPackument = await readMemoizedPackument();
                if (memoizedPackument) {
                  return memoizedPackument;
                }
                logger.warn(
                  `memoized packument cache for '${pkgName}' was signaled but cache entry was missing; refetching`
                );
              }
              return queueMetaFetchRequest(packument);
            },
            () => queueMetaFetchRequest(packument)
          );
        } else {
          return queueMetaFetchRequest(packument);
        }
      })
      .catch(err => {
        if (fetchAttempted) {
          if (foundPackument) {
            cacheMemoized = true;
            logger.warn(
              `failed to refresh packument for '${pkgName}', using stale cached metadata: ${err.message}`
            );
            return foundPackument;
          }
          throw err;
        }
        if (foundCache) {
          const data = foundCache.data && foundCache.data.toString();
          logger.debug(`fail to process packument cache - ${err.message}; data ${data}`);
        }
        return queueMetaFetchRequest();
      })
      .then(meta => {
        this._metaStat.done++;
        this._meta[pkgKey] = meta;
        if (!cacheMemoized && metaMemoizeUrl) {
          const encKey = encodeURIComponent(cacheKey);
          fynFetch(`${metaMemoizeUrl}?key=${encKey}`, {
            method: "POST",
            body: "",
            timeout: 3000
          }).then(
            res => drain(res),
            _.noop
          );
        }
        return meta;
      })
      .finally(() => {
        if (!forceRefresh) {
          this._inflights.meta.remove(pkgKey);
        }
      });

    if (forceRefresh) {
      return promise;
    }
    return this._inflights.meta.add(pkgKey, promise);
  }

  pacotePrefetch(pkgId: string, pkgInfo: PkgVersionInfo, integrity?: string): Promise<void> {
    const stream: PassThrough | PromiseLike<void> = this.pacoteTarballStream(pkgId, pkgInfo, integrity);

    const defer = Promise.defer<void>();
    // Handle different stream types from different pacote versions
    // Newer pacote returns a Promise, not a stream
    if ("then" in stream && typeof stream.then === "function") {
      // It's a Promise, resolve it directly
      stream.then(() => defer.resolve()).catch(defer.reject);
    } else if ("once" in stream && typeof stream.once === "function") {
      // Legacy stream with .once()
      stream.once("end", () => {
        if (stream.destroy) stream.destroy();
        defer.resolve();
      });
      stream.once("error", defer.reject);
      stream.on("data", _.noop);
    } else {
      // Fallback - assume it's a stream-like object
      defer.reject(new Error("Unsupported stream type from pacote"));
    }

    return defer.promise;
  }

  async cacacheTarballStream(integrity: string): NativePromise<Readable> {
    return (await loadCacache()).get.stream.byDigest(this._cacheDir, integrity);
  }

  pacoteTarballStream(pkgId: string, pkgInfo: PkgVersionInfo, integrity?: string): PassThrough {
    const tarballUrl = _.get(pkgInfo, "dist.tarball") as string | undefined;

    // pacote >= 21 changed the API - use RemoteFetcher with tarball URL to avoid manifest lookup
    if (tarballUrl) {
      const opts = this.getPacoteOpts({
        integrity
      });
      // Create a passthrough stream that we can return
      const passthrough = new PassThrough();

      // Start the tarballStream operation and pipe to passthrough
      // We need to start this immediately so that when pacotePrefetch consumes
      // the passthrough stream, data will flow through
      const streamPromise = loadPacote().then(pacote => {
        // Create a fetcher for the tarball URL
        const fetcher = new (pacote as any).RemoteFetcher(tarballUrl, opts);
        return fetcher.tarballStream((stream: Readable) => {
          // Pipe the source stream to our passthrough stream
          stream.pipe(passthrough);
          // Return a promise that resolves when piping is complete
          return new Promise<void>((resolve, reject) => {
            stream.on("end", resolve);
            stream.on("error", reject);
            passthrough.on("error", reject);
          });
        });
      });

      // If there's an error starting the stream, propagate it to the passthrough
      streamPromise.catch((err: Error) => passthrough.destroy(err));

      // Return the passthrough stream
      return passthrough;
    }

    // Fallback for packages without tarball URL
    const passthrough = new PassThrough();
    const streamPromise = Promise.all([loadPacote(), this._loadArborist()]).then(([pacote]) =>
      pacote.tarball.stream(
        pkgId,
        (stream: Readable) => {
          stream.pipe(passthrough);
          return new Promise<void>((resolve, reject) => {
            stream.on("end", resolve);
            stream.on("error", reject);
            passthrough.on("error", reject);
          });
        },
        this.getPacoteOpts({
          fullMetadata: true,
          integrity,
          resolved: tarballUrl
        })
      )
    );

    // If there's an error starting the stream, propagate it to the passthrough
    streamPromise.catch(err => passthrough.destroy(err));

    return passthrough;
  }

  getIntegrity(item: PkgVersionInfo): string | undefined {
    const integrity = _.get(item, "dist.integrity") as string | undefined;
    if (integrity) return integrity;

    const shasum = _.get(item, "dist.shasum") as string | undefined;

    if (shasum) {
      const b64 = Buffer.from(shasum, "hex").toString("base64");
      return `sha1-${b64}`;
    }

    return undefined;
  }

  tarballFetchId(pkgInfo: PkgVersionInfo): string {
    const di = pkgInfo[DEP_ITEM] as DepItem | undefined;
    if (di && di.urlType) return `${di.name}@${di.semver}`;

    return `${pkgInfo.name}@${pkgInfo.version}`;
  }

  /**
   * A package not in the central store yet comes back as a store job, so the extractor writes
   * the store, not the download slot this runs in.
   *
   * @param data - the tarball's bytes, when it was downloaded for the central store and not
   *   into cacache
   */
  async getCentralPackage(
    integrity: string | undefined,
    pkgInfo: PkgVersionInfo,
    data?: Buffer
  ): NativePromise<FetchedTarball> {
    const { central, copy } = this._fyn;

    const tarId = this.tarballFetchId(pkgInfo);

    const tarStream = async (): NativePromise<Readable> => {
      if (data) {
        if (!ssri.checkData(data, integrity)) {
          throw Object.assign(new Error(`integrity check failed for ${tarId}`), { code: "EINTEGRITY" });
        }
        return Readable.from([data]);
      }
      return integrity && (await (await loadCacache()).get.hasContent(this._cacheDir, integrity))
        ? this.cacacheTarballStream(integrity)
        : this.pacoteTarballStream(tarId, pkgInfo, integrity);
    };

    // TODO: probably don't want to do central for github/url/file tarballs
    // If a dep is pointing to a tgz file directly, then there is no integrity
    // and best to avoid doing central storage for it.
    if (integrity && central) {
      const verId = `${pkgInfo.name}@${pkgInfo.version}`;
      const dispId = logFormat.pkgId(verId);

      if (copy.indexOf(pkgInfo.name) >= 0 || copy.indexOf(verId) >= 0) {
        logger.info(`copying pkg ${dispId} in central store mode due to copy option`);
      } else if (!(await central.allow(integrity))) {
        logger.info(
          `copying pkg ${dispId} in central store mode because it mutates in postinstall step.`
        );
      } else {
        let hasCentral = await central.has(integrity);

        if (hasCentral) {
          const valid = await central.validate(integrity);
          if (!valid) {
            // Usually a file edited in some project's node_modules, which is hardlinked to the
            // store. Projects keep their edits on purpose; only the store copy is replaced.
            const contentPath = await central.getContentPath(integrity);
            logger.info(
              `central store copy of ${dispId} has changed, likely from an edit under a project's node_modules. ` +
                `fyn is replacing it with a clean copy. Projects installed earlier keep their edited files.`
            );
            logger.debug(`replacing central store package ${verId} integrity ${integrity} at '${contentPath}'`);
            await central.delete(integrity);
            hasCentral = false;
          }
        }

        if (!hasCentral) {
          const tarSource = async (): NativePromise<TarSource | undefined> => {
            if (data) return { data };
            const content = await (await loadCacache()).get.hasContent(this._cacheDir, integrity);
            return content ? { file: getContentPath(this._cacheDir, content.sri) } : undefined;
          };
          return {
            integrity,
            store: deferIfBusy => central.storeTarStream(tarId, integrity, tarStream, deferIfBusy, tarSource)
          };
        }

        return integrity;
      }
    }

    return tarStream();
  }

  fetchTarball(pkgInfo: PkgVersionInfo): TarballFetchResult {
    const startTime = Date.now();
    const pkgId = this.tarballFetchId(pkgInfo);
    const integrity = this.getIntegrity(pkgInfo);

    // A package going into the central store has the store as its cache: the tarball comes
    // down as bytes for an fs worker to check and untar, and skips cacache. Packages the store
    // won't take still go through cacache.
    const tarballUrl = _.get(pkgInfo, "dist.tarball") as string | undefined;
    const central = this._fyn.central as FynCentralInstance | undefined;
    const centralEligible = Boolean(integrity && tarballUrl && central && !tarballUrl.startsWith(MARK_URL_SPEC));
    const copied = (): boolean => {
      const { copy } = this._fyn;
      return copy.indexOf(pkgInfo.name) >= 0 || copy.indexOf(`${pkgInfo.name}@${pkgInfo.version}`) >= 0;
    };

    const doFetch = (fetchForCentral: boolean): Promise<FetchedTarball> => {
      const fetchStartTime = Date.now();

      if (!this._fetching) {
        this._fetching = [];
        this._fetchingMsg = "waiting...";
      }

      this._fetching.push(pkgId);

      logger.updateItem(FETCH_PACKAGE, `${this._fetching.length} ${this._fetchingMsg}`);

      const fetched = fetchForCentral
        ? Promise.resolve(this.registryGet(tarballUrl!, {})).then(res => res.buffer() as NativePromise<Buffer>)
        : this.pacotePrefetch(pkgId, pkgInfo, integrity);
      return fetched.then((data: Buffer | void) => {
        const status = chalk.cyan(`200`);
        const time = logFormat.time(Date.now() - fetchStartTime);
        const ix = this._fetching!.indexOf(pkgId);
        this._fetching!.splice(ix, 1);
        this._fetchingMsg = `${status} ${time} ${chalk.red.bgGreen(pkgInfo.name)}`;
        logger.updateItem(FETCH_PACKAGE, `${this._fetching!.length} ${this._fetchingMsg}`);
        return this.getCentralPackage(integrity, pkgInfo, data || undefined);
      });
    };

    // - check cached tarball with manifest._integrity
    // - use stream from cached tarball if exist
    // - else fetch from network

    const fetchRemote = (fetchForCentral: boolean): Promise<FetchedTarball> => {
      const rd = this._fyn.remoteTgzDisabled;
      if (rd) {
        throw new Error(`option ${rd} has disabled retrieving tarball from remote`);
      }
      return doFetch(fetchForCentral);
    };

    const promise: Promise<FetchedTarball> = Promise.resolve()
      .then(async () => {
        // a package the store has, or will take, skips cacache: the store is its cache. Offline,
        // a tarball an older fyn left in cacache can still fill the store.
        if (centralEligible) {
          if (await central!.has(integrity)) return this.getCentralPackage(integrity, pkgInfo);
          if (!this._fyn.remoteTgzDisabled && !copied() && (await central!.allow(integrity))) {
            return fetchRemote(true);
          }
        }
        const content = await Promise.resolve(loadCacache())
          .then(cacache => cacache.get.hasContent(this._cacheDir, integrity))
          .catch(() => false);
        if (content) {
          await touchEntry(getContentPath(this._cacheDir, content.sri), content.stat.mtimeMs);
          return this.getCentralPackage(integrity, pkgInfo);
        }
        return fetchRemote(false);
      });

    return {
      then: <TResult1 = FetchedTarball, TResult2 = never>(
        r?: ((value: FetchedTarball) => TResult1 | PromiseLike<TResult1>) | null,
        e?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ) => promise.then(r, e),
      catch: <TResult = never>(
        e?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null
      ) => promise.catch(e),
      tap: (f: (x: FetchedTarball) => void) => promise.then(x => (f(x), x)),
      promise,
      startTime
    };
  }
}

export default PkgSrcManager;
export { META_CACHE_STALE_TIME, isPinnedGitCommit };
export type {
  PkgSrcManagerOptions,
  FynForSrcManager,
  FetchItem,
  Packument,
  LocalMeta,
  TarballFetchResult
};
