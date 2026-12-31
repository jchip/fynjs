import Path from "path";
import Os from "os";
import Fs from "./util/file-ops";
import Fyn from "./fyn";
import PkgInstaller from "./pkg-installer";
import PkgBinLinker from "./pkg-bin-linker";
import { formatBytes, globalPackageIds, pruneDropped } from "./prune-cache";
import fynConfig from "./fyn-config";
import logger from "./logger";
import fynTil from "./util/fyntil";
import lockfile from "lockfile";
import util from "util";
import semver from "semver";
import readline from "readline";
import { fynFetch } from "@fynjs/fetch";

const createLock = util.promisify(lockfile.lock);
const unlock = util.promisify(lockfile.unlock);

/**
 * The file a global bin wrapper should hand to node.
 *
 * This is the same target a normal dependency install uses: `PkgBinLinkerBase.linkBin` does
 * `Path.join(pkgDir, file)` where `file` comes from the package's own `bin` field. A global
 * install is a dependency install into a private dir, so its bins must resolve the same way.
 *
 * Pointing at `node_modules/.bin/<name>` instead - what this used to do - happens to work on
 * POSIX and is broken on Windows, because that path is not the same kind of artifact on the
 * two platforms:
 *
 * - **POSIX** - `PkgBinLinkerUnix` makes it a symlink to the package's JS entry, so the extra
 *   hop lands on real JavaScript anyway.
 * - **Windows** - `PkgBinLinkerWin32` writes a `#!/bin/sh` cygwin script there (the executable
 *   counterpart is the sibling `.cmd`). The generated global wrapper runs
 *   `node "%~dp0\<target>"`, so it feeds node a shell script and dies parsing
 *   `basedir=$(dirname ...)` as JavaScript - globally installed bins install cleanly and then
 *   refuse to run.
 *
 * @param pkgDir - the global package dir (`<packagesDir>/<gId>`)
 * @param packageName - installed package name
 * @param declaredBinFile - path from the package's own `bin` field, relative to the package dir
 * @returns absolute path the wrapper should execute
 */
export function globalBinTargetPath(
  pkgDir: string,
  packageName: string,
  declaredBinFile: string
): string {
  return Path.join(pkgDir, "node_modules", packageName, declaredBinFile);
}

/**
 * Normalize a package.json `bin` field to a `{ binName: relativeFile }` map.
 *
 * Mirrors `PkgBinLinkerBase.linkBin`, including how it names things: the string form is named
 * after the package with its scope dropped (`Path.basename(name)`), and object keys have their
 * scope dropped too (`_.last(sym.split("/"))`). Without that, a scoped package's string bin
 * would be named `@scope/name`, which never matches a real command.
 *
 * @param declaredBins - raw `bin` value from package.json
 * @param packageName - used as the bin name for the string form
 * @returns map of bin name to the file declared for it
 */
export function normalizeDeclaredBins(
  declaredBins: unknown,
  packageName: string
): Record<string, string> {
  const dropScope = (name: string) => name.split("/").pop() as string;

  if (typeof declaredBins === "string") {
    return { [dropScope(packageName)]: declaredBins };
  }

  if (declaredBins && typeof declaredBins === "object") {
    const out: Record<string, string> = {};
    for (const [sym, file] of Object.entries(declaredBins as Record<string, string>)) {
      out[dropScope(sym)] = file;
    }
    return out;
  }

  return {};
}

/** Options for FynGlobal constructor */
interface FynGlobalOptions {
  /** Root directory for global packages (default: ~/.fyn/global) */
  globalDir?: string;
  /** NPM registry URL (default: https://registry.npmjs.org) */
  registry?: string;
  /** Node.js major version (default: auto-detect) */
  nodeVersion?: string;
  /** Specific tag (e.g., g1, g2) to operate on */
  tag?: string;
  /** Enable interactive prompts (default: true) */
  interactive?: boolean;
  /** Auto-confirm prompts (default: false) */
  yes?: boolean;
  /** Fully-merged fyn CLI/rc options to propagate to the Fyn instances created for global installs */
  fynOpts?: Record<string, unknown>;
}

/** Version info stored in installed.json */
interface VersionInfo {
  /** Installed package version */
  version: string;
  /** Directory ID (e.g., "g1", "g2") */
  dir: string;
  /** Original package spec used for install */
  spec: string;
  /** Semver spec used for dependency */
  semver: string;
  /** ISO timestamp of installation */
  installedAt: string;
  /** List of bin executable names */
  bins: string[];
  /** Whether this is a local (file:) package */
  local: boolean;
  /** Whether this version is currently linked/active */
  linked: boolean;
  /** ISO timestamp of last update */
  updatedAt?: string;
}

/** Package entry in registry */
interface PackageEntry {
  /** Array of installed versions */
  versions: VersionInfo[];
}

/** Installed packages registry (installed.json) */
interface InstalledRegistry {
  /** Map of package names to their entries */
  packages: Record<string, PackageEntry>;
}

/** Result from findByTag */
interface TagResult {
  /** Package name */
  packageName: string;
  /** Version info for the tag */
  versionInfo: VersionInfo;
}

/** Result from findInstalledPackage */
interface InstalledPackageResult {
  /** Directory ID */
  dir: string;
  /** Version metadata */
  meta: VersionInfo;
}

/** Result from findPackageByLocalPath */
interface LocalPathResult {
  /** Package name */
  packageName: string;
  /** Matching versions */
  versions: VersionInfo[];
}

/** Map of bin names to their paths */
type BinMap = Record<string, string>;

/** Latest version info from registry */
interface LatestVersionInfo {
  /** Latest version tag */
  latest: string | undefined;
  /** All available versions */
  versions: string[];
}

/** Options for installGlobalPackage */
interface InstallOptions {
  /** Install as new tag even if same version exists */
  newTag?: boolean;
}

/** Package.json for global install wrapper */
interface GlobalPackageJson {
  name: string;
  private: boolean;
  description: string;
  dependencies: Record<string, string>;
  __installedVersion?: string;
}

/** Global package info from getAllGlobalPackages */
interface GlobalPackageInfo {
  /** Directory ID */
  dir: string;
  /** Package metadata */
  meta: VersionInfo & { package: string };
}

/**
 * FynGlobal - Global package installation manager for fyn
 * Uses composition pattern (not extending Fyn)
 */
