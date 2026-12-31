import Path from "path";
import chalk from "chalk";

//
// chalk 5 dropped `enabled`; turning color off is `level = 0`.
//
// Remember the level chalk auto-detected at startup so `--colors` restores exactly that,
// rather than forcing a level onto a stream with no color support. That matches chalk 4's
// `enabled`, which gated output but never raised the level.
//
const autoColorLevel = chalk.level;
import FynCli, { type FynCliConfig, type FynCliOpts } from "./fyn-cli";
import * as _ from "lodash-es";
import CliLogger from "../lib/cli-logger";
import logger from "../lib/logger";
import {
  NixClap,
  type CommandSpec,
  type ParseResult,
  type NixClapConfig,
  type OptionSpec,
  type CommandMeta
} from "@fynjs/cli-args";
import type { CommandNode } from "@fynjs/cli-args";
import myPkg from "./mypkg";
import loadRc from "./load-rc";
import defaultRc from "./default-rc";
import fynTil from "../lib/util/fyntil";
import { FynpoConfigManager, isFynpoConfigError, formatFynpoConfigError } from "@fynpo/base";
import { runInitPackage } from "init-package";
import FynGlobal from "../lib/fyn-global";
import Fyn from "../lib/fyn";
import * as hardLinkDir from "../lib/util/hard-link-dir";

/** Environment variable mapping entry */
interface EnvMapping {
  optKey: string;
  checkValue: string;
}