class FynGlobal {
  /** Configuration options */
  options: FynGlobalOptions;
  /** Runtime prefix ("v" for Node, "bun" for Bun) */
  runtimePrefix: string;
  /** Node/Bun major version number */
  nodeVersion: string;
  /** Root directory for global packages */
  globalRoot: string;
  /** Version-specific directory */
  versionDir: string;
  /** Directory containing installed packages */
  packagesDir: string;
  /** Directory for bin symlinks */
  globalBinDir: string;
  /** Path to installed.json registry */
  installedJsonPath: string;
  /** Path to install lock file */
  lockFile: string;
  /** Whether interactive prompts are enabled */
  interactive: boolean;
  /** Auto-confirm prompts */
  yes: boolean;
  /** Specific tag to operate on */
  tag: string | null;
  /** Cached shared bin linker for the global bin directory */
  private _binLinker?: InstanceType<typeof PkgBinLinker>;

  /** store ids of packages this updated or removed, for pruneStore */
  private _droppedIds = new Set<string>();

  /**
   * Create a FynGlobal instance
   */
  constructor(options: FynGlobalOptions = {}) {
    this.options = options;

    // Detect runtime: Bun vs Node.js
    const isBun = typeof process.versions.bun === "string";
    const runtimeVersion = options.nodeVersion || process.version.match(/^v?(\d+)/)![1];
    this.runtimePrefix = isBun ? "bun" : "v";
    this.nodeVersion = runtimeVersion; // kept for backwards compatibility

    // Allow customizing the global root directory
    this.globalRoot = options.globalDir || Path.join(Os.homedir(), ".fyn", "global");

    this.versionDir = Path.join(this.globalRoot, `${this.runtimePrefix}${runtimeVersion}`);
    this.packagesDir = Path.join(this.versionDir, "packages");
    this.globalBinDir = Path.join(this.versionDir, "bin");
    this.installedJsonPath = Path.join(this.versionDir, "installed.json");
    this.lockFile = Path.join(this.packagesDir, ".install.lock");
    this.interactive = options.interactive !== false; // Default to interactive
    this.yes = options.yes || false; // Auto-confirm prompts
    this.tag = options.tag || null; // Specific tag to operate on
  }

  /**
   * Create a Fyn instance for global package installation
   * @param cwd - Working directory for the install
   * @param fynlocal - Whether this is a local package
   * @param initCwd - Original directory where fyn was invoked (for INIT_CWD)
   * @returns Configured Fyn instance
   */
  _createFyn(cwd: string, fynlocal: boolean, initCwd?: string): Fyn {
    // Start from the full set of CLI/rc options so any fyn flag the user passed
    // (e.g. --refresh-meta) propagates, then force the settings that define a
    // global install. Overrides win over whatever was in fynOpts.
    const fynOpts = this.options.fynOpts || {};
    return new Fyn({
      opts: {
        ...fynOpts,
        cwd,
        // initCwd preserves where fyn was originally invoked (for INIT_CWD in lifecycle scripts)
        // This is important because cwd here is a temp directory for global installs
        initCwd: initCwd || process.cwd(),
        targetDir: "node_modules",
        centralStore: true,
        lockfile: true,
        fynlocal,
        sourceMaps: false,
        registry: (this.options.registry || fynOpts.registry || "https://registry.npmjs.org") as string,
        layout: "normal",
        flattenTop: true
      },
      _fynpo: false
    });
  }

  _getBinLinker(): InstanceType<typeof PkgBinLinker> {
    if (!this._binLinker) {
      // absoluteTarget: the global bin dir is reached through the `global/bin` -> `v<N>/bin`
      // symlink, where a Windows `.cmd`'s `%~dp0\..` resolves one level short. Ignored on POSIX,
      // whose symlinks resolve against their real directory. See PkgBinLinkerBase.
      this._binLinker = new PkgBinLinker({ binDir: this.globalBinDir, absoluteTarget: true });
    }

    return this._binLinker;
  }

  _getVersionBinTargets(versionInfo: VersionInfo): BinMap {
    const binDir = Path.join(this.packagesDir, versionInfo.dir, "node_modules", ".bin");
    const bins: BinMap = {};

    for (const binName of versionInfo.bins || []) {
      bins[binName] = Path.join(binDir, binName);
    }

    return bins;
  }

  /**
   * Read the installed.json registry
   * @returns Registry object with packages info
   */
  async readInstalledJson(): Promise<InstalledRegistry> {
    try {
      const data = await Fs.readFile(this.installedJsonPath, "utf8");
      return JSON.parse(data);
    } catch (err: any) {
      // Return empty registry only if file doesn't exist
      if (err && err.code === "ENOENT") {
        return { packages: {} };
      }
      throw err;
    }
  }

  /**
   * Write the installed.json registry
   */
  async writeInstalledJson(registry: InstalledRegistry): Promise<void> {
    await Fs.$.mkdirp(this.versionDir);
    await Fs.writeFile(this.installedJsonPath, JSON.stringify(registry, null, 2) + "\n");
  }

  /**
   * Get all versions of a package from the registry
   * @param packageName - Name of the package
   * @returns Array of version info objects
   */
  async getPackageVersions(packageName: string): Promise<VersionInfo[]> {
    const registry = await this.readInstalledJson();
    return registry.packages[packageName]?.versions || [];
  }

  /**
   * Get the linked version of a package
   * @param packageName - Name of the package
   * @returns Version info or null
   */
  async getLinkedVersion(packageName: string): Promise<VersionInfo | null> {
    const versions = await this.getPackageVersions(packageName);
    return versions.find(v => v.linked) || null;
  }

  /**
   * Find package info by tag (e.g., g1, g2)
   * @param tag - The tag to find
   * @returns Object with packageName and versionInfo, or null if not found
   */
  async findByTag(tag: string): Promise<TagResult | null> {
    const registry = await this.readInstalledJson();

    for (const [packageName, pkgInfo] of Object.entries(registry.packages)) {
      for (const v of pkgInfo.versions || []) {
        if (v.dir === tag) {
          return { packageName, versionInfo: v };
        }
      }
    }

    return null;
  }

  /**
   * Validate that the tag option points to an existing installation
   * @returns Object with packageName and versionInfo
   * @throws If tag is set but doesn't exist
   */
  async validateTag(): Promise<TagResult | null> {
    if (!this.tag) return null;

    const found = await this.findByTag(this.tag);
    if (!found) {
      throw new Error(`Tag '${this.tag}' not found. Use 'fyn global list' to see installed packages.`);
    }
    return found;
  }