/** RC data from loadRc */
interface RcData {
  all?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Fynpo configuration */
interface FynpoConfig {
  dir?: string;
  config?: {
    fyn?: {
      options?: Record<string, unknown>;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** Options picked from command */
interface PickedOptions extends FynCliConfig {
  rcData: RcData;
  _cliSource: Record<string, unknown>;
}

/** Script execution error from @npmcli/run-script */
interface ScriptError extends Error {
  errno?: number;
  code?: number | string;
  event?: string;
  script?: string;
  pkgid?: string;
  path?: string;
  cmd?: string;
  args?: string[];
  signal?: string;
}

function setLogLevel(ll: string | undefined): void {
  if (ll) {
    const levels = Object.keys(CliLogger.Levels);
    const real = _.find(levels, l => l.startsWith(ll));
    const x = real ? CliLogger.Levels[real as keyof typeof CliLogger.Levels] : undefined;
    if (x !== undefined) {
      logger.logLevel = real as keyof typeof CliLogger.Levels;
    } else {
      logger.error(`Invalid log level "${ll}".  Supported levels are: ${levels.join(", ")}`);
      fynTil.exit(1);
    }
  }
}

const pickEnvOptions = (): Record<string, boolean> => {
  const mapping: Record<string, EnvMapping> = {
    NODE_ENV: { optKey: "production", checkValue: "production" }
  };

  return Object.keys(mapping).reduce((cfg: Record<string, boolean>, envKey: string) => {
    if (Object.prototype.hasOwnProperty.call(process.env, envKey)) {
      const m = mapping[envKey];
      const ev = process.env[envKey];
      cfg[m.optKey] = ev === m.checkValue;
      logger.info(`setting option ${m.optKey} to ${cfg[m.optKey]} by env ${envKey} value ${ev}`);
    }
    return cfg;
  }, {});
};

const getRunExitCode = (err: ScriptError): number | string =>
  err.code !== undefined ? err.code : err.errno || 1;

const setLockfile = (config: PickedOptions, lockfile: unknown): unknown => {
  const previous = config.opts.lockfile;
  config.opts.lockfile = lockfile;
  return previous;
};

/**
 * A monorepo config file that doesn't parse is the user's typo, not a fyn bug, and fyn walks
 * up the whole tree to find one - so an unrelated broken lerna.json two directories up would
 * otherwise greet them with a stack trace. Warn with the file and the parse error, and stop.
 * Anything else still gets its stack, since that is a real failure worth reporting.
 */
const reportFynpoLoadError = (err: unknown): never => {
  if (isFynpoConfigError(err)) {
    logger.warn(formatFynpoConfigError(err, "fyn"));
  } else {
    logger.error((err as Error).stack);
  }

  return fynTil.exit(1);
};

const pickOptions = async (cmd: CommandNode, checkFynpo = true): Promise<PickedOptions> => {
  const meta = cmd.jsonMeta;
  // Global options (like --cwd) are stored in cmd.rootCmd.opts
  // Merge root command options with command-specific options
  const rootOpts = cmd.rootCmd?.opts || {};
  const cmdOpts = cmd.opts || {};
  const allOpts: Record<string, unknown> = Object.assign({}, rootOpts, cmdOpts, meta.opts);
  setLogLevel(allOpts.logLevel as string | undefined);

  chalk.level = allOpts.colors ? autoColorLevel : 0;

  let cwd = (allOpts.cwd as string) || process.cwd();

  if (!Path.isAbsolute(cwd)) {
    cwd = Path.join(process.cwd(), cwd);
  }

  let fynpo: FynpoConfig = {};

  if (checkFynpo) {
    try {
      fynpo = await fynTil.loadFynpo(cwd);
    } catch (err) {
      reportFynpoLoadError(err);
    }
  }

  const rcData: RcData = loadRc(allOpts.rcfile === false ? false : cwd, fynpo.dir) as unknown as RcData;

  const rc = rcData.all || defaultRc;

  _.defaults(allOpts, rc);
  (cmd as CommandNode & { applyConfig: (cfg: Record<string, unknown>) => void }).applyConfig(
    pickEnvOptions()
  );

  allOpts.cwd = cwd;
  meta.opts.cwd = cwd;

  chalk.level = allOpts.colors ? autoColorLevel : 0;

  const sourceValue = meta.source.saveLogs;
  if (
    sourceValue &&
    typeof sourceValue === "string" &&
    !sourceValue.startsWith("cli")
  ) {
    allOpts.saveLogs = undefined;
    meta.opts.saveLogs = undefined;
  }

  // Preserve cwd from CLI/config, don't let fynpo config override it
  const savedCwd = allOpts.cwd as string;
  (cmd as CommandNode & { applyConfig: (cfg: Record<string, unknown>) => void }).applyConfig(
    _.get(fynpo, "config.fyn.options", {})
  );
  if (savedCwd) {
    allOpts.cwd = savedCwd;
    meta.opts.cwd = savedCwd;
  }

  logger.debug("Final RC", JSON.stringify(fynTil.removeAuthInfo(allOpts)));

  setLogLevel(allOpts.logLevel as string | undefined);
  if (allOpts.progress) logger.setItemType(allOpts.progress as string);

  // root options (--production, --layout, --cwd, ...) record their source on the root command
  const _cliSource = { ...cmd.rootCmd?.jsonMeta.source, ...meta.source };

  return { opts: allOpts as FynCliOpts, rcData, _cliSource, _fynpo: fynpo };
};

/** Resolve bootstrap's generated report without resolving the package graph or installing. */
const getAuditFilePath = async (
  cwd: string,
  { rcfile = true }: { rcfile?: boolean } = {}
): Promise<string> => {
  cwd = Path.resolve(cwd);
  const manager = new FynpoConfigManager({ cwd });
  await manager.load();
  const rc = loadRc(rcfile ? cwd : false, manager.topDir);
  const fyn = new Fyn({
    opts: { ...(rc.all || defaultRc), cwd },
    _fynpo: false
  });
  return fyn.getFvDir(".fyn-audit.json");
};

// Build a FynGlobal using the same fully-merged options (root flags + command
// flags + rc) that the normal install path uses via pickOptions. Passing them
// through as fynOpts means every fyn option/flag — current and future — flows
// into the Fyn instances FynGlobal creates, instead of a hand-curated subset.
const makeFynGlobal = async (
  cmd: CommandNode,
  extra: Record<string, unknown> = {}
): Promise<FynGlobal> => {
  const { opts } = await pickOptions(cmd, false);
  const tag = cmd.getParent()?.opts?.tag as string | undefined;
  return new FynGlobal({
    globalDir: cmd.opts?.dir as string | undefined,
    tag,
    fynOpts: opts,
    ...extra
  });
};

const options: Record<string, OptionSpec> = {
  fynlocal: {
    args: "<flag boolean>",
    desc: "enable/disable fynlocal mode",
    argDefault: "true"
  },
  "always-fetch-dist": {
    args: "<flag boolean>",
    desc: "fetch package dist tarball during dep resolving",
    argDefault: "false"
  },
  "script-policy": {
    args: "<mode string>",
    desc: "install script policy: all, source, review (default), or off"
  },
  "allow-scripts": {
    args: "[packages string..]",
    desc: "let these packages run install scripts, for this run only"
  },
  "deny-scripts": {
    args: "[packages string..]",
    desc: "block these packages from running install scripts, whatever approved them"
  },
  "allow-scripts-pin": {
    args: "<flag boolean>",
    desc: "pin script approvals to the reviewed version",
    argDefault: "true"
  },
  "central-store": {
    args: "<flag boolean>",
    alias: ["central", "cs"],
    // no argDefault: unset means the default, which is on for new installs on macOS and Linux
    desc: "keep single copy of packages in central store. On by default on macOS when @fynjs/reflink can clone, and on Linux when it can hardlink or clone, unless node_modules was installed without it. --no-central-store turns the default off"
  },
  hardlink: {
    args: "<flag boolean>",
    // no argDefault: unset means use FYN_HARDLINK or the choice saved in .fyn.json
    desc: "hardlink central store files into node_modules (default). --no-hardlink is remembered, and skips the central store on macOS and Windows, where it would only copy unless @fynjs/reflink can clone"
  },
  reflink: {
    args: "<flag boolean>",
    desc: "reflink (copy-on-write clone) central store files into node_modules where the filesystem can (default). --no-reflink never clones, so @fynjs/reflink isn't used",
    argDefault: "true"
  },
  "copy-fallback": {
    args: "<flag boolean>",
    desc: "copy central store files that can't be cloned or hardlinked (default). --no-copy-fallback fails the install instead",
    argDefault: "true"
  },
  copy: {
    args: "[packages string..]",
    alias: "cp",
    desc: "copy package even in central store mode"
  },
  "log-level": {
    alias: "q",
    args: "<level string>",
    desc: "One of: debug,verbose,info,warn,error,fyi,none",
    argDefault: "info"
  },
  "save-logs": {
    args: "[file string]",
    alias: "sl",
    argDefault: "fyn-debug.log",
    desc: "Save all logs to the specified file"
  },
  colors: {
    args: "<flag boolean>",
    argDefault: "true",
    desc: "Log with colors (--no-colors turn off)"
  },
  progress: {
    args: "<type string>",
    alias: "pg",
    argDefault: "normal",
    desc: "Log progress type: normal,simple,none"
  },
  cwd: {
    args: "<dir string>",
    desc: "Change current working dir"
  },
  "fyn-dir": {
    args: "<dir string>",
    desc: "Dir for cache etc, default {HOME}/.fyn"
  },
  "force-cache": {
    alias: "f",
    args: "<flag boolean>",
    desc: "Don't check registry if cache exists."
  },
  offline: {
    args: "<flag boolean>",
    desc: "Only lockfile or local cache. Fail if miss."
  },
  "lock-only": {
    alias: "k",
    args: "<flag boolean>",
    desc: "Only resolve with lockfile. Fail if needs changes."
  },
  "prefer-lock": {
    args: "<flag boolean>",
    desc: "Prefer resolving with lockfile."
  },
  lockfile: {
    args: "<flag boolean>",
    alias: "lf",
    argDefault: "true",
    desc: "Support lockfile"
  },
  "lock-time": {
    args: "<time string>",
    desc: "Lock dependencies by time"
  },
  "npm-lock": {
    args: "<flag boolean>",
    desc: "force on/off loading npm lock"
  },
  "refresh-optionals": {
    args: "<flag boolean>",
    argDefault: "false",
    desc: "refresh all optionalDependencies"
  },
  "refresh-meta": {
    args: "<flag boolean>",
    argDefault: "false",
    desc: "force refresh package meta from registry"
  },
  "ignore-lock-url": {
    args: "<flag boolean>",
    argDefault: "false",
    desc: "Reconstruct tarball URLs from registry config instead of lockfile"
  },
  "enforce-registry-deps": {
    args: "<flag boolean>",
    desc: "Require transitive deps to be from a registry (default on). --no-enforce-registry-deps to disable."
  },
  "show-deprecated": {
    alias: "s",
    args: "<flag boolean>",
    desc: "Force show deprecated messages"
  },
  "deep-resolve": {
    alias: "dr",
    args: "<flag boolean>",
    desc: "Resolve dependency tree as deep as possible"
  },
  "source-maps": {
    alias: "sm",
    args: "<flag boolean>",
    argDefault: "false",
    desc: "Generate pseudo source maps for local linked packages"
  },
  production: {
    args: "<flag boolean>",
    alias: "prod",
    argDefault: "false",
    desc: "Ignore devDependencies"
    // allowCmd: ["add", "remove", "install"]
  },
  rcfile: {
    args: "<flag boolean>",
    argDefault: "true",
    desc: "Load .fynrc and .npmrc files"
  },
  registry: {
    args: "<url string>",
    alias: "reg",
    desc: "Override registry url"
  },
  concurrency: {
    args: "<num number>",
    alias: "cc",
    // 32 recovers most of 64's gain on slow links and costs nothing on fast ones; see
    // notes/pnpm-benchmark-replication.md
    desc: "Max network concurrency (registry sockets)",
    argDefault: "32"
  },
  "extract-concurrency": {
    args: "<num number>",
    alias: "excc",
    // unset scales with CPU cores, see PkgDistExtractor
    desc: "Max packages extracted at once (default: CPU cores, at most 4)"
  },
  "auto-run": {
    args: "<flag boolean>",
    argDefault: "true",
    desc: "auto run npm scripts after install"
  },
  "build-local": {
    args: "<flag boolean>",
    argDefault: "true",
    desc: "auto run fyn to install and build local dependency packages"
  },
  "flatten-top": {
    args: "<flag boolean>",
    argDefault: "true",
    desc: "flattening hoists pkg to top level node_modules"
  },
  layout: {
    args: "<type string>",
    argDefault: "normal",
    // node_modules package directory layouts
    // normal - top level and hoist deps are all copied node_modules
    // detail - every packages in their own path with version detail and symlink to node_modules
    // TODO: simple - where top level deps are copied, but promoted packages are hoisted with symlinks
    desc: "set node_modules packages layout - normal or detail"
  },
  "meta-memoize": {
    args: "<url string>",
    alias: "meta-mem",
    desc: "a url to a server that helps multiple fyn to share meta cache"
  }
};

const commands: Record<string, CommandSpec> = {
  install: {
    alias: "i",
    desc: "Install modules",
    async exec(cmd: CommandNode) {
      const cli = new FynCli(await pickOptions(cmd));
      return cli.install(cmd.jsonMeta);
    },
    options: {
      "run-npm": {
        desc: "additional npm scripts to run after install",
        args: "[scripts string..]"
      },
      "force-install": {
        alias: "fi",
        desc: "force install even if no files changed since last install",
        args: "<flag boolean>"
      },
      audit: {
        desc: "run security audit after install (use --no-audit to skip)",
        args: "<flag boolean>",
        argDefault: "true"
      },
      "audit-file": {
        desc: "write audit report JSON to a file after install",
        args: "<path string>"
      },
      "allow-scripts-pending": {
        desc: "also report which packages would need approval under script policy review",
        args: "<flag boolean>"
      }
    }
  },
  add: {
    alias: "a",
    args: "[packages string..]",
    usage: "$0 $1 [packages..] [--dev <dev packages>]",
    desc: "add packages to package.json",
    exec: async (cmd: CommandNode) => {
      const meta = cmd.jsonMeta;
      const config = await pickOptions(cmd);
      // Global options (like --cwd) are stored in cmd.rootCmd.opts
      // Merge root command options into meta.opts so pickOptions can access them
      if (cmd.rootCmd && cmd.rootCmd.opts) {
        Object.assign(meta.opts, cmd.rootCmd.opts);
      }
      const lockFile = setLockfile(config, false);
      const cli = new FynCli(config);
      const opts = Object.assign({}, meta.opts, meta.args);
      return cli.add(opts).then((added: boolean) => {
        if (!added || !meta.opts.install) return;
        setLockfile(config, lockFile);
        config.noStartupInfo = true;
        logger.info("installing...");
        fynTil.resetFynpo();
        return new FynCli(config).install({ opts: { audit: Boolean(meta.opts.audit) } });
      });
    },
    options: {
      dev: {
        alias: ["d"],
        args: "[packages string..]",
        desc: "List of packages to add to devDependencies"
      },
      opt: {
        args: "[packages string..]",
        desc: "List of packages to add to optionalDependencies"
      },
      peer: {
        alias: ["p"],
        args: "[packages string..]",
        desc: "List of packages to add to peerDependencies"
      },
      install: {
        args: "<flag boolean>",
        argDefault: "true",
        desc: "Run install after added"
      },
      "pkg-fyn": {
        args: "<flag boolean>",
        desc: "save fyn section to package-fyn.json",
        argDefault: "false"
      },
      audit: {
        desc: "run security audit after install (use --no-audit to skip)",
        args: "<flag boolean>",
        argDefault: "true"
      }
    }
  },
  remove: {
    alias: "rm",
    args: "<packages string..>",
    desc: "Remove packages from package.json and install",
    exec: async (cmd: CommandNode) => {
      const meta = cmd.jsonMeta;
      // Global options (like --cwd) are stored in cmd.rootCmd.opts
      // Merge root command options into meta.opts for consistent access
      if (cmd.rootCmd && cmd.rootCmd.opts) {
        Object.assign(meta.opts, cmd.rootCmd.opts);
      }
      const pickOpts = await pickOptions(cmd);
      const lockFile = setLockfile(pickOpts, false);
      const cli = new FynCli(pickOpts);
      const opts = Object.assign({}, meta.opts, meta.args);
      const removed = await cli.remove(opts);
      if (removed) {
        if (!meta.opts.install) return;
        setLockfile(pickOpts, lockFile);
        pickOpts.noStartupInfo = true;
        fynTil.resetFynpo();
        logger.info("installing...");
        return await new FynCli(pickOpts).install({ opts: { audit: Boolean(meta.opts.audit) } });
      }
    },
    options: {
      install: {
        args: "<flag boolean>",
        argDefault: "true",
        desc: "Run install after removed"
      },
      audit: {
        desc: "run security audit after install (use --no-audit to skip)",
        args: "<flag boolean>",
        argDefault: "true"
      }
    }
  },
  update: {
    args: "[packages string..]",
    usage: "$0 $1 [packages..]",
    desc: "Update locked versions to the newest their package.json ranges allow",
    exec: async (cmd: CommandNode) => {
      const meta = cmd.jsonMeta;
      const config = await pickOptions(cmd);
      // skip npm and yarn locks, fetch fresh metadata, and skip the no-change shortcut
      Object.assign(config.opts, { forceInstall: true, refreshMeta: true, npmLock: false });
      const update = (meta.args.packages as string[] | undefined) || [];
      return new FynCli(config).install({ opts: { audit: meta.opts.audit !== false, update } });
    },
    options: {
      audit: {
        desc: "run security audit after update (use --no-audit to skip)",
        args: "<flag boolean>",
        argDefault: "true"
      }
    }
  },
  stat: {
    desc: "Show stats of installed packages",
    usage: "$0 $1 <package-name>[@semver] [...]",
    args: "<packages string..>",
    exec: async (cmd: CommandNode) => {
      return new FynCli(await pickOptions(cmd)).stat(cmd.jsonMeta);
    }
  },
  outdated: {
    desc: "Check direct dependencies for newer versions",
    usage: "$0 $1 [package-name ...] [--json]",
    args: "[packages string..]",
    exec: async (cmd: CommandNode) => {
      const json = Boolean(cmd.jsonMeta.opts.json);
      const previousLogLevel = logger.logLevel;
      if (json) {
        // Machine-readable output must not be mixed with startup/config messages on stdout.
        cmd.jsonMeta.opts.logLevel = "none";
      }
      try {
        const config = await pickOptions(cmd);
        config.noStartupInfo = json;
        return await new FynCli(config).outdated(cmd.jsonMeta);
      } finally {
        if (json) logger.logLevel = previousLogLevel;
      }
    },
    options: {
      json: {
        alias: "j",
        args: "<flag boolean>",
        desc: "Output outdated dependencies as JSON"
      }
    }
  },
  audit: {
    desc: "Check for known security vulnerabilities",
    exec: async (cmd: CommandNode) => {
      return new FynCli(await pickOptions(cmd)).audit(cmd.jsonMeta);
    },
    options: {
      json: {
        alias: "j",
        args: "<flag boolean>",
        desc: "Output audit report as JSON"
      },
      omit: {
        args: "[types string..]",
        desc: "Dependency types to omit (dev, optional, peer)"
      },
      "audit-level": {
        args: "<level string>",
        desc: "Minimum severity level to report (info, low, moderate, high, critical)",
        argDefault: "info"
      },
      cache: {
        args: "<flag boolean>",
        desc: "use the audit cache (use --no-cache to fetch fresh data)",
        argDefault: "true"
      }
    }
  },
  run: {
    desc: "Run a npm script",
    args: "[script string] [args...]",
    alias: ["rum", "r"],
    usage: "$0 $1 <command> [args...] [-- <args>...]",
    exec: async (cmd: CommandNode, parsed?: ParseResult) => {
      try {
        const meta = cmd.jsonMeta;
        const runOpts = await pickOptions(cmd, !meta.opts.list);
        return await new FynCli(runOpts).run(meta, undefined, cmd, parsed);
      } catch (e) {
        const err = e as ScriptError;
        // Determine exit code from error
        // @npmcli/run-script uses err.code (exit code), not err.errno
        const exitCode = getRunExitCode(err);

        // Format and log the error cleanly
        if (err.event && err.script) {
          // This is a script execution error
          logger.error(chalk.red(`Script '${err.event}' failed${err.pkgid ? ` for ${err.pkgid}` : ""}`));
          if (err.path) {
            logger.error(chalk.dim(`  Location: ${err.path}`));
          }
          if (err.cmd && err.args) {
            logger.error(chalk.dim(`  Command: ${err.cmd} ${err.args.join(" ")}`));
          } else if (err.script) {
            logger.error(chalk.dim(`  Script: ${err.script}`));
          }
          if (typeof exitCode === "number") {
            logger.error(chalk.dim(`  Exit code: ${exitCode}`));
          }
          if (err.signal) {
            logger.error(chalk.dim(`  Signal: ${err.signal}`));
          }
        } else {
          // Generic error
          logger.error(chalk.red("Script execution failed:"));
          logger.error(err.message || err.toString());
          if (err.stack && CliLogger.Levels[logger.logLevel] <= CliLogger.Levels.debug) {
            logger.debug(err.stack);
          }
        }

        fynTil.exit(typeof exitCode === "number" ? exitCode : 1);
      }
    },
    options: {
      list: {
        desc: "list scripts",
        alias: "l",
        args: "<flag boolean>"
      },
      "if-present": {
        desc: "exit successfully when the script is missing",
        args: "<flag boolean>"
      }
    }
  },
  init: {
    desc: "initialize a package.json file",
    usage: "$0 $1 <command> [--yes]",
    exec: async (cmd: CommandNode) => {
      try {
        await runInitPackage(cmd.jsonMeta.opts.yes as boolean);
      } catch {
        process.exit(1);
      }
    },
    options: {
      yes: {
        alias: ["y"],
        desc: "skip prompt and use default values",
        args: "<flag boolean>"
      }
    }
  },

  "install-scripts": {
    desc: "Review which packages may run install scripts",
    subCommands: {
      ls: {
        desc: "List packages awaiting install-script review",
        alias: "list",
        options: {
          json: { args: "<flag boolean>", desc: "emit the list as JSON" }
        },
        async exec(cmd: CommandNode) {
          const cli = new FynCli(await pickOptions(cmd));
          return cli.installScripts("ls", cmd.jsonMeta);
        }
      },
      approve: {
        desc: "Allow packages to run their install scripts",
        args: "[packages string..]",
        options: {
          all: { args: "<flag boolean>", desc: "approve every package awaiting review" },
          local: {
            args: "<flag boolean>",
            desc: "write to this package's package.json instead of the monorepo's fynpo.json"
          }
        },
        async exec(cmd: CommandNode) {
          const cli = new FynCli(await pickOptions(cmd));
          return cli.installScripts("approve", cmd.jsonMeta);
        }
      },
      deny: {
        desc: "Deny packages outright - wins over any approval",
        args: "[packages string..]",
        options: {
          local: {
            args: "<flag boolean>",
            desc: "write to this package's package.json instead of the monorepo's fynpo.json"
          }
        },
        async exec(cmd: CommandNode) {
          const cli = new FynCli(await pickOptions(cmd));
          return cli.installScripts("deny", cmd.jsonMeta);
        }
      },
      prune: {
        desc: "Drop approvals for packages that are no longer installed",
        options: {
          local: {
            args: "<flag boolean>",
            desc: "write to this package's package.json instead of the monorepo's fynpo.json"
          }
        },
        async exec(cmd: CommandNode) {
          const cli = new FynCli(await pickOptions(cmd));
          return cli.installScripts("prune", cmd.jsonMeta);
        }
      }
    }
  },

  "prod-prune": {
    desc: "Remove non-runtime files from a production node_modules",
    usage: "$0 $1 [dir] [--max-kb <n>] [--max-files <n>] [--force]",
    args: "[dir string]",
    exec: async (cmd: CommandNode) => {
      return new FynCli(await pickOptions(cmd)).prodPrune(cmd.jsonMeta);
    },
    options: {
      "max-kb": {
        args: "<kb number>",
        desc: "Fail when the pruned tree exceeds this many kB",
        argDefault: "0"
      },
      "max-files": {
        args: "<count number>",
        desc: "Fail when the pruned tree exceeds this many files",
        argDefault: "0"
      },
      force: {
        args: "<flag boolean>",
        desc: "Prune even if the tree is not from a production install"
      }
    }
  },
  "prune-cache": {
    desc: "Remove packages not used recently from fyn's caches",
    usage: "$0 $1 [--older-than <days>] [--dry-run]",
    exec: async (cmd: CommandNode) => {
      return new FynCli(await pickOptions(cmd)).pruneCache(cmd.jsonMeta);
    },
    options: {
      "older-than": {
        args: "<days string>",
        desc: "Remove entries not used for this many days, such as 30 or 30d",
        argDefault: "30d"
      },
      "dry-run": {
        args: "<flag boolean>",
        desc: "Show what would be removed, without removing it"
      }
    }
  },
  "sync-local": {
    desc: "Refresh locally linked package files",
    alias: "sl",
    async exec(cmd: CommandNode) {
      try {
        const opts = await pickOptions(cmd, true);
        const cli = new FynCli(opts);
        return cli.syncLocalLinks();
      } catch {
        process.exit(1);
      }
    }
  },

  global: {
    desc: "Manage global packages",
    options: {
      tag: { args: "<tag string>", desc: "Operate on specific installed tag (e.g., g1, g2)" }
    },
    subCommands: {
      add: {
        desc: "Install packages globally",
        args: "<packages string..>",
        options: {
          "dir": { args: "<dir string>", desc: "Directory for global packages (default: ~/.fyn/global)" },
          "yes": { alias: "y", desc: "Auto-confirm all prompts" },
          "new-tag": { args: "<flag boolean>", desc: "Install as new tag even if same version exists" }
        },
        async exec(cmd: CommandNode) {
          const fynGlobal = await makeFynGlobal(cmd, { yes: cmd.opts?.yes });
          const packages = (cmd.args?.packages as string[]) || [];

          if (packages.length === 0) {
            logger.error("No packages specified");
            fynTil.exit(1);
          }

          for (const pkg of packages) {
            try {
              await fynGlobal.installGlobalPackage(pkg, {
                newTag: cmd.opts?.newTag as boolean | undefined
              });
            } catch (err) {
              logger.error(`Failed to install ${pkg}: ${(err as Error).message}`);
              fynTil.exit(1);
            }
          }
          await fynGlobal.pruneStore();
        }
      },

      remove: {
        desc: "Remove global package [name[@semver]]",
        alias: "rm",
        args: "[package string]",
        options: {
          dir: {
            args: "<dir string>",
            desc: "Directory for global packages (default: ~/.fyn/global)"
          },
          yes: { alias: "y", desc: "Auto-confirm all prompts" }
        },
        async exec(cmd: CommandNode) {
          const fynGlobal = await makeFynGlobal(cmd, { yes: cmd.opts?.yes });
          const packageSpec = cmd.args?.package as string | undefined;

          if (!packageSpec && !fynGlobal.tag) {
            logger.error("No package specified");
            logger.info("Usage: fyn global remove <name>[@<version>]");
            logger.info("   Or: fyn global --tag=<tag> remove");
            fynTil.exit(1);
          }

          const removed = await fynGlobal.removeGlobalPackage(packageSpec);
          if (!removed) {
            fynTil.exit(1);
          }
          await fynGlobal.pruneStore();
        }
      },

      link: {
        desc: "Link (activate) a specific version",
        args: "[package string]",
        options: {
          dir: {
            args: "<dir string>",
            desc: "Directory for global packages (default: ~/.fyn/global)"
          }
        },
        async exec(cmd: CommandNode) {
          const fynGlobal = await makeFynGlobal(cmd);
          const packageSpec = cmd.args?.package as string | undefined;

          if (!packageSpec && !fynGlobal.tag) {
            logger.error("No package specified");
            logger.info("Usage: fyn global link <name>@<version>");
            logger.info("   Or: fyn global --tag=<tag> link");
            fynTil.exit(1);
          }

          const linked = await fynGlobal.linkPackageVersion(packageSpec);
          if (!linked) {
            fynTil.exit(1);
          }
        }
      },

      list: {
        desc: "List globally installed packages",
        alias: "ls",
        args: "[name string]",
        options: {
          dir: {
            args: "<dir string>",
            desc: "Directory for global packages (default: ~/.fyn/global)"
          }
        },
        async exec(cmd: CommandNode) {
          const fynGlobal = await makeFynGlobal(cmd);
          await fynGlobal.listGlobalPackages(cmd.args?.name as string | undefined);
        }
      },

      update: {
        desc: "Update a global package",
        args: "[package string]",
        options: {
          dir: {
            args: "<dir string>",
            desc: "Directory for global packages (default: ~/.fyn/global)"
          }
        },
        async exec(cmd: CommandNode) {
          const fynGlobal = await makeFynGlobal(cmd);
          const packageSpec = cmd.args?.package as string | undefined;

          const updated = await fynGlobal.updateGlobalPackage(packageSpec);
          if (!updated) {
            fynTil.exit(1);
          }
          await fynGlobal.pruneStore();
        }
      },

      use: {
        desc: "Switch to Node version's global packages",
        args: "[version string]",
        options: {
          dir: {
            args: "<dir string>",
            desc: "Directory for global packages (default: ~/.fyn/global)"
          }
        },
        async exec(cmd: CommandNode) {
          const fynGlobal = await makeFynGlobal(cmd);
          await fynGlobal.useNodeVersion(cmd.args?.version as string | undefined);
        }
      },

      cleanup: {
        desc: "Remove all non-linked versions of a package",
        args: "[package string]",
        options: {
          dir: {
            args: "<dir string>",
            desc: "Directory for global packages (default: ~/.fyn/global)"
          }
        },
        async exec(cmd: CommandNode) {
          const fynGlobal = await makeFynGlobal(cmd);
          const packageName = cmd.args?.package as string | undefined;

          const removed = await fynGlobal.cleanupPackage(packageName);
          if (removed === 0) {
            logger.info("Nothing to clean up");
          } else {
            logger.info(`Cleaned up ${removed} version${removed > 1 ? "s" : ""}`);
          }
          await fynGlobal.pruneStore();
        }
      },

      "setup-path": {
        desc: "Show PATH setup instructions",
        options: {
          dir: {
            args: "<dir string>",
            desc: "Directory for global packages (default: ~/.fyn/global)"
          }
        },
        async exec(cmd: CommandNode) {
          const fynGlobal = await makeFynGlobal(cmd);
          await fynGlobal.showPathSetup();
        }
      }
    }
  }
};

const createNixClap = (
  handlers: NixClapConfig["handlers"] = {}
): NixClap => {
  const nc = new NixClap({
    name: myPkg.name,
    usage: "$0 [options] <command>",
    handlers: handlers,
    defaultCommand: "install", // Run install when no command is given (e.g., `fyn` or `fyn --verbose`)
    unknownCommandFallback: "run", // Make `fyn <script>` behave like `fyn run <script>`
    helpZebra: true // Enable zebra striping for better readability on wide terminals
  });
  nc.version(myPkg.version);
  return nc;
};

const run = async (
  args?: string[],
  start?: number,
  tryRun = true
): Promise<void> => {
  fynTil.resetFynpo();

  if (start === undefined && args !== undefined) {
    start = 0;
  }

  const handlers: NixClapConfig["handlers"] = {
    "parse-fail": (parsed?: ParseResult) => {
      if (!parsed) return;
      // In v2, check errorNodes instead of commands
      const hasCommands =
        parsed.command &&
        parsed.command.jsonMeta &&
        Object.keys(parsed.command.jsonMeta.subCommands || {}).length > 0;
      if (
        !hasCommands &&
        parsed.errorNodes &&
        parsed.errorNodes.length > 0 &&
        parsed.errorNodes[0].error.message.includes("Unknown command")
      ) {
        // Skip exec for unknown commands
        return;
      } else {
        // Get the NixClap instance from the parsed result
        type CommandWithNixClap = CommandNode & { _nixClap?: NixClap };
        const nc = (parsed.command as CommandWithNixClap)?._nixClap;
        if (nc && nc.showError) {
          nc.showError(parsed.errorNodes?.[0]?.error);
        }
      }
    },
    "unknown-option": () => {}
    // No "no-action" handler needed - defaultCommand handles running install when no command is given
  };

  const nc = createNixClap(handlers);
  nc.init2({
    options,
    subCommands: commands
  });

  const parsed = await nc.parseAsync(args, start);

  if (!tryRun || !parsed.errorNodes || parsed.errorNodes.length === 0) {
    return;
  }

  // Check if we should try to inject "run" command
  const hasCommands =
    parsed.command &&
    parsed.command.jsonMeta &&
    Object.keys(parsed.command.jsonMeta.subCommands || {}).length > 0;
  if (parsed.errorNodes && !hasCommands) {
    const x = start === undefined ? 2 : start;
    const args2 = (args || process.argv).slice();
    args2.splice(x, 0, "run");

    const nc2 = createNixClap();
    nc2.init2({
      options,
      subCommands: commands
    });
    await nc2.parseAsync(args2, x);
  } else {
    nc.showError(parsed.errorNodes?.[0]?.error);
  }
};

const fun = (): Promise<void> => {
  const argv = process.argv.slice();

  argv.splice(2, 0, "run");

  return run(argv, 2, false);
};

const nodeGyp = (): void => {
  import("node-gyp/bin/node-gyp");
};

export { run, fun, nodeGyp, getRunExitCode, pickEnvOptions, setLockfile, hardLinkDir, reportFynpoLoadError, getAuditFilePath };
export default { run, fun, nodeGyp, getRunExitCode, pickEnvOptions, setLockfile, hardLinkDir, reportFynpoLoadError, getAuditFilePath };