  /**
   * Add or update a package version in the registry
   */
  async addToRegistry(packageName: string, versionInfo: VersionInfo): Promise<void> {
    const registry = await this.readInstalledJson();

    if (!registry.packages[packageName]) {
      registry.packages[packageName] = { versions: [] };
    }

    // Check if this tag (dir) already exists
    const versions = registry.packages[packageName].versions;
    const existingIdx = versions.findIndex(v => v.dir === versionInfo.dir);

    if (existingIdx >= 0) {
      versions[existingIdx] = versionInfo;
    } else {
      versions.push(versionInfo);
    }

    await this.writeInstalledJson(registry);
  }

  /**
   * Remove a version from the registry
   *
   * @param {string} packageName - package name
   * @param {string} dir - the tag dir (e.g. "g1"); the unique key of an entry.
   *   The same version can exist under multiple tag dirs (--new-tag), so entries
   *   must be identified by dir, not by version string.
   */
  async removeFromRegistry(packageName: string, dir: string): Promise<void> {
    const registry = await this.readInstalledJson();

    if (!registry.packages[packageName]) {
      return;
    }

    const versions = registry.packages[packageName].versions;
    const idx = versions.findIndex(v => v.dir === dir);

    if (idx >= 0) {
      versions.splice(idx, 1);

      // Remove package entry if no versions left
      if (versions.length === 0) {
        delete registry.packages[packageName];
      }

      await this.writeInstalledJson(registry);
    }
  }

  /**
   * Update linked status for a package version in registry
   */
  async updateLinkedInRegistry(packageName: string, version: string, linked: boolean): Promise<void> {
    const registry = await this.readInstalledJson();

    if (!registry.packages[packageName]) {
      return;
    }

    const versions = registry.packages[packageName].versions;

    // If setting linked=true, unlink all others first
    if (linked) {
      for (const v of versions) {
        v.linked = false;
      }
    }

    const target = versions.find(v => v.version === version);
    if (target) {
      target.linked = linked;
      await this.writeInstalledJson(registry);
    }
  }

  /**
   * Prompt user for yes/no confirmation
   */
  async promptYesNo(question: string): Promise<boolean> {
    // Auto-confirm if --yes flag is set
    if (this.yes) {
      return true;
    }

    if (!this.interactive || !process.stdin.isTTY) {
      return false; // Default to no in non-interactive mode
    }

    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout
    });

    return new Promise(resolve => {
      rl.question(`${question} [y/N] `, answer => {
        rl.close();
        resolve(answer.toLowerCase() === "y" || answer.toLowerCase() === "yes");
      });
    });
  }

  /**
   * Check if a package spec is a local path
   * - file: prefix, absolute paths, or relative paths (./ or ../)
   * - npm names only have / if scoped (@scope/name), so any / without @ prefix is a path
   */
  isLocalSpec(packageSpec: string): boolean {
    if (
      packageSpec.startsWith("file:") ||
      packageSpec.startsWith("/") ||
      packageSpec.startsWith("./") ||
      packageSpec.startsWith("../")
    ) {
      return true;
    }
    // npm package names only have / if scoped (starting with @)
    // so a spec with / that doesn't start with @ must be a local path
    if (packageSpec.includes("/") && !packageSpec.startsWith("@")) {
      return true;
    }
    return false;
  }

  /**
   * Parse package spec to extract package name (async)
   */
  async parsePackageName(packageSpec: string): Promise<string> {
    // Handle file: or path specs
    if (this.isLocalSpec(packageSpec)) {
      const resolvedPath = Path.resolve(packageSpec.replace(/^file:/, ""));
      const pkgJsonPath = Path.join(resolvedPath, "package.json");
      try {
        const pkgJson = await fynTil.readJson<{ name: string }>(pkgJsonPath);
        return pkgJson.name;
      } catch (err) {
        throw new Error(`Cannot read package.json from ${resolvedPath}: ${err.message}`);
      }
    }

    // Handle npm: alias
    if (packageSpec.startsWith("npm:")) {
      packageSpec = packageSpec.substring(4);
    }

    // Handle @scope/name@version or name@version
    const atIndex = packageSpec.lastIndexOf("@");
    if (atIndex > 0) {
      return packageSpec.substring(0, atIndex);
    }

    return packageSpec;
  }

  /**
   * Acquire lock for concurrent install protection
   */
  async acquireLock(): Promise<void> {
    await Fs.$.mkdirp(Path.dirname(this.lockFile));
    return createLock(this.lockFile, { wait: 10000, stale: 60000 });
  }

  /**
   * Release install lock
   */
  async releaseLock(): Promise<void> {
    try {
      await unlock(this.lockFile);
    } catch (err) {
      // Ignore unlock errors
    }
  }

  /**
   * Get next global package ID by reading directory.
   * Reuses the lowest gN freed by a removed package.
   */
  async getNextGlobalId(): Promise<string> {
    try {
      const dirs = await Fs.readdir(this.packagesDir);

      // Find all gN directories and extract numbers
      const used = new Set(
        dirs.filter(d => /^g\d+$/.test(d)).map(d => parseInt(d.substring(1), 10))
      );

      // Get lowest unused number
      let nextNum = 1;
      while (used.has(nextNum)) nextNum++;
      return `g${nextNum}`;
    } catch (err) {
      // Directory doesn't exist yet, start at g1
      return "g1";
    }
  }

  /**
   * Find an installed global package by name (returns linked version)
   * Uses the installed.json registry
   */
  async findInstalledPackage(packageName: string): Promise<InstalledPackageResult | null> {
    const versions = await this.getPackageVersions(packageName);
    if (versions.length === 0) return null;
    // Return linked version first, otherwise first found
    const linked = versions.find(v => v.linked);
    const v = linked || versions[0];
    return { dir: v.dir, meta: v };
  }

  /**
   * Fetch latest version info from npm registry
   */
  async fetchLatestVersion(packageName: string): Promise<LatestVersionInfo | null> {
    const registry = this.options.registry || "https://registry.npmjs.org";
    const url = `${registry}/${encodeURIComponent(packageName).replace("%40", "@")}`;

    try {
      const pkg = await fynFetch.json<any>(url, {
        timeout: 10_000,
        headers: { Accept: "application/json" }
      });
      return {
        latest: pkg["dist-tags"]?.latest,
        versions: Object.keys(pkg.versions || {})
      };
    } catch {
      return null;
    }
  }

  /**
   * Get all globally installed packages from registry
   */
  async getAllGlobalPackages(): Promise<GlobalPackageInfo[]> {
    const registry = await this.readInstalledJson();
    const packages: GlobalPackageInfo[] = [];

    for (const [packageName, pkgInfo] of Object.entries(registry.packages)) {
      for (const v of pkgInfo.versions || []) {
        packages.push({
          dir: v.dir,
          meta: { package: packageName, ...v }
        });
      }
    }

    return packages;
  }

  /**
   * Ensure global/bin symlink points to current version's bin directory
   */
  async ensureBinSymlink(): Promise<void> {
    const binSymlink = Path.join(this.globalRoot, "bin");
    const targetDir = `${this.runtimePrefix}${this.nodeVersion}/bin`;

    try {
      const currentTarget = await Fs.readlink(binSymlink);
      if (currentTarget === targetDir) {
        return; // Already correct
      }
      await Fs.unlink(binSymlink);
    } catch (err) {
      // Symlink doesn't exist
    }

    await Fs.symlink(targetDir, binSymlink);
  }

  /**
   * Discover bin executables declared in a package's package.json
   * Only returns bins from the actual package, not transitive dependencies
   */
  async discoverBins(pkgDir: string, packageName: string): Promise<BinMap> {
    const bins: BinMap = {};

    // Read the installed package's package.json to get declared bins
    const pkgJsonPath = Path.join(pkgDir, "node_modules", packageName, "package.json");
    try {
      const pkgJson = JSON.parse(await Fs.readFile(pkgJsonPath));
      const declared = normalizeDeclaredBins(pkgJson.bin, packageName);

      for (const [binName, declaredFile] of Object.entries(declared)) {
        const binPath = globalBinTargetPath(pkgDir, packageName, declaredFile);
        if (await Fs.exists(binPath)) {
          bins[binName] = binPath;
          continue;
        }

        // the declared file is missing (or Windows resolution found nothing) - fall back to the
        // .bin entry so a package that only ships a generated wrapper still gets linked
        const viaBinDir = Path.join(pkgDir, "node_modules", ".bin", binName);
        if (await Fs.exists(viaBinDir)) {
          bins[binName] = viaBinDir;
        }
      }
    } catch (err) {
      // Fall back to empty if can't read package.json
    }

    return bins;
  }

  /**
   * Find which package owns a bin
   */
  async findBinOwner(binName: string): Promise<string | null> {
    const registry = await this.readInstalledJson();

    for (const [packageName, pkgInfo] of Object.entries(registry.packages)) {
      for (const v of pkgInfo.versions || []) {
        if (v.bins && v.bins.includes(binName) && v.linked) {
          return `${packageName}@${v.version}`;
        }
      }
    }

    return null;
  }

  /**
   * Link bin executables to global bin directory
   * @param gId - Package directory ID (e.g., "g1")
   * @param bins - Map of binName -> binPath
   * @param force - If true, overwrite existing bins
   */
  async linkBins(gId: string, bins: BinMap, force: boolean = false): Promise<void> {
    const binLinker = this._getBinLinker();

    for (const [binName, binPath] of Object.entries(bins)) {
      // Check if bin already exists
      if (!force && (await binLinker.hasBinLink(binName))) {
        const owner = await this.findBinOwner(binName);
        logger.warn(`${binName} already exists (from ${owner || "unknown"}), skipping`);
        continue;
      }

      await binLinker.linkBinPath(binPath, binName, { overwrite: force });
    }
  }

  /**
   * Read the actual installed version from node_modules
   */
  async getInstalledVersion(pkgDir: string, packageName: string): Promise<string | null> {
    const installedPkgJson = Path.join(pkgDir, "node_modules", packageName, "package.json");
    try {
      const pkgJson = JSON.parse(await Fs.readFile(installedPkgJson, "utf8"));
      return pkgJson.version;
    } catch (err) {
      return null;
    }
  }

  /**
   * Install a package globally
   * - Different versions go into their own directory
   * - Latest version wins (becomes linked)
   * - Prompts if newer version available when installing older
   * - Prompts to remove old versions after installing new
   * @param packageSpec - Package spec to install
   * @param options - Install options
   */
  async installGlobalPackage(packageSpec: string, options: InstallOptions = {}): Promise<boolean> {
    const { newTag } = options;
    await this.acquireLock();

    // Track temp dir for cleanup on failure
    let tempDir = null;

    try {
      const packageName = await this.parsePackageName(packageSpec);

      // Determine if local package
      const isLocal = this.isLocalSpec(packageSpec);

      // Safety check: if spec looks like npm package but exists as local file/dir, error out
      if (!isLocal && (await Fs.exists(packageSpec))) {
        logger.error(`'${packageSpec}' exists as a local path but looks like an npm package name.`);
        logger.error(`Use './${packageSpec}' to install from local directory.`);
        throw new Error(`Ambiguous package spec: '${packageSpec}' exists locally`);
      }

      // Determine the version spec for dependencies
      // For local packages, resolve to absolute path so fyn can find it
      // when running from the global install directory
      let depVersion;
      if (isLocal) {
        const localPath = packageSpec.replace(/^file:/, "");
        const resolvedPath = Path.resolve(localPath);
        depVersion = `file:${resolvedPath}`;
      } else if (packageSpec === packageName) {
        depVersion = "latest";
      } else if (packageSpec.includes("@") && !packageSpec.startsWith("@")) {
        depVersion = packageSpec.substring(packageName.length + 1);
      } else if (packageSpec.startsWith("@") && packageSpec.lastIndexOf("@") > 0) {
        depVersion = packageSpec.substring(packageName.length + 1);
      } else {
        depVersion = "latest";
      }

      // Check existing installations from registry
      const existingVersions = await this.getPackageVersions(packageName);

      // Check if already installed (skip if --new-tag)
      if (!newTag) {
        // For local packages, check if same spec is already installed
        // For remote packages, check if specific version or any version is installed
        const existingExact = existingVersions.find(v => {
          if (isLocal) {
            // Compare resolved path (stored in semver field)
            return v.local && v.semver === depVersion;
          }
          // If specific version requested, check for that version
          if (semver.valid(depVersion)) {
            return v.version === depVersion;
          }
          // If semver range, check if installed version satisfies the range
          if (semver.validRange(depVersion)) {
            return semver.satisfies(v.version, depVersion);
          }
          // No specific version (e.g., "latest") - any existing installation counts
          return true;
        });

        if (existingExact) {
          const fromSemver = existingExact.semver ? ` from '${existingExact.semver}'` : "";
          logger.info(`${packageName}@${existingExact.version} is already installed in ${existingExact.dir}${fromSemver}`);
          logger.info(`Use --new-tag to install another copy`);
          if (!existingExact.linked) {
            const linkIt = await this.promptYesNo(`Link this version to make it active?`);
            if (linkIt) {
              // linkPackageVersion takes a single name@version spec; passing the
              // version as a 2nd arg silently dropped it, so nothing got linked.
              await this.linkPackageVersion(`${packageName}@${existingExact.version}`);
            }
          }
          return false;
        }
      }

      // Get next ID by reading directory
      const gId = await this.getNextGlobalId();
      const pkgDir = Path.join(this.packagesDir, gId);

      // Use a temp directory for install, then move into place on success
      // This prevents failed installs from leaving partial state
      tempDir = Path.join(this.packagesDir, `.tmp-${gId}`);
      await Fs.$.mkdirp(tempDir);

      // Create minimal package.json for fyn install
      const pkgJson = {
        name: `_fyn_global_${gId}`,
        private: true,
        description: `Global installation of ${packageName}`,
        dependencies: {
          [packageName]: depVersion
        }
      };

      await Fs.writeFile(Path.join(tempDir, "package.json"), JSON.stringify(pkgJson, null, 2) + "\n");

      // Create Fyn instance for this package directory
      logger.info(`Installing ${packageName}${depVersion !== "latest" ? "@" + depVersion : ""} globally...`);

      const fyn = this._createFyn(tempDir, isLocal);

      // Run installation
      await fyn.resolveDependencies();
      await fyn.fetchPackages();

      const installer = new PkgInstaller({ fyn });
      await installer.install();

      // Get the actual installed version
      const installedVersion = await this.getInstalledVersion(tempDir, packageName);

      // Record the actual installed version in package.json (keep original semver spec)
      if (installedVersion) {
        const finalPkgJsonPath = Path.join(tempDir, "package.json");
        const finalPkgJson = JSON.parse(await Fs.readFile(finalPkgJsonPath, "utf8"));
        finalPkgJson.__installedVersion = installedVersion;
        await Fs.writeFile(finalPkgJsonPath, JSON.stringify(finalPkgJson, null, 2) + "\n");
      }

      // Install succeeded - move temp dir to final location
      await Fs.rename(tempDir, pkgDir);
      tempDir = null; // Clear so finally block doesn't try to clean up

      // Discover bins
      const bins = await this.discoverBins(pkgDir, packageName);

      // Determine if this version should be linked (latest version wins)
      let shouldLink = true;
      if (existingVersions.length > 0 && installedVersion) {
        // Check if any existing version is newer
        for (const existing of existingVersions) {
          if (existing.version && semver.valid(existing.version) &&
              semver.gt(existing.version, installedVersion)) {
            shouldLink = false;
            break;
          }
        }
      }

      if (shouldLink) {
        // Unlink previous version(s) bins and update registry
        for (const existing of existingVersions) {
          if (existing.linked) {
            await this.unlinkBinsForVersion(packageName, existing.dir);
            // Update registry to mark as unlinked
            existing.linked = false;
            await this.addToRegistry(packageName, existing);
          }
        }
        await this.linkBins(gId, bins, true); // force=true to overwrite
      }

      // Add to registry
      await this.addToRegistry(packageName, {
        version: installedVersion,
        dir: gId,
        spec: packageSpec,
        semver: depVersion,
        installedAt: new Date().toISOString(),
        bins: Object.keys(bins),
        local: isLocal,
        linked: shouldLink
      });

      // Ensure global/bin symlink points to current version's bin
      await this.ensureBinSymlink();

      logger.info(`${packageName}@${installedVersion || depVersion} installed globally. Tag: ${gId}`);
      if (Object.keys(bins).length > 0) {
        logger.info(`Binaries available: ${Object.keys(bins).join(", ")}`);
      }
      if (shouldLink) {
        logger.info(`This version is now active (linked)`);
      } else {
        logger.info(`Note: An older version was installed. Use 'fyn global link ${packageName}@${installedVersion}' to activate it.`);
      }

      // Prompt to remove old versions
      if (existingVersions.length > 0) {
        const oldVersions = existingVersions
          .filter(v => v.version !== installedVersion)
          .map(v => `${v.version} (${v.dir})`);

        if (oldVersions.length > 0) {
          logger.info(`Other installed versions: ${oldVersions.join(", ")}`);
          const removeOld = await this.promptYesNo(`Remove old version(s)?`);
          if (removeOld) {
            for (const existing of existingVersions) {
              if (existing.version !== installedVersion) {
                await this.removeVersion(packageName, existing.dir);
                logger.info(`Removed ${packageName}@${existing.version}`);
              }
            }
          }
        }
      }

      return true;
    } catch (err) {
      // Re-throw the error after cleanup in finally
      throw err;
    } finally {
      // Clean up temp directory if it still exists (install failed)
      if (tempDir) {
        try {
          await Fs.$.rimraf(tempDir);
        } catch (cleanupErr) {
          logger.warn(`Failed to clean up temp directory ${tempDir}: ${cleanupErr.message}`);
        }
      }
      await this.releaseLock();
    }
  }

  /**
   * Unlink bins for a specific version
   */
  async unlinkBinsForVersion(packageName: string, dir: string): Promise<void> {
    const versions = await this.getPackageVersions(packageName);
    const versionInfo = versions.find(v => v.dir === dir);
    if (!versionInfo) return;

    const binLinker = this._getBinLinker();
    const pkgDir = Path.join(this.packagesDir, dir);

    //
    // Match against two candidate targets per bin: the one this version links today, and the
    // legacy `.bin/<name>` path. On Windows the resolved target changed (see
    // globalBinTargetPath), so a link created before that fix points at the legacy path - it
    // still has to be recognized here, or removing/relinking a version would leave the old
    // global bin orphaned and pointing into a version that is no longer current.
    //
    const resolved = await this.discoverBins(pkgDir, packageName);
    const legacy = this._getVersionBinTargets(versionInfo);

    for (const binName of new Set([...Object.keys(resolved), ...Object.keys(legacy)])) {
      const candidates = [resolved[binName], legacy[binName]].filter(Boolean);

      for (const binPath of candidates) {
        try {
          if (await binLinker.matchesBinPath(binName, binPath)) {
            await binLinker.removeBinLink(binName);
            break;
          }
        } catch (err) {
          // Ignore errors
        }
      }
    }
  }

  /**
   * Remove a specific installed entry of a package, identified by its tag dir
   * (the unique key — the same version may exist under several tag dirs).
   *
   * @param {string} packageName - package name
   * @param {string} dir - the entry's tag dir (e.g. "g1")
   * @returns {boolean} true if an entry was removed
   */
  async removeVersion(packageName: string, dir: string): Promise<boolean> {
    const versions = await this.getPackageVersions(packageName);
    const versionInfo = versions.find(v => v.dir === dir);

    if (!versionInfo) {
      return false;
    }

    // Unlink bins if linked
    if (versionInfo.linked) {
      await this.unlinkBinsForVersion(packageName, dir);
    }

    // Remove directory
    const pkgDir = Path.join(this.packagesDir, versionInfo.dir);
    await this._noteDropped(pkgDir);
    await Fs.$.rimraf(pkgDir);

    // Remove from registry
    await this.removeFromRegistry(packageName, dir);

    return true;
  }

  /**
   * Remove globally installed package version(s)
   * @param packageSpec - Package name or name@semver pattern
   *   - name: remove all versions (warns if multiple, won't remove linked unless only one)
   *   - name@version: remove exact version
   *   - name@semver: remove all versions matching semver range
   *   If --tag is specified, removes that specific installation
   */
  async removeGlobalPackage(packageSpec: string): Promise<boolean> {
    // If --tag is specified, remove that specific installation
    if (this.tag) {
      const found = await this.validateTag();
      if (!found) {
        return false;
      }
      logger.info(`Removing ${found.packageName}@${found.versionInfo.version} (${this.tag})`);
      await this.removeVersion(found.packageName, found.versionInfo.dir);
      logger.info(`Removed ${found.packageName}@${found.versionInfo.version}`);
      return true;
    }

    // Parse package spec to extract name and optional version/semver
    let packageName;
    let versionSpec;

    if (packageSpec.startsWith("@")) {
      // Scoped package: @scope/name or @scope/name@version
      const lastAt = packageSpec.lastIndexOf("@");
      if (lastAt > 0 && lastAt !== packageSpec.indexOf("@")) {
        // Has version: @scope/name@version
        packageName = packageSpec.substring(0, lastAt);
        versionSpec = packageSpec.substring(lastAt + 1);
      } else {
        packageName = packageSpec;
      }
    } else {
      // Regular package: name or name@version
      const atIndex = packageSpec.indexOf("@");
      if (atIndex > 0) {
        packageName = packageSpec.substring(0, atIndex);
        versionSpec = packageSpec.substring(atIndex + 1);
      } else {
        packageName = packageSpec;
      }
    }

    const versions = await this.getPackageVersions(packageName);

    if (versions.length === 0) {
      logger.error(`${packageName} is not installed globally`);
      return false;
    }

    // Determine which versions to remove
    let toRemove;

    if (!versionSpec) {
      // No version specified - remove all, but warn if multiple
      if (versions.length > 1) {
        logger.warn(`Multiple versions installed: ${versions.map(v => v.version).join(", ")}`);
        const confirmed = await this.promptYesNo(`Remove all ${versions.length} versions?`);
        if (!confirmed) {
          logger.info("Aborted. Specify version to remove: fyn global remove " + packageName + "@<version>");
          return false;
        }
      }
      toRemove = versions;
    } else if (semver.valid(versionSpec)) {
      // Exact version
      toRemove = versions.filter(v => v.version === versionSpec);
      if (toRemove.length === 0) {
        logger.error(`${packageName}@${versionSpec} is not installed`);
        logger.info(`Installed versions: ${versions.map(v => v.version).join(", ")}`);
        return false;
      }
    } else {
      // Semver range
      toRemove = versions.filter(v => semver.satisfies(v.version, versionSpec));
      if (toRemove.length === 0) {
        logger.error(`No versions of ${packageName} match ${versionSpec}`);
        logger.info(`Installed versions: ${versions.map(v => v.version).join(", ")}`);
        return false;
      }
      // Don't remove linked version unless explicitly requested
      const linkedVersion = toRemove.find(v => v.linked);
      if (linkedVersion && toRemove.length > 1) {
        logger.warn(`Skipping linked version ${linkedVersion.version}`);
        toRemove = toRemove.filter(v => !v.linked);
      }
    }

    // Remove the versions
    for (const versionInfo of toRemove) {
      await this.removeVersion(packageName, versionInfo.dir);
      logger.info(`Removed ${packageName}@${versionInfo.version}`);
    }

    return true;
  }

  /**
   * List globally installed packages
   * @param filterName - Optional package name to filter by
   */
  async listGlobalPackages(filterName?: string): Promise<VersionInfo[]> {
    const registry = await this.readInstalledJson();
    const packageNames = Object.keys(registry.packages);

    if (packageNames.length === 0) {
      logger.info("No global packages installed");
      return [];
    }

    // Filter by name if provided
    const namesToShow = filterName
      ? packageNames.filter(name => name === filterName || name.includes(filterName))
      : packageNames;

    if (namesToShow.length === 0) {
      logger.info(`No packages matching '${filterName}'`);
      return [];
    }

    const result = [];

    // tag dirs are g<N>; compare them numerically so g12 sorts after g9
    const tagNum = (v: VersionInfo) => parseInt(v.dir.slice(1), 10);

    // Per package: linked (active) entry first, then the rest by tag
    const packages = namesToShow
      .map(name => ({
        name,
        entries: [...(registry.packages[name].versions || [])].sort((a, b) => {
          if (a.linked !== b.linked) {
            return a.linked ? -1 : 1;
          }
          return tagNum(a) - tagNum(b);
        })
      }))
      .filter(p => p.entries.length > 0)
      // packages ordered by the tag on their first line
      .sort((a, b) => tagNum(a.entries[0]) - tagNum(b.entries[0]));

    const home = Os.homedir();
    const pad = (n: number) => String(n).padStart(2, "0");

    for (const { name: packageName, entries } of packages) {
      entries.forEach((v, ix) => {
        const d = new Date(v.installedAt);
        const time = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
        const fields = [
          v.dir,
          ix === 0 ? `${packageName}@${v.version}` : v.version,
          v.semver?.replace(`file:${home}`, "file:~"),
          time,
          v.bins?.length > 0 ? `[${v.bins.join(", ")}]` : ""
        ].filter(Boolean);
        console.log(`${ix === 0 ? "" : "  "}${fields.join(" ")}`);
        result.push({ package: packageName, ...v });
      });
    }

    return result;
  }

  /**
   * Link (activate) a specific version of a package
   * @param packageSpec - Package name@version to link, or ignored if --tag is specified
   */
  async linkPackageVersion(packageSpec: string): Promise<boolean> {
    let packageName: string | undefined;
    let version: string | undefined;
    let targetVersion: VersionInfo | undefined;

    // If --tag is specified, link that specific installation
    if (this.tag) {
      const found = await this.validateTag();
      if (!found) {
        return false;
      }
      packageName = found.packageName;
      version = found.versionInfo.version;
      targetVersion = found.versionInfo;
    } else {
      // Parse package spec
      if (packageSpec.startsWith("@")) {
        // Scoped package: @scope/name@version
        const lastAt = packageSpec.lastIndexOf("@");
        if (lastAt > 0 && lastAt !== packageSpec.indexOf("@")) {
          packageName = packageSpec.substring(0, lastAt);
          version = packageSpec.substring(lastAt + 1);
        } else {
          packageName = packageSpec;
        }
      } else {
        // Regular package: name@version
        const atIndex = packageSpec.indexOf("@");
        if (atIndex > 0) {
          packageName = packageSpec.substring(0, atIndex);
          version = packageSpec.substring(atIndex + 1);
        } else {
          packageName = packageSpec;
        }
      }

      const versions = await this.getPackageVersions(packageName);

      if (versions.length === 0) {
        logger.error(`${packageName} is not installed globally`);
        return false;
      }

      // If no version specified, show available versions
      if (!version) {
        logger.info(`Installed versions of ${packageName}:`);
        for (const v of versions) {
          const linked = v.linked ? " (linked)" : "";
          console.log(`  ${v.version}${linked} [${v.dir}]`);
        }
        logger.info(`\nUse: fyn global link ${packageName}@<version>`);
        logger.info(`Or:  fyn global --tag=<tag> link`);
        return false;
      }

      // Find the version to link
      targetVersion = versions.find(v => v.version === version);

      if (!targetVersion) {
        logger.error(`${packageName}@${version} is not installed`);
        logger.info(`Installed versions: ${versions.map(v => v.version).join(", ")}`);
        return false;
      }
    }

    if (!targetVersion || !packageName || !version) {
      return false;
    }

    if (targetVersion.linked) {
      logger.info(`${packageName}@${version} is already linked`);
      return true;
    }

    // Unlink current version's bins
    const versions = await this.getPackageVersions(packageName);
    const currentLinked = versions.find(v => v.linked);
    if (currentLinked) {
      await this.unlinkBinsForVersion(packageName, currentLinked.dir);
    }

    // Link new version's bins
    const pkgDir = Path.join(this.packagesDir, targetVersion.dir);
    const bins = await this.discoverBins(pkgDir, packageName);
    await this.linkBins(targetVersion.dir, bins, true);

    // Update registry
    await this.updateLinkedInRegistry(packageName, version, true);

    logger.info(`${packageName}@${version} (${targetVersion.dir}) is now linked`);
    if (Object.keys(bins).length > 0) {
      logger.info(`Binaries: ${Object.keys(bins).join(", ")}`);
    }

    return true;
  }

  /**
   * Find a package by its local path
   * @param localPath - The local path to search for
   * @returns Object with packageName and versions, or null
   */
  async findPackageByLocalPath(localPath: string): Promise<LocalPathResult | null> {
    const resolvedPath = Path.resolve(localPath.replace(/^file:/, ""));
    const searchSpec = `file:${resolvedPath}`;
    const registry = await this.readInstalledJson();

    for (const [packageName, pkgInfo] of Object.entries(registry.packages)) {
      const matchingVersions = (pkgInfo.versions || []).filter(
        v => v.local && v.semver === searchSpec
      );
      if (matchingVersions.length > 0) {
        return { packageName, versions: matchingVersions };
      }
    }
    return null;
  }

  /**
   * Update a globally installed package (linked version or specific tag)
   * @param packageSpec - Package name or local path
   */
  async updateGlobalPackage(packageSpec: string): Promise<boolean> {
    let targetVersion: VersionInfo | undefined;
    let targetPackageName = packageSpec;

    // If --tag is specified, update that specific installation
    if (this.tag) {
      const found = await this.validateTag();
      if (!found) {
        return false;
      }
      targetVersion = found.versionInfo;
      targetPackageName = found.packageName;
    } else if (packageSpec) {
      // Check if packageSpec is a local path
      if (this.isLocalSpec(packageSpec)) {
        const found = await this.findPackageByLocalPath(packageSpec);
        if (!found) {
          logger.error(`No package installed from path '${packageSpec}'`);
          logger.info(`Use 'fyn global add ${packageSpec}' to install it first`);
          return false;
        }
        targetPackageName = found.packageName;

        if (found.versions.length > 1) {
          logger.error(`Multiple installations of ${targetPackageName} from this path:`);
          for (const v of found.versions) {
            const linked = v.linked ? " *" : "";
            logger.info(`  ${v.dir} (${v.version})${linked}`);
          }
          logger.info(`Use --tag to specify which one to update`);
          return false;
        }
        targetVersion = found.versions[0];
      } else {
        // It's a package name - check how many versions are installed
        const versions = await this.getPackageVersions(packageSpec);

        if (versions.length === 0) {
          logger.error(`Package '${packageSpec}' is not installed globally`);
          logger.info(`Use 'fyn global list' to see installed packages`);
          return false;
        }

        if (versions.length > 1) {
          logger.error(`Multiple versions of ${packageSpec} installed:`);
          for (const v of versions) {
            const linked = v.linked ? " *" : "";
            logger.info(`  ${v.dir} (${v.version})${linked}`);
          }
          logger.info(`Use --tag to specify which one to update`);
          return false;
        }
        targetVersion = versions[0];
      }
    } else {
      logger.error(`Package name required`);
      logger.info(`Usage: fyn global update <package-name>`);
      logger.info(`   Or: fyn global --tag=<tag> update`);
      return false;
    }

    if (!targetVersion) {
      return false;
    }

    const pkgDir = Path.join(this.packagesDir, targetVersion.dir);

    logger.info(`Updating ${targetPackageName}@${targetVersion.version} (${targetVersion.dir})...`);

    // For local packages, validate path still exists
    if (targetVersion.local) {
      const localPath = targetVersion.spec.replace(/^file:/, "");
      const resolvedPath = Path.resolve(localPath);
      if (!(await Fs.exists(resolvedPath))) {
        logger.error(`Local package path no longer exists: ${localPath}`);
        logger.error(`Remove and reinstall: fyn global remove ${targetPackageName}`);
        return false;
      }
    } else {
      // For registry packages, update using original semver spec
      const pkgJsonPath = Path.join(pkgDir, "package.json");
      const pkgJson = JSON.parse(await Fs.readFile(pkgJsonPath, "utf8"));
      pkgJson.dependencies[targetPackageName] = targetVersion.semver || "latest";
      await Fs.writeFile(pkgJsonPath, JSON.stringify(pkgJson, null, 2) + "\n");
    }

    const fyn = this._createFyn(pkgDir, targetVersion.local);

    await this._noteDropped(pkgDir);

    // Remove old fyn-lock and the installed lock copy to force fresh resolution
    for (const lockPath of [Path.join(pkgDir, "fyn-lock.yaml"), fyn.getInstalledLockFile()]) {
      try {
        await Fs.unlink(lockPath);
      } catch (err) {
        // Lock file may not exist
      }
    }

    await fyn.resolveDependencies();
    await fyn.fetchPackages();

    const installer = new PkgInstaller({ fyn });
    await installer.install();

    // Get the new installed version
    const newVersion = await this.getInstalledVersion(pkgDir, targetPackageName);

    // Re-discover bins
    const bins = await this.discoverBins(pkgDir, targetPackageName);

    // Update registry with new version info
    await this.addToRegistry(targetPackageName, {
      ...targetVersion,
      version: newVersion || targetVersion.version,
      bins: Object.keys(bins),
      updatedAt: new Date().toISOString()
    });

    // Re-link bins if linked
    if (targetVersion.linked) {
      await this.linkBins(targetVersion.dir, bins, true);
    }

    logger.info(`${targetPackageName} updated to ${newVersion}${targetVersion.local ? " from local source" : ""}`);
    return true;
  }

  /**
   * Switch to a specific Node version's global packages
   */
  async useNodeVersion(version?: string): Promise<boolean> {
    const nodeVersion = version || this.nodeVersion;
    const versionDir = `v${nodeVersion}`;
    const currentLink = Path.join(this.globalRoot, "current");
    const targetDir = Path.join(this.globalRoot, versionDir);

    // Check what current points to
    let currentTarget = null;
    try {
      currentTarget = await Fs.readlink(currentLink);
    } catch (err) {
      // No current symlink
    }

    if (currentTarget === versionDir) {
      logger.info(`Already using Node ${versionDir} global packages`);
      return true;
    }

    if (!(await Fs.exists(targetDir))) {
      logger.info(`No global packages installed for Node ${versionDir}`);
      logger.info(`Install packages with: fyn global add <package>`);
      // Create the directory structure for new version
      await Fs.$.mkdirp(Path.join(targetDir, "packages"));
      await Fs.$.mkdirp(Path.join(targetDir, "bin"));
    }

    // Update symlink
    try {
      await Fs.unlink(currentLink);
    } catch (err) {
      // Symlink may not exist
    }
    await Fs.symlink(versionDir, currentLink);

    logger.info(`Switched from ${currentTarget || "none"} to ${versionDir}`);
    return true;
  }

  /**
   * Cleanup non-linked versions of a package
   * @param packageName - Package name to cleanup, or all packages if not specified
   * @returns Number of versions removed
   */
  async cleanupPackage(packageName?: string): Promise<number> {
    const registry = await this.readInstalledJson();
    let totalRemoved = 0;

    const packagesToClean = packageName
      ? [packageName]
      : Object.keys(registry.packages);

    for (const pkgName of packagesToClean) {
      const versions = await this.getPackageVersions(pkgName);

      if (versions.length === 0) {
        if (packageName) {
          logger.error(`${pkgName} is not installed globally`);
        }
        continue;
      }

      const nonLinked = versions.filter(v => !v.linked);

      if (nonLinked.length === 0) {
        if (packageName) {
          logger.info(`${pkgName}: no non-linked versions to remove`);
        }
        continue;
      }

      // Check if there's a linked version (shouldn't remove all if nothing is linked)
      const hasLinked = versions.some(v => v.linked);
      if (!hasLinked) {
        logger.warn(`${pkgName}: no linked version found, skipping cleanup`);
        logger.info(`  Use 'fyn global link ${pkgName}@<version>' to link a version first`);
        continue;
      }

      for (const v of nonLinked) {
        await this.removeVersion(pkgName, v.dir);
        logger.info(`Removed ${pkgName}@${v.version} (${v.dir})`);
        totalRemoved++;
      }
    }

    return totalRemoved;
  }

  /**
   * Remove store entries that the packages this updated or removed left behind. A failure only
   * warns, since the command it runs after has succeeded.
   */
  async pruneStore(): Promise<void> {
    try {
      const storeDir = Path.join(fynConfig(this.options.fynOpts).fynDir, "_central-storage");
      const { removed, removedBytes } = await pruneDropped(this.globalRoot, storeDir, this._droppedIds);
      this._droppedIds.clear();
      if (removed > 0) {
        logger.info(`Removed ${removed} unused package(s) from the central store, up to ${formatBytes(removedBytes)}`);
      }
    } catch (err) {
      logger.warn(`Failed to clean up the central store: ${(err as Error).message}`);
    }
  }

  /** Note the store entries a package dir lists, before it's updated or removed */
  async _noteDropped(pkgDir: string): Promise<void> {
    try {
      for (const id of await globalPackageIds(pkgDir)) this._droppedIds.add(id);
    } catch (err) {
      logger.debug(`can't read lockfile of ${pkgDir}: ${(err as Error).message}`);
    }
  }

  /**
   * Show PATH setup instructions
   */
  async showPathSetup(): Promise<void> {
    //
    // `<globalRoot>/bin` is the symlink ensureBinSymlink() keeps pointed at the current
    // runtime's bin directory, so a PATH entry using it survives a node version switch.
    // Fall back to the version specific directory when that symlink isn't there, since
    // Windows without developer mode can't always create one.
    //
    // What this must never print is `<globalRoot>/current/bin`: only `fyn global use`
    // creates `current`, so the instructions named a directory that usually does not
    // exist and the shims stayed unreachable.  See FPM-72.
    //
    const stableBin = Path.join(this.globalRoot, "bin");
    const binPath = (await Fs.exists(stableBin)) ? stableBin : this.globalBinDir;
    const isWindows = process.platform === "win32";

    console.log("\nTo use globally installed packages, add the bin directory to your PATH:\n");

    if (isWindows) {
      console.log("Windows (PowerShell):");
      console.log(`  $env:PATH = "${binPath};$env:PATH"`);
      console.log("\nTo make permanent, add to system PATH via System Properties.");
    } else {
      console.log("Bash/Zsh:");
      console.log(`  export PATH="${binPath}:$PATH"`);
      console.log("\nAdd to ~/.bashrc or ~/.zshrc for permanent setup:");
      console.log(`  echo 'export PATH="${binPath}:$PATH"' >> ~/.bashrc`);
    }

    console.log(`\nCurrent bin directory: ${this.globalBinDir}`);
  }
}

export default FynGlobal;
export type {
  FynGlobalOptions,
  VersionInfo,
  PackageEntry,
  InstalledRegistry,
  TagResult,
  InstalledPackageResult,
  LocalPathResult,
  BinMap,
  LatestVersionInfo,
  InstallOptions,
  GlobalPackageInfo
};
