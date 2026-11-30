#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { constants as fsConstants, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const PLUGIN_NAME = "agy-fast";
const EXPECTED_MCP_TOOLS = [
  "batch_search",
  "apply_edits",
  "read_slices",
  "quick_outline",
  "run_checks",
];
const SUPPORTED_MCP_CONFIG_HOSTS = [
  "mcp-only",
  "json",
  "generic",
  "antigravity",
];
const MAX_LOCAL_RULE_BYTES = 256 * 1024;
const SPILL_FILENAME_RE = /^spill-\d+-[a-z0-9_-]+-[0-9a-f]+\.txt$/;
const SPILL_TTL_MS = 24 * 60 * 60 * 1000;
const SPILL_SCAN_MAX_ENTRIES = 200;
const SPILL_CONFIG_MAX_BYTES = 64 * 1024;
const SPILL_DISABLED_VALUES = new Set(["0", "off", "false", "no"]);
const STAGING_DIR_RE = /^staging-\d+-\d+$/;
const CACHE_TMP_FILE_RE = /^(?:config|update-state)\.json\.tmp\.\d+\.\d+(?:\.\d+)?$/;
const INSTALL_STATE_TMP_RE = /^update-state\.json\.tmp\.\d+\.\d+(?:\.\d+)?$/;

const RUNTIME_FILES = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "rules/AGENTS.md",
  "assets/logo.svg",
  "dist/mcp-server.mjs",
  "dist/session-start.mjs",
  "dist/benchmark.mjs",
  "dist/updater.mjs",
  "scripts/install.mjs",
  "LICENSE",
];

const OPTIONAL_DOC_FILES = [
  "assets/logo-light.svg",
  "assets/logo-dark.svg",
  "assets/architecture-light.svg",
  "assets/architecture-dark.svg",
  "assets/architecture-zh-light.svg",
  "assets/architecture-zh-dark.svg",
  "README.md",
  "README.zh-CN.md",
  "README.zh-TW.md",
  "CHANGELOG.md",
  "docs/ANALYSIS_REPORT.md",
  "docs/ANALYSIS_REPORT.zh-CN.md",
  "docs/SAFETY_MONITOR_ANALYSIS.md",
  "docs/SAFETY_MONITOR_ANALYSIS.zh-CN.md",
];

function getHomeDir() {
  if (process.platform === "win32") {
    const driveHome =
      process.env.HOMEDRIVE && process.env.HOMEPATH
        ? `${process.env.HOMEDRIVE}${process.env.HOMEPATH}`
        : "";
    return process.env.USERPROFILE || driveHome || process.env.HOME || os.homedir();
  }
  return process.env.HOME || process.env.USERPROFILE || os.homedir();
}

function compareSemverSimple(a, b) {
  const pa = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(a || "").trim());
  const pb = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(b || "").trim());
  if (!pa || !pb) return null;
  for (let i = 1; i <= 3; i++) {
    const na = Number.parseInt(pa[i], 10);
    const nb = Number.parseInt(pb[i], 10);
    if (na !== nb) return na > nb ? 1 : -1;
  }
  return 0;
}

function getGlobalPluginDir() {
  return path.join(getHomeDir(), ".gemini", "config", "plugins", PLUGIN_NAME);
}

function getUpdaterCacheDir() {
  const custom = process.env.AGY_FAST_CACHE_DIR?.trim();
  return custom
    ? path.resolve(custom)
    : path.join(getHomeDir(), ".gemini", "cache", PLUGIN_NAME);
}

async function getUpdaterStatePath(targetDir) {
  const custom = process.env.AGY_FAST_CACHE_DIR?.trim();
  const cacheDir = getUpdaterCacheDir();
  if (custom || !targetDir || !String(targetDir).trim()) {
    return path.join(cacheDir, "update-state.json");
  }
  const canonTarget = toComparePath(await canonicalizeExistingPath(targetDir));
  const canonDefault = toComparePath(await canonicalizeExistingPath(getGlobalPluginDir()));
  if (canonTarget === canonDefault) {
    return path.join(cacheDir, "update-state.json");
  }
  const installKey = crypto
    .createHash("sha256")
    .update(canonTarget)
    .digest("hex")
    .slice(0, 16);
  return path.join(cacheDir, "installs", installKey, "update-state.json");
}

async function readJsonSafe(filePath) {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function getEnvValue(env, key, platform = process.platform) {
  const direct = env[key];
  if (direct !== undefined) return direct;
  if (platform === "win32") {
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === lower) return v;
    }
  }
  return undefined;
}

function hasUnsafeControlChars(p) {
  return p.includes("\n") || p.includes("\r") || p.includes("\0");
}

function getPrivateHomeDir(env = process.env, platform = process.platform) {
  if (platform === "win32") {
    const userProfile = getEnvValue(env, "USERPROFILE", platform)?.trim();
    if (userProfile) return userProfile;
    const drive = getEnvValue(env, "HOMEDRIVE", platform);
    const homePath = getEnvValue(env, "HOMEPATH", platform);
    const driveHome = drive && homePath ? `${drive}${homePath}`.trim() : "";
    if (driveHome) return driveHome;
    const home = getEnvValue(env, "HOME", platform)?.trim();
    if (home) return home;
  } else {
    const home = env.HOME?.trim() || env.USERPROFILE?.trim();
    if (home) return home;
  }
  try {
    const fallback = os.homedir()?.trim();
    return fallback || null;
  } catch {
    return null;
  }
}

function resolveSpillCachePaths(env = process.env, platform = process.platform) {
  const customCache = getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim();
  if (customCache) {
    if (hasUnsafeControlChars(customCache)) return null;
    const cacheDir = path.resolve(customCache);
    const spillDir = path.join(cacheDir, "spills");
    return { cacheDir, spillDir, strictDirs: [cacheDir, spillDir] };
  }

  const geminiHome = getEnvValue(env, "GEMINI_HOME", platform)?.trim();
  if (geminiHome) {
    if (hasUnsafeControlChars(geminiHome)) return null;
    const base = path.resolve(geminiHome);
    const cacheParent = path.join(base, "cache");
    const cacheDir = path.join(cacheParent, PLUGIN_NAME);
    const spillDir = path.join(cacheDir, "spills");
    return { cacheDir, spillDir, strictDirs: [base, cacheParent, cacheDir, spillDir] };
  }

  const home = getPrivateHomeDir(env, platform);
  if (!home || hasUnsafeControlChars(home)) return null;
  const base = path.join(path.resolve(home), ".gemini");
  const cacheParent = path.join(base, "cache");
  const cacheDir = path.join(cacheParent, PLUGIN_NAME);
  const spillDir = path.join(cacheDir, "spills");
  return { cacheDir, spillDir, strictDirs: [cacheParent, cacheDir, spillDir] };
}

function parseSpillFlagValue(raw) {
  const normalized = String(raw ?? "").trim().toLowerCase();
  if (normalized === "on" || normalized === "true" || normalized === "1") return true;
  if (normalized === "off" || normalized === "false" || normalized === "0") return false;
  return null;
}

function parseSpillConfigValue(val) {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const normalized = val.trim().toLowerCase();
    if (!normalized) return null;
    if (SPILL_DISABLED_VALUES.has(normalized)) return false;
    if (
      normalized === "1" ||
      normalized === "on" ||
      normalized === "true" ||
      normalized === "yes"
    ) {
      return true;
    }
  }
  return null;
}

function isOwnedByCurrentUser(st) {
  if (process.platform === "win32") return true;
  if (typeof process.getuid !== "function") return true;
  return st.uid === process.getuid();
}

function formatSpillByteSize(bytes) {
  const safe = Number.isFinite(bytes) && bytes > 0 ? Math.trunc(bytes) : 0;
  if (safe < 1024) return `${safe} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDisplayPath(rawPath) {
  const home = getPrivateHomeDir(process.env, process.platform);
  if (!home) return rawPath;
  const resolvedHome = path.resolve(home);
  const resolvedPath = path.resolve(rawPath);
  if (toComparePath(resolvedPath) === toComparePath(resolvedHome)) {
    return "~";
  }
  const homePrefix = resolvedHome.endsWith(path.sep)
    ? resolvedHome
    : `${resolvedHome}${path.sep}`;
  if (toComparePath(resolvedPath).startsWith(toComparePath(homePrefix))) {
    return `~${path.sep}${resolvedPath.slice(homePrefix.length)}`;
  }
  return resolvedPath;
}

async function readSafeCacheConfigJson(safeCacheDir) {
  const configPath = path.join(safeCacheDir, "config.json");
  const st = await lstatSafe(configPath);
  if (!st || st.isSymbolicLink() || !st.isFile() || !isOwnedByCurrentUser(st)) {
    return null;
  }
  if (st.size > SPILL_CONFIG_MAX_BYTES) {
    return null;
  }
  const noFollow =
    process.platform !== "win32" && typeof fsConstants.O_NOFOLLOW === "number"
      ? fsConstants.O_NOFOLLOW
      : 0;
  let fh;
  try {
    fh = await fs.open(configPath, fsConstants.O_RDONLY | noFollow);
    const fdStat = await fh.stat();
    if (
      !fdStat.isFile() ||
      !isOwnedByCurrentUser(fdStat) ||
      fdStat.size > SPILL_CONFIG_MAX_BYTES
    ) {
      return null;
    }
    const chunks = [];
    const scratch = Buffer.allocUnsafe(4096);
    let total = 0;
    while (true) {
      const { bytesRead } = await fh.read(scratch, 0, scratch.length, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > SPILL_CONFIG_MAX_BYTES) return null;
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    const raw = Buffer.concat(chunks, total).toString("utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
}

async function writeUpdaterConfigFile(patch) {
  const cacheDir = getUpdaterCacheDir();
  const cacheStat = await lstatSafe(cacheDir);
  if (cacheStat && (cacheStat.isSymbolicLink() || !cacheStat.isDirectory())) {
    throw new Error(
      `Refusing to write agy-fast config: cache path ${cacheDir} is a symlink or not a directory.`,
    );
  }
  const cfgPath = path.join(cacheDir, "config.json");
  await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const existing = (await readJsonSafe(cfgPath)) || {};
  const merged = { ...existing, ...patch };
  const tmpPath = `${cfgPath}.tmp.${process.pid}.${Date.now()}`;
  await fs.writeFile(tmpPath, `${JSON.stringify(merged, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    await fs.rename(tmpPath, cfgPath);
  } catch {
    try {
      const cfgStat = await lstatSafe(cfgPath);
      if (cfgStat?.isSymbolicLink()) {
        throw new Error(`Refusing to overwrite symlinked config file: ${cfgPath}`);
      }
      await fs.copyFile(tmpPath, cfgPath);
    } finally {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
    }
  }
  return { cfgPath, config: merged };
}

function parseArgs(argv) {
  const args = argv.slice(2);
  let command = "install";
  let targetDir = "";
  let projectDir = "";
  let useLink = false;
  let skipEnable = false;
  let skipAcp = false;
  let quiet = false;
  let showHelp = false;
  let checkOnly = false;
  let promptUpdate = false;
  let skipVersion = "";
  let force = false;
  let autoUpdate = "";
  let intervalHours = null;
  let channel = "";
  let repoUrl = "";
  let editsFormat = "";
  let toolLoading = "";
  let spill = null;
  let purge = false;
  let mcpHost = "";
  let mcpToolsRaw = null;
  let schemaCompat = "";
  let printRules = false;

  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-h" || a === "--help") {
      showHelp = true;
    } else if (a === "--link") {
      useLink = true;
    } else if (a === "--no-enable") {
      skipEnable = true;
    } else if (a === "--no-acp") {
      skipAcp = true;
    } else if (a === "--quiet" || a === "-q") {
      quiet = true;
    } else if (a === "--check") {
      checkOnly = true;
    } else if (a === "--prompt" || a === "--interactive" || a === "-i") {
      promptUpdate = true;
    } else if (a === "--skip-version") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error(
          "Missing version after --skip-version (expected e.g. 0.3.0 or 'none' to clear)",
        );
      }
      skipVersion = args[++i].trim();
    } else if (a === "--force") {
      force = true;
    } else if (a === "--auto-update") {
      const next = args[i + 1];
      if (!next || !["auto", "notify", "off"].includes(next.toLowerCase())) {
        throw new Error("Invalid value after --auto-update (expected: auto | notify | off)");
      }
      autoUpdate = args[++i].toLowerCase();
    } else if (a === "--interval") {
      const next = args[i + 1];
      const parsed = Number.parseFloat(next || "");
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > 720) {
        throw new Error("Invalid value after --interval (expected hours between 1 and 720)");
      }
      intervalHours = parsed;
      i++;
    } else if (a === "--channel") {
      const next = args[i + 1];
      if (!next || !["release", "main"].includes(next.toLowerCase())) {
        throw new Error("Invalid value after --channel (expected: release | main)");
      }
      channel = args[++i].toLowerCase();
    } else if (a === "--repo") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing repository URL after --repo");
      }
      repoUrl = args[++i];
    } else if (a === "--edits-format") {
      const next = args[i + 1];
      if (!next || !["auto", "array", "string"].includes(next.toLowerCase())) {
        throw new Error(
          "Invalid value after --edits-format (expected: auto | array | string)",
        );
      }
      editsFormat = args[++i].toLowerCase();
    } else if (a === "--tool-loading") {
      const next = args[i + 1];
      if (!next || !["eager", "lazy"].includes(next.toLowerCase())) {
        throw new Error(
          "Invalid value after --tool-loading (expected: eager | lazy)",
        );
      }
      toolLoading = args[++i].toLowerCase();
    } else if (a === "--spill" || a.startsWith("--spill=")) {
      const isEq = a.startsWith("--spill=");
      const next = isEq ? a.slice("--spill=".length) : args[i + 1];
      if (!next || (!isEq && next.startsWith("-"))) {
        throw new Error(
          "Missing value after --spill (expected: on | off | true | false | 1 | 0)",
        );
      }
      if (!isEq) i++;
      const parsedSpill = parseSpillFlagValue(next);
      if (parsedSpill === null) {
        throw new Error(
          `Invalid value after --spill '${next}' (expected: on | off | true | false | 1 | 0)`,
        );
      }
      spill = parsedSpill;
    } else if (a === "--purge") {
      purge = true;
    } else if (a === "--host" || a.startsWith("--host=")) {
      const next = a.startsWith("--host=") ? a.slice("--host=".length) : args[i + 1];
      if (!next || (!a.startsWith("--host=") && next.startsWith("-"))) {
        throw new Error(
          `Missing value after --host (expected: ${SUPPORTED_MCP_CONFIG_HOSTS.join(" | ")})`,
        );
      }
      if (!a.startsWith("--host=")) i++;
      const normalizedHost = next.trim().toLowerCase();
      if (!SUPPORTED_MCP_CONFIG_HOSTS.includes(normalizedHost)) {
        throw new Error(
          `Invalid value after --host '${next}' (expected: ${SUPPORTED_MCP_CONFIG_HOSTS.join(" | ")})`,
        );
      }
      mcpHost = normalizedHost;
    } else if (a === "--tools" || a.startsWith("--tools=")) {
      const next = a.startsWith("--tools=") ? a.slice("--tools=".length) : args[i + 1];
      if (next === undefined || (!a.startsWith("--tools=") && next.startsWith("-"))) {
        throw new Error(
          `Missing value after --tools (valid tools: ${EXPECTED_MCP_TOOLS.join(", ")})`,
        );
      }
      if (!a.startsWith("--tools=")) i++;
      mcpToolsRaw = next;
    } else if (a === "--schema-compat" || a.startsWith("--schema-compat=")) {
      const next = a.startsWith("--schema-compat=")
        ? a.slice("--schema-compat=".length)
        : args[i + 1];
      if (!next || (!a.startsWith("--schema-compat=") && next.startsWith("-"))) {
        throw new Error(
          "Missing value after --schema-compat (expected: standard | minimal)",
        );
      }
      if (!a.startsWith("--schema-compat=")) i++;
      const normalizedCompat = next.trim().toLowerCase();
      if (!["standard", "minimal"].includes(normalizedCompat)) {
        throw new Error(
          `Invalid value after --schema-compat '${next}' (expected: standard | minimal)`,
        );
      }
      schemaCompat = normalizedCompat;
    } else if (a === "--rules") {
      printRules = true;
    } else if (a === "--target") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing directory path after --target");
      }
      targetDir = path.resolve(args[++i]);
    } else if (a === "--project") {
      const next = args[i + 1];
      if (next && !next.startsWith("-")) {
        projectDir = path.resolve(args[++i]);
      } else {
        projectDir = process.cwd();
      }
    } else if (!a.startsWith("-")) {
      positional.push(a);
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }

  if (positional.length > 1) {
    throw new Error(
      `Unexpected extra argument: '${positional[1]}'. Run with --help for usage.`,
    );
  }
  if (positional.length === 1) {
    command = positional[0];
  }

  const isCustomTarget = Boolean(targetDir);
  if (!targetDir) {
    targetDir = projectDir
      ? path.join(projectDir, ".agents", "plugins", PLUGIN_NAME)
      : getGlobalPluginDir();
  }

  return {
    command,
    targetDir,
    isProject: Boolean(projectDir),
    isCustomTarget,
    useLink,
    skipEnable,
    skipAcp,
    quiet,
    showHelp,
    checkOnly,
    promptUpdate,
    skipVersion,
    force,
    autoUpdate,
    intervalHours,
    channel,
    repoUrl,
    editsFormat,
    toolLoading,
    spill,
    purge,
    mcpHost,
    mcpToolsRaw,
    schemaCompat,
    printRules,
  };
}

function printHelp() {
  console.log(`agy-fast installer

Usage:
  node scripts/install.mjs [command] [options]

Commands:
  install      Install agy-fast plugin (default)
  update       Check for and apply plugin updates from GitHub releases
  config       View or persist auto-update preferences
  mcp-config   Print standard MCP JSON config snippet (or generic rules via --rules)
  uninstall    Remove installed agy-fast plugin
  status       Check installation and run live health checks
  doctor       Alias for status
  mcp          Start standalone MCP stdio server (forwards extra args)

Options:
  --project [dir]               Install/update <dir>/.agents/plugins/agy-fast
  --target <dir>                Use a custom plugin directory
  --link                        Create a symlink to this repository (dev mode)
  --no-enable                   Skip running 'agy plugin enable agy-fast'
  --no-acp                      Skip syncing isolated T3 Code ACP / GEMINI_HOME profiles
  --check                       (update) Check for newer versions without applying
  --prompt, --interactive, -i   (update) Check GitHub and ask before updating ([y]es/[n]o/[s]kip)
  --skip-version <ver|none>     (update) Skip notifications/auto-updates for a version ('none' clears)
  --force                       (update) Re-apply even if already on the same version
  --auto-update notify|auto|off Configure background update mode (default notify)
  --interval <hours>            Configure background check interval in hours (default 4)
  --channel release|main        Configure update channel (default release)
  --repo <url>                  Override git repository URL for updates
  --edits-format auto|array|string
                                Configure apply_edits.edits schema preference (default auto)
  --tool-loading eager|lazy     Configure MCP tool loading mode in mcp_config.json (default eager)
  --spill on|off                Save >8.8 KB tool outputs to private spill cache (default on)
  --purge                       (uninstall) Also remove agy-fast private cache, config, and spill files
  --host <target>               (mcp-config) Target JSON format: mcp-only | json | generic | antigravity
  --schema-compat standard|minimal
                                (mcp-config) Include --schema-compat=minimal in emitted args
  --tools <list>                (mcp-config) Comma-separated tool subset for server args and rules
  --rules                       (mcp-config) Print host-agnostic Markdown routing rules
  -h, --help                    Show this help
`);
}

function checkNodeVersion() {
  const major = Number.parseInt(process.versions.node.split(".")[0] || "0", 10);
  if (major < 20) {
    throw new Error(
      `Node.js >= 20 is required (current version: v${process.versions.node})`,
    );
  }
  return process.versions.node;
}

function spawnCliSync(bin, args, opts = {}) {
  const baseOpts = { windowsHide: true, ...opts };
  const direct = spawnSync(bin, args, baseOpts);
  if (process.platform !== "win32" || direct.error?.code !== "ENOENT") {
    return direct;
  }
  const whereRes = spawnSync("where.exe", [bin], {
    encoding: "utf8",
    timeout: 2000,
    windowsHide: true,
  });
  if (whereRes.error || whereRes.status !== 0) {
    return direct;
  }
  const candidates = (whereRes.stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const resolved = candidates.find((p) => /\.(exe|cmd|bat)$/i.test(p));
  if (!resolved) {
    return direct;
  }
  if (/\.exe$/i.test(resolved)) {
    return spawnSync(resolved, args, baseOpts);
  }
  const quoteWin = (s) => `"${String(s).replace(/"/g, '""')}"`;
  const cmdLine = [quoteWin(resolved), ...args.map(quoteWin)].join(" ");
  return spawnSync("cmd.exe", ["/d", "/s", "/c", `"${cmdLine}"`], {
    ...baseOpts,
    windowsVerbatimArguments: true,
  });
}

function hasCommand(bin, args = ["--version"]) {
  const res = spawnCliSync(bin, args, {
    stdio: "ignore",
    timeout: 3000,
  });
  return !res.error && res.status === 0;
}

async function pathExists(p) {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function lstatSafe(p) {
  try {
    return await fs.lstat(p);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return null;
    }
    throw err;
  }
}

function toComparePath(p) {
  const normalized = path.resolve(p);
  return process.platform === "win32" || process.platform === "darwin"
    ? normalized.toLowerCase()
    : normalized;
}

async function canonicalizeExistingPath(p) {
  const resolved = path.resolve(p);
  const tail = [];
  let cur = resolved;
  while (true) {
    try {
      const real = await fs.realpath(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
        return resolved;
      }
      const parent = path.dirname(cur);
      if (parent === cur) {
        return resolved;
      }
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

async function canonicalizeEntryComparePath(p) {
  const resolved = path.resolve(p);
  const stat = await lstatSafe(resolved);
  if (stat && !stat.isSymbolicLink()) {
    return toComparePath(await canonicalizeExistingPath(resolved));
  }
  const parent = path.dirname(resolved);
  if (parent === resolved) {
    return toComparePath(resolved);
  }
  const realParent = await canonicalizeExistingPath(parent);
  return toComparePath(path.join(realParent, path.basename(resolved)));
}

function isStrictAncestorPath(ancestorPath, descendantPath) {
  const rel = path.relative(ancestorPath, descendantPath);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

async function assertRemovableTarget(targetPath, stat) {
  if (!stat || stat.isSymbolicLink()) {
    return;
  }
  if (!stat.isDirectory()) {
    throw new Error(
      `Refusing to delete ${targetPath}: target exists and is not an ${PLUGIN_NAME} directory or symlink.`,
    );
  }
  const entries = await fs.readdir(targetPath);
  if (entries.length === 0) {
    return;
  }
  const manifest = await readJsonSafe(path.join(targetPath, "plugin.json"));
  if (manifest?.name !== PLUGIN_NAME) {
    throw new Error(
      `Refusing to delete non-empty directory ${targetPath}: missing plugin.json with name "${PLUGIN_NAME}".`,
    );
  }
}

async function removeTargetPath(targetPath, stat, { quiet = false } = {}) {
  if (!stat) {
    return;
  }
  if (stat.isSymbolicLink()) {
    await fs.unlink(targetPath);
    return;
  }
  if (stat.isDirectory()) {
    // Evacuate via atomic same-parent rename first so an EBUSY/EPERM lock fails before deleting any file.
    const trashPath = path.join(
      path.dirname(targetPath),
      `.${path.basename(targetPath)}.agy-trash-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    await fs.rename(targetPath, trashPath);
    try {
      await fs.rm(trashPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (rmErr) {
      // Target path is already vacated atomically; warn instead of misclassifying post-rename cleanup errors as a target lock.
      if (!quiet) {
        console.warn(
          `Warning: removed ${targetPath}, but failed to clean up temporary staging directory ${trashPath}: ${rmErr instanceof Error ? rmErr.message : String(rmErr)}`,
        );
      }
    }
    return;
  }
  await fs.rm(targetPath, { force: true });
}

async function verifyMcpServerLive(mcpScriptPath) {
  const cleanMcpEnv = { ...process.env };
  delete cleanMcpEnv.AGY_FAST_TOOLS;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mcpScriptPath], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: cleanMcpEnv,
    });

    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("MCP server smoke test timed out after 5s"));
    }, 5000);
    timer.unref();

    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const lines = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (lines.length < 2) {
        reject(
          new Error(
            `MCP server returned incomplete response (exit ${code}): ${stderr || stdout}`,
          ),
        );
        return;
      }
      try {
        const initResp = JSON.parse(lines[0]);
        const listResp = JSON.parse(lines[1]);
        const tools = listResp?.result?.tools;
        if (!initResp?.result?.serverInfo || !Array.isArray(tools)) {
          reject(new Error("Invalid MCP JSON-RPC responses"));
          return;
        }
        const applyEditsTool = tools.find((t) => t.name === "apply_edits");
        const applyEditsSchemaType =
          applyEditsTool?.inputSchema?.properties?.edits?.type || "unknown";
        resolve({
          protocolVersion: initResp.result.protocolVersion,
          tools: tools.map((t) => t.name),
          applyEditsSchemaType,
        });
      } catch (err) {
        reject(err);
      }
    });

    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "agy-fast-doctor", version: "1.0" },
        },
      }) + "\n",
    );
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n",
    );
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n",
    );
    child.stdin.end();
  });
}

async function verifySessionStartLive(hookScriptPath, sampleWorkspace) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookScriptPath], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, AGY_FAST_AUTO_UPDATE: "off" },
    });
    let stdout = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("SessionStart hook smoke test timed out after 5s"));
    }, 5000);
    timer.unref();

    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`SessionStart hook exited with code ${code}`));
        return;
      }
      try {
        const parsed = JSON.parse(stdout.trim());
        const msg = parsed?.injectSteps?.[0]?.systemMessage?.systemMessage || "";
        resolve({
          durationMs: Date.now() - start,
          bytes: Buffer.byteLength(msg, "utf8"),
        });
      } catch (err) {
        reject(err);
      }
    });

    child.stdin.end(
      JSON.stringify({
        cwd: sampleWorkspace,
        workspacePaths: [sampleWorkspace],
        hookEventName: "SessionStart",
      }),
    );
  });
}

async function assertSourceFilesPresent(srcRoot) {
  for (const rel of RUNTIME_FILES) {
    const src = path.join(srcRoot, rel);
    if (!(await pathExists(src))) {
      throw new Error(
        `Missing required file: ${rel}. Run 'npm run build' first if installing from source.`,
      );
    }
  }
}

async function copyRuntimeFiles(srcRoot, dstRoot) {
  await assertSourceFilesPresent(srcRoot);
  await fs.mkdir(dstRoot, { recursive: true });
  const toCopy = [...RUNTIME_FILES];
  for (const opt of OPTIONAL_DOC_FILES) {
    if (await pathExists(path.join(srcRoot, opt))) {
      toCopy.push(opt);
    }
  }
  for (const rel of toCopy) {
    const src = path.join(srcRoot, rel);
    const dst = path.join(dstRoot, rel);
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.copyFile(src, dst);
  }
}

function isLockedTargetError(err) {
  const code = err?.code;
  return code === "EBUSY" || code === "EPERM";
}

function formatLockedTargetError(targetPath, err) {
  const code = err?.code || "LOCKED";
  return new Error(
    `Cannot replace ${targetPath} (${code}): target is in use by a running MCP host process. Close the running host/MCP process and retry.`,
  );
}

async function syncRuntimeFilesAtomically(srcRoot, dstRoot) {
  await assertSourceFilesPresent(srcRoot);
  await fs.mkdir(dstRoot, { recursive: true });
  // Sync plugin.json LAST so a partial failure never advances the installed version marker
  // while dist/*.mjs remain on the previous version.
  const runtimeWithoutManifest = RUNTIME_FILES.filter((rel) => rel !== "plugin.json");
  const toCopy = [...runtimeWithoutManifest];
  for (const opt of OPTIONAL_DOC_FILES) {
    if (await pathExists(path.join(srcRoot, opt))) {
      toCopy.push(opt);
    }
  }
  toCopy.push("plugin.json");

  let seq = 0;
  for (const rel of toCopy) {
    const src = path.join(srcRoot, rel);
    const dst = path.join(dstRoot, rel);
    await fs.mkdir(path.dirname(dst), { recursive: true });
    const tmp = `${dst}.agy-tmp.${process.pid}.${seq++}`;
    try {
      await fs.copyFile(src, tmp);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    try {
      await fs.rename(tmp, dst);
    } catch {
      try {
        await fs.copyFile(tmp, dst);
      } finally {
        await fs.rm(tmp, { force: true }).catch(() => {});
      }
    }
  }
}

function parseToolLoadingValue(raw) {
  if (typeof raw !== "string") return "";
  const v = raw.trim().toLowerCase();
  return v === "eager" || v === "lazy" ? v : "";
}

async function resolveEffectiveToolLoading(explicitOverride = "") {
  const explicit = parseToolLoadingValue(explicitOverride);
  if (explicit) return explicit;
  const fromEnv = parseToolLoadingValue(process.env.AGY_FAST_TOOL_LOADING || "");
  if (fromEnv) return fromEnv;
  const cfgPath = path.join(getUpdaterCacheDir(), "config.json");
  const cfg = (await readJsonSafe(cfgPath)) || {};
  return parseToolLoadingValue(cfg.toolLoading) || "eager";
}

async function applyToolLoadingToCopiedPluginDir(pluginDir, mode) {
  const dirStat = await lstatSafe(pluginDir);
  if (!dirStat) return { applied: false, reason: "missing" };
  if (dirStat.isSymbolicLink()) return { applied: false, reason: "symlink" };
  if (await pathExists(path.join(pluginDir, ".git"))) {
    return { applied: false, reason: "git-clone" };
  }
  const mcpPath = path.join(pluginDir, "mcp_config.json");
  const cfg = await readJsonSafe(mcpPath);
  if (!cfg?.mcpServers?.fast || typeof cfg.mcpServers.fast !== "object") {
    return { applied: false, reason: "invalid-mcp-config" };
  }
  if (mode === "lazy") {
    delete cfg.mcpServers.fast.tools;
  } else {
    const toolsMap = {};
    for (const tool of EXPECTED_MCP_TOOLS) {
      toolsMap[tool] = { eager: true };
    }
    cfg.mcpServers.fast.tools = toolsMap;
  }
  const tmpPath = `${mcpPath}.tmp.${process.pid}.${Date.now()}`;
  await fs.writeFile(tmpPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  try {
    await fs.rename(tmpPath, mcpPath);
  } catch {
    try {
      await fs.copyFile(tmpPath, mcpPath);
    } finally {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
    }
  }
  return { applied: true, reason: null };
}

async function snapshotLocalRuleFiles(pluginDir) {
  const preserved = [];
  const skipped = [];
  const dirStat = await lstatSafe(pluginDir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { preserved, skipped };
  }
  const rulesDir = path.join(pluginDir, "rules");
  const rulesStat = await lstatSafe(rulesDir);
  if (!rulesStat || rulesStat.isSymbolicLink() || !rulesStat.isDirectory()) {
    return { preserved, skipped };
  }
  let entries;
  try {
    entries = await fs.readdir(rulesDir, { withFileTypes: true });
  } catch {
    return { preserved, skipped };
  }
  for (const entry of entries) {
    const name = entry.name;
    if (
      !name ||
      name.startsWith(".") ||
      !name.toLowerCase().endsWith(".local.md") ||
      name.length <= ".local.md".length ||
      name.includes("/") ||
      name.includes("\\") ||
      name.includes("\0") ||
      path.basename(name) !== name
    ) {
      continue;
    }
    const fullPath = path.join(rulesDir, name);
    const st = await lstatSafe(fullPath);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      skipped.push({ name, reason: "symlink" });
      continue;
    }
    if (!st.isFile()) continue;
    if (st.size > MAX_LOCAL_RULE_BYTES) {
      skipped.push({ name, reason: `exceeds ${Math.round(MAX_LOCAL_RULE_BYTES / 1024)}KB limit` });
      continue;
    }
    try {
      const content = await fs.readFile(fullPath);
      if (content.length > MAX_LOCAL_RULE_BYTES) {
        skipped.push({ name, reason: `exceeds ${Math.round(MAX_LOCAL_RULE_BYTES / 1024)}KB limit` });
        continue;
      }
      preserved.push({ name, content, mode: (st.mode & 0o777) | 0o600 });
    } catch {
      skipped.push({ name, reason: "unreadable" });
    }
  }
  preserved.sort((a, b) => a.name.localeCompare(b.name));
  skipped.sort((a, b) => a.name.localeCompare(b.name));
  return { preserved, skipped };
}

async function restoreLocalRuleFiles(pluginDir, preserved) {
  const restored = [];
  const keptExisting = [];
  if (!preserved || preserved.length === 0) {
    return { restored, keptExisting };
  }
  const rulesDir = path.join(pluginDir, "rules");
  await fs.mkdir(rulesDir, { recursive: true });
  for (const file of preserved) {
    const dst = path.join(rulesDir, file.name);
    if (await lstatSafe(dst)) {
      keptExisting.push(file.name);
      continue;
    }
    await fs.writeFile(dst, file.content, { mode: file.mode || 0o644 });
    restored.push(file.name);
  }
  return { restored, keptExisting };
}

async function hasLocalRuleFiles(pluginDir) {
  const rulesDir = path.join(pluginDir, "rules");
  try {
    const entries = await fs.readdir(rulesDir);
    return entries.some((n) => n.toLowerCase().endsWith(".local.md"));
  } catch {
    return false;
  }
}

async function isDirSafe(p) {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function discoverIsolatedPluginDirs(primaryGlobalDir) {
  const home = getHomeDir();
  const primaryCompare = await canonicalizeEntryComparePath(primaryGlobalDir);
  const defaultGeminiCompare = toComparePath(
    await canonicalizeExistingPath(path.join(home, ".gemini")),
  );
  const seen = new Set([primaryCompare]);
  const results = [];

  const addCandidate = async (geminiRoot, label) => {
    const resolvedRoot = path.resolve(geminiRoot);
    const rootCompare = toComparePath(await canonicalizeExistingPath(resolvedRoot));
    if (rootCompare === defaultGeminiCompare) return;
    const pluginDir = path.join(resolvedRoot, "config", "plugins", PLUGIN_NAME);
    const key = await canonicalizeEntryComparePath(pluginDir);
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ geminiRoot: resolvedRoot, pluginDir, label });
  };

  // 1. T3 Code isolated Antigravity ACP provider profiles:
  //    ~/.t3/userdata/providers/antigravity/<hash>/
  const t3ProvidersRoot = path.join(home, ".t3", "userdata", "providers", "antigravity");
  try {
    const entries = await fs.readdir(t3ProvidersRoot, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const profileRoot = path.join(t3ProvidersRoot, entry.name);
      const hasConfig = await isDirSafe(path.join(profileRoot, "config"));
      const hasAcp = await isDirSafe(path.join(profileRoot, "antigravity-acp"));
      if (hasConfig || hasAcp) {
        await addCandidate(profileRoot, `T3 Code ACP (${entry.name.slice(0, 8)})`);
      }
    }
  } catch {
    // ~/.t3 not present
  }

  // 2. Explicit GEMINI_HOME env var when pointing to an isolated Antigravity / ACP home
  const envGeminiHome = process.env.GEMINI_HOME?.trim();
  if (envGeminiHome) {
    const resolvedEnv = path.resolve(envGeminiHome);
    if (await isDirSafe(resolvedEnv)) {
      const hasConfig = await isDirSafe(path.join(resolvedEnv, "config"));
      const hasAcp = await isDirSafe(path.join(resolvedEnv, "antigravity-acp"));
      if (hasConfig || hasAcp) {
        await addCandidate(resolvedEnv, "GEMINI_HOME");
      }
    }
  }

  return results;
}

async function inspectIsolatedPluginDir(isolated) {
  const stat = await lstatSafe(isolated.pluginDir);
  if (!stat) {
    return { ...isolated, status: "missing", mode: null, linkTarget: null, version: null };
  }
  const configJson = await readJsonSafe(path.join(isolated.geminiRoot, "config", "config.json"));
  const disabledInConfig = configJson?.plugins?.[PLUGIN_NAME]?.enabled === false;
  const manifest = await readJsonSafe(path.join(isolated.pluginDir, "plugin.json"));
  const mcpExists = await pathExists(path.join(isolated.pluginDir, "dist", "mcp-server.mjs"));
  const valid = manifest?.name === PLUGIN_NAME && mcpExists;
  const version = typeof manifest?.version === "string" ? manifest.version : null;

  if (stat.isSymbolicLink()) {
    let linkTarget = null;
    try {
      linkTarget = await fs.readlink(isolated.pluginDir);
    } catch {
      // ignore
    }
    if (!valid) {
      return { ...isolated, status: "broken", mode: "symlink", linkTarget, version: null };
    }
    return {
      ...isolated,
      status: disabledInConfig ? "disabled" : "ok",
      mode: "symlink",
      linkTarget,
      version,
    };
  }

  if (!valid) {
    return { ...isolated, status: "broken", mode: "copied", linkTarget: null, version: null };
  }
  return {
    ...isolated,
    status: disabledInConfig ? "disabled" : "ok",
    mode: "copied",
    linkTarget: null,
    version,
  };
}

async function syncIsolatedPluginDir(resolvedSrc, primaryGlobalDir, isolated, opts) {
  const isoStat = await lstatSafe(isolated.pluginDir);
  const srcCompare = toComparePath(await canonicalizeExistingPath(resolvedSrc));
  const primaryStat = await lstatSafe(primaryGlobalDir);
  const primaryRealPath =
    primaryStat && !primaryStat.isSymbolicLink()
      ? await canonicalizeExistingPath(primaryGlobalDir)
      : primaryGlobalDir;
  const primaryCompare =
    primaryStat && !primaryStat.isSymbolicLink()
      ? toComparePath(primaryRealPath)
      : await canonicalizeEntryComparePath(primaryGlobalDir);
  const isoEntryCompare = await canonicalizeEntryComparePath(isolated.pluginDir);
  if (isoEntryCompare === primaryCompare) {
    return { synced: true, mode: "same" };
  }
  if (isoStat && !isoStat.isSymbolicLink()) {
    const isoCompare = toComparePath(await fs.realpath(isolated.pluginDir));
    if (isoCompare === srcCompare || isoCompare === primaryCompare) {
      return { synced: true, mode: "same" };
    }
    if (
      isStrictAncestorPath(isoCompare, srcCompare) ||
      isStrictAncestorPath(isoCompare, primaryCompare)
    ) {
      throw new Error(
        `Refusing to sync into ${isolated.pluginDir}: target is an ancestor directory of ${resolvedSrc}.`,
      );
    }
  }

  await assertRemovableTarget(isolated.pluginDir, isoStat);
  const { preserved: preservedIsoLocalRules, skipped: skippedIsoLocalRules } =
    await snapshotLocalRuleFiles(isolated.pluginDir);
  await fs.mkdir(path.dirname(isolated.pluginDir), { recursive: true });
  let mode = "symlink";
  let migratedToPrimary = { restored: [], keptExisting: [] };
  try {
    await removeTargetPath(isolated.pluginDir, isoStat, { quiet: opts.quiet });
  } catch (err) {
    if (!opts.useLink && isoStat?.isDirectory() && !isoStat.isSymbolicLink() && isLockedTargetError(err)) {
      try {
        await syncRuntimeFilesAtomically(resolvedSrc, isolated.pluginDir);
      } catch (syncErr) {
        if (isLockedTargetError(syncErr)) {
          throw formatLockedTargetError(isolated.pluginDir, syncErr);
        }
        throw syncErr;
      }
      if (opts.effectiveToolLoading) {
        await applyToolLoadingToCopiedPluginDir(isolated.pluginDir, opts.effectiveToolLoading);
      }
      await restoreLocalRuleFiles(isolated.pluginDir, preservedIsoLocalRules);
      mode = "copied-in-place";
    } else if (isLockedTargetError(err)) {
      throw formatLockedTargetError(isolated.pluginDir, err);
    } else {
      throw err;
    }
  }

  // Link directly to resolvedSrc in --link dev mode (avoids chained NTFS junctions on Windows),
  // otherwise link to primaryRealPath so auto-updates to ~/.gemini/config/plugins/agy-fast
  // propagate immediately to every isolated ACP profile.
  const linkSource = opts.useLink ? resolvedSrc : primaryRealPath;
  if (mode !== "copied-in-place") {
    const linkType = process.platform === "win32" ? "junction" : "dir";
    try {
      await fs.symlink(linkSource, isolated.pluginDir, linkType);
    } catch (err) {
      const code = err?.code;
      if (code === "EPERM" || code === "ENOTSUP" || code === "EXDEV") {
        await copyRuntimeFiles(resolvedSrc, isolated.pluginDir);
        if (opts.effectiveToolLoading) {
          await applyToolLoadingToCopiedPluginDir(isolated.pluginDir, opts.effectiveToolLoading);
        }
        await restoreLocalRuleFiles(isolated.pluginDir, preservedIsoLocalRules);
        mode = "copied";
      } else {
        throw err;
      }
    }
    if (mode === "symlink" && !opts.useLink && preservedIsoLocalRules.length > 0) {
      migratedToPrimary = await restoreLocalRuleFiles(
        primaryRealPath,
        preservedIsoLocalRules,
      );
    }
  }

  if (!opts.quiet) {
    if (mode === "symlink") {
      console.log(`Synced ${isolated.label}: ${isolated.pluginDir} -> ${linkSource}`);
      if (migratedToPrimary.restored.length > 0) {
        console.log(
          `Migrated isolated local rule file(s) to primary plugin dir: ${migratedToPrimary.restored.map((n) => `rules/${n}`).join(", ")}`,
        );
      }
      if (migratedToPrimary.keptExisting.length > 0) {
        console.log(
          `Kept existing primary local rule file(s) on symlink sync: ${migratedToPrimary.keptExisting.map((n) => `rules/${n}`).join(", ")}`,
        );
      }
      if (opts.useLink && preservedIsoLocalRules.length > 0) {
        console.log(
          `Note: --link replaced ${isolated.pluginDir}; local rule file(s) were not copied into dev checkout: ${preservedIsoLocalRules.map((f) => `rules/${f.name}`).join(", ")}`,
        );
      }
    } else if (mode === "copied-in-place") {
      console.log(
        `Note: ${isolated.pluginDir} was locked by a running process; updated files atomically in-place. Reload your host window to load the new MCP server.`,
      );
    } else {
      console.log(`Synced ${isolated.label} (copied): ${isolated.pluginDir}`);
    }
    if (skippedIsoLocalRules.length > 0) {
      console.log(
        `Skipped unsafe/oversized local rule file(s) in ${isolated.label}: ${skippedIsoLocalRules.map((s) => `rules/${s.name} (${s.reason})`).join(", ")}`,
      );
    }
    const configJson = await readJsonSafe(path.join(isolated.geminiRoot, "config", "config.json"));
    if (configJson?.plugins?.[PLUGIN_NAME]?.enabled === false) {
      console.log(
        `Note: '${PLUGIN_NAME}' is explicitly disabled in ${path.join(isolated.geminiRoot, "config", "config.json")}.`,
      );
    }
  }
  return { synced: true, mode };
}

const STORAGE_STALE_DAYS = 60;
const STORAGE_WARN_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
const STORAGE_SCAN_BUDGET_MS = 2500;
const STORAGE_STAT_CONCURRENCY = 16;
// Verified on Antigravity Desktop v2.34-v2.36 / CLI v1.5.x (rules.go:736)
const ANTIGRAVITY_RULE_CAP_BYTES = 24_000;
const ANTIGRAVITY_RULE_NEAR_CAP_BYTES = 20_000;
const HOST_HYGIENE_SCAN_BUDGET_MS = 1000;

function formatByteSize(bytes) {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${bytes} B`;
}

function expandHomePath(rawPath) {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return getHomeDir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(getHomeDir(), trimmed.slice(2));
  }
  return trimmed;
}

async function runBoundedPool(items, concurrency, deadlineMs, worker) {
  let cursor = 0;
  let timedOut = false;
  const workerCount = Math.min(concurrency, items.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (cursor < items.length) {
      if (Date.now() >= deadlineMs) {
        timedOut = true;
        return;
      }
      const idx = cursor++;
      await worker(items[idx]);
    }
  });
  await Promise.all(runners);
  return timedOut;
}

async function inspectLocalAntigravityStorage() {
  const deadlineMs = Date.now() + STORAGE_SCAN_BUDGET_MS;
  let partial = false;
  const home = getHomeDir();
  const appDirsByKey = new Map();
  const addAppDir = async (candidate) => {
    if (!candidate) return;
    if (Date.now() >= deadlineMs) {
      partial = true;
      return;
    }
    const resolved = path.resolve(expandHomePath(candidate));
    const key = toComparePath(await canonicalizeExistingPath(resolved));
    if (!appDirsByKey.has(key)) appDirsByKey.set(key, resolved);
  };

  const geminiRootsByKey = new Map();
  for (const candidate of [
    path.join(home, ".gemini"),
    process.env.GEMINI_HOME?.trim() || "",
  ]) {
    if (!candidate) continue;
    if (Date.now() >= deadlineMs) {
      partial = true;
      break;
    }
    const resolved = path.resolve(expandHomePath(candidate));
    const key = toComparePath(await canonicalizeExistingPath(resolved));
    if (!geminiRootsByKey.has(key)) geminiRootsByKey.set(key, resolved);
  }
  for (const geminiDir of geminiRootsByKey.values()) {
    for (const sub of ["antigravity", "antigravity-cli", "antigravity-ide", "antigravity-acp"]) {
      await addAppDir(path.join(geminiDir, sub));
      if (partial) break;
    }
    if (partial) break;
  }

  // Include T3 Code isolated ACP profiles (~/.t3/userdata/providers/antigravity/*/antigravity-acp)
  if (!partial) {
    const t3ProvidersRoot = path.join(home, ".t3", "userdata", "providers", "antigravity");
    try {
      const t3Entries = await fs.readdir(t3ProvidersRoot, { withFileTypes: true });
      for (const ent of t3Entries) {
        if (Date.now() >= deadlineMs) {
          partial = true;
          break;
        }
        if (!ent.isDirectory()) continue;
        await addAppDir(path.join(t3ProvidersRoot, ent.name, "antigravity-acp"));
        if (partial) break;
      }
    } catch {
      // ~/.t3 not present
    }
  }

  // Include explicit ANTIGRAVITY_APP_DATA_DIR if configured
  const envAppData = process.env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (!partial && envAppData) {
    await addAppDir(envAppData);
  }

  const staleCutoffMs = Date.now() - STORAGE_STALE_DAYS * 24 * 60 * 60 * 1000;
  let conversationDbBytes = 0;
  let conversationDbFiles = 0;
  let transcriptBytes = 0;
  let brainSessionDirs = 0;
  let staleSessions60d = 0;

  const seenConvDirs = new Set();
  const seenBrainDirs = new Set();

  for (const appDir of appDirsByKey.values()) {
    if (Date.now() >= deadlineMs) {
      partial = true;
      break;
    }

    const convDir = path.join(appDir, "conversations");
    const convKey = toComparePath(await canonicalizeExistingPath(convDir));
    if (!seenConvDirs.has(convKey)) {
      seenConvDirs.add(convKey);
      try {
        const entries = await fs.readdir(convDir, { withFileTypes: true });
        const fileEntries = entries.filter((ent) => ent.isFile());
        const hitCap = await runBoundedPool(
          fileEntries,
          STORAGE_STAT_CONCURRENCY,
          deadlineMs,
          async (ent) => {
            try {
              const st = await fs.stat(path.join(convDir, ent.name));
              conversationDbBytes += st.size;
              if (/\.(?:db|pb)$/i.test(ent.name)) {
                conversationDbFiles += 1;
              }
            } catch {
              // Ignore transient/vanished files
            }
          },
        );
        if (hitCap) partial = true;
      } catch {
        // Directory not present
      }
    }

    if (Date.now() >= deadlineMs) {
      partial = true;
      break;
    }

    const brainDir = path.join(appDir, "brain");
    const brainKey = toComparePath(await canonicalizeExistingPath(brainDir));
    if (!seenBrainDirs.has(brainKey)) {
      seenBrainDirs.add(brainKey);
      try {
        const entries = await fs.readdir(brainDir, { withFileTypes: true });
        const dirEntries = entries.filter((ent) => ent.isDirectory());
        const hitCap = await runBoundedPool(
          dirEntries,
          STORAGE_STAT_CONCURRENCY,
          deadlineMs,
          async (ent) => {
            const sessDir = path.join(brainDir, ent.name);
            let latestMtime = 0;
            try {
              const dirSt = await fs.stat(sessDir);
              latestMtime = dirSt.mtimeMs;
              brainSessionDirs += 1;
            } catch {
              return;
            }
            for (const logName of ["transcript.jsonl", "transcript_full.jsonl"]) {
              try {
                const st = await fs.stat(
                  path.join(sessDir, ".system_generated", "logs", logName),
                );
                transcriptBytes += st.size;
                if (st.mtimeMs > latestMtime) latestMtime = st.mtimeMs;
              } catch {
                // Optional log file
              }
            }
            if (latestMtime > 0 && latestMtime < staleCutoffMs) {
              staleSessions60d += 1;
            }
          },
        );
        if (hitCap) partial = true;
      } catch {
        // Directory not present
      }
    }
  }

  return {
    totalTrackedBytes: conversationDbBytes + transcriptBytes,
    conversationDbBytes,
    conversationDbFiles,
    transcriptBytes,
    brainSessionDirs,
    staleSessions60d,
    partial,
  };
}

async function inspectHostContextHygiene(workspaceDir = process.cwd()) {
  const deadlineMs = Date.now() + HOST_HYGIENE_SCAN_BUDGET_MS;
  const home = getHomeDir();
  const geminiRoot = process.env.GEMINI_HOME?.trim()
    ? path.resolve(expandHomePath(process.env.GEMINI_HOME.trim()))
    : path.join(home, ".gemini");

  // 1. Check workspace & global rule files against Antigravity 24,000 B cap
  //    (verified on Desktop v2.34-v2.36 / CLI v1.5.x, rules.go:736)
  const ruleCandidates = [];
  const resolvedWs = workspaceDir ? path.resolve(workspaceDir) : "";
  const isWsHome =
    !resolvedWs ||
    toComparePath(await canonicalizeExistingPath(resolvedWs)) ===
      toComparePath(await canonicalizeExistingPath(home));
  if (resolvedWs && !isWsHome) {
    for (const rel of ["AGENTS.md", "GEMINI.md", "CLAUDE.md"]) {
      ruleCandidates.push({ label: rel, filePath: path.join(resolvedWs, rel) });
    }
    for (const relDir of [
      path.join(".agent", "rules"),
      path.join(".agents", "rules"),
      path.join(".gemini", "rules"),
    ]) {
      if (Date.now() >= deadlineMs) break;
      try {
        const entries = await fs.readdir(path.join(resolvedWs, relDir), {
          withFileTypes: true,
        });
        for (const ent of entries
          .filter((e) => e.isFile() && /\.md$/i.test(e.name))
          .slice(0, 16)) {
          ruleCandidates.push({
            label: `${relDir.replace(/\\/g, "/")}/${ent.name}`,
            filePath: path.join(resolvedWs, relDir, ent.name),
          });
        }
      } catch {
        // Optional rules dir
      }
    }
  }
  for (const globalName of ["AGENTS.md", "GEMINI.md"]) {
    ruleCandidates.push({
      label: `~/.gemini/${globalName}`,
      filePath: path.join(geminiRoot, globalName),
    });
  }

  const oversizedRules = [];
  const nearCapRules = [];
  const seenRulePaths = new Set();
  for (const cand of ruleCandidates) {
    if (Date.now() >= deadlineMs) break;
    const key = toComparePath(await canonicalizeExistingPath(cand.filePath));
    if (seenRulePaths.has(key)) continue;
    seenRulePaths.add(key);
    try {
      const st = await fs.stat(cand.filePath);
      if (!st.isFile()) continue;
      if (st.size > ANTIGRAVITY_RULE_CAP_BYTES) {
        oversizedRules.push({
          label: cand.label,
          bytes: st.size,
          truncatedBytes: st.size - ANTIGRAVITY_RULE_CAP_BYTES,
        });
      } else if (st.size >= ANTIGRAVITY_RULE_NEAR_CAP_BYTES) {
        nearCapRules.push({ label: cand.label, bytes: st.size });
      }
    } catch {
      // File absent
    }
  }
  oversizedRules.sort((a, b) => b.bytes - a.bytes);
  nearCapRules.sort((a, b) => b.bytes - a.bytes);

  // 2. Inspect MCP schema directories on Desktop & CLI and flag disabled-plugin residues
  const hostCfg =
    (await readJsonSafe(path.join(geminiRoot, "config", "config.json"))) || {};
  const disabledPlugins = new Set();
  if (hostCfg.plugins && typeof hostCfg.plugins === "object") {
    for (const [pluginId, meta] of Object.entries(hostCfg.plugins)) {
      if (meta && typeof meta === "object" && meta.enabled === false) {
        disabledPlugins.add(pluginId.toLowerCase());
      }
    }
  }

  const mcpSurfaces = [];
  const staleDisabledMcp = [];
  for (const surface of [
    { label: "Desktop", dir: path.join(geminiRoot, "antigravity", "mcp") },
    { label: "CLI", dir: path.join(geminiRoot, "antigravity-cli", "mcp") },
  ]) {
    if (Date.now() >= deadlineMs) break;
    try {
      const serverEntries = await fs.readdir(surface.dir, { withFileTypes: true });
      let serverCount = 0;
      let totalBytes = 0;
      for (const srv of serverEntries) {
        if (!srv.isDirectory()) continue;
        serverCount += 1;
        let srvBytes = 0;
        let srvFiles = 0;
        try {
          const files = await fs.readdir(path.join(surface.dir, srv.name), {
            withFileTypes: true,
          });
          for (const f of files) {
            if (!f.isFile()) continue;
            const st = await fs.stat(path.join(surface.dir, srv.name, f.name)).catch(() => null);
            if (st) {
              srvBytes += st.size;
              srvFiles += 1;
            }
          }
        } catch {
          // Ignore unreadable server dir
        }
        totalBytes += srvBytes;
        const lowerSrv = srv.name.toLowerCase();
        for (const disabledId of disabledPlugins) {
          if (
            srvBytes > 0 &&
            (lowerSrv === disabledId || lowerSrv.startsWith(`${disabledId}_`))
          ) {
            staleDisabledMcp.push({
              surface: surface.label,
              serverDir: srv.name,
              pluginId: disabledId,
              bytes: srvBytes,
              files: srvFiles,
            });
            break;
          }
        }
      }
      if (serverCount > 0 || totalBytes > 0) {
        mcpSurfaces.push({ label: surface.label, serverCount, totalBytes });
      }
    } catch {
      // Surface mcp dir absent
    }
  }

  return {
    ruleCapBytes: ANTIGRAVITY_RULE_CAP_BYTES,
    oversizedRules,
    nearCapRules,
    mcpSurfaces,
    staleDisabledMcp,
  };
}

async function inspectSpillCache(nowMs = Date.now()) {
  const paths = resolveSpillCachePaths(process.env, process.platform);
  const rawEnv = getEnvValue(process.env, "AGY_FAST_SPILL", process.platform)?.trim() || "";
  const result = {
    enabled: true,
    source: "default",
    envValue: null,
    cacheDir: paths?.cacheDir ?? null,
    spillDir: paths?.spillDir ?? null,
    fileCount: 0,
    totalBytes: 0,
    expiredCount: 0,
    orphanedStagingCount: 0,
    truncatedScan: false,
    unsafePath: false,
  };

  let cacheDirExists = false;
  let safeCacheDir = null;
  if (paths) {
    const ownedCacheDirs = paths.strictDirs.slice(0, -1);
    let allSafe = true;
    for (const dir of ownedCacheDirs) {
      const st = await lstatSafe(dir);
      if (!st) {
        allSafe = false;
        break;
      }
      if (st.isSymbolicLink() || !st.isDirectory() || !isOwnedByCurrentUser(st)) {
        result.unsafePath = true;
        allSafe = false;
        break;
      }
    }
    if (allSafe) {
      try {
        const realCache = await fs.realpath(paths.cacheDir);
        const realSt = await lstatSafe(realCache);
        if (
          realSt &&
          !realSt.isSymbolicLink() &&
          realSt.isDirectory() &&
          isOwnedByCurrentUser(realSt)
        ) {
          cacheDirExists = true;
          safeCacheDir = realCache;
        } else {
          result.unsafePath = true;
        }
      } catch {
        cacheDirExists = false;
      }
    }
  }

  if (rawEnv) {
    result.enabled = !SPILL_DISABLED_VALUES.has(rawEnv.toLowerCase());
    result.source = "env";
    result.envValue = rawEnv;
  } else if (cacheDirExists && safeCacheDir) {
    const cfg = await readSafeCacheConfigJson(safeCacheDir);
    const cfgVal = cfg ? parseSpillConfigValue(cfg.spill) : null;
    if (cfgVal !== null) {
      result.enabled = cfgVal;
      result.source = "config";
    }
  }

  if (!cacheDirExists || !safeCacheDir || !paths) {
    return result;
  }

  try {
    const cacheEntries = await fs.readdir(safeCacheDir);
    const boundedCacheEntries = cacheEntries.slice(0, SPILL_SCAN_MAX_ENTRIES);
    for (const name of boundedCacheEntries) {
      if (!STAGING_DIR_RE.test(name)) continue;
      const st = await lstatSafe(path.join(safeCacheDir, name));
      if (st && !st.isSymbolicLink() && st.isDirectory() && isOwnedByCurrentUser(st)) {
        result.orphanedStagingCount++;
      }
    }
  } catch {
    // Strictly read-only fail-open
  }

  const spillDirPath = path.join(safeCacheDir, "spills");
  const spillDirStat = await lstatSafe(spillDirPath);
  if (!spillDirStat) {
    return result;
  }
  if (
    spillDirStat.isSymbolicLink() ||
    !spillDirStat.isDirectory() ||
    !isOwnedByCurrentUser(spillDirStat)
  ) {
    result.unsafePath = true;
    return result;
  }

  try {
    const realSpill = await fs.realpath(spillDirPath);
    if (
      toComparePath(path.dirname(realSpill)) !== toComparePath(safeCacheDir) ||
      path.basename(realSpill) !== "spills"
    ) {
      result.unsafePath = true;
      return result;
    }
    const entries = await fs.readdir(realSpill);
    if (entries.length > SPILL_SCAN_MAX_ENTRIES) {
      result.truncatedScan = true;
    }
    const boundedEntries = entries.slice(0, SPILL_SCAN_MAX_ENTRIES);
    const cutoffMs = nowMs - SPILL_TTL_MS;
    for (const name of boundedEntries) {
      if (!SPILL_FILENAME_RE.test(name)) continue;
      const st = await lstatSafe(path.join(realSpill, name));
      if (!st || st.isSymbolicLink() || !st.isFile()) continue;
      result.fileCount++;
      result.totalBytes += st.size;
      if (st.mtimeMs < cutoffMs) {
        result.expiredCount++;
      }
    }
  } catch {
    // Strictly read-only fail-open
  }

  return result;
}

async function runDoctor(targetDir, quiet = false, doctorOpts = {}) {
  const nodeVer = checkNodeVersion();
  const hasRg = hasCommand("rg", ["--version"]);
  const hasAgy = hasCommand("agy", ["--version"]);
  const exists = await pathExists(targetDir);

  const report = {
    nodeVersion: nodeVer,
    ripgrep: hasRg,
    agyCli: hasAgy,
    targetDir,
    installed: exists,
    mcpTools: [],
    hookLatencyMs: null,
    hookBytes: null,
    agyValidated: null,
    spillCache: null,
    localStorage: null,
    hostHygiene: null,
  };

  if (!exists) {
    if (!quiet) {
      console.log(`agy-fast is not installed at: ${targetDir}`);
    }
    return { ok: false, report };
  }

  const mcpPath = path.join(targetDir, "dist", "mcp-server.mjs");
  const hookPath = path.join(targetDir, "dist", "session-start.mjs");
  const mcpCheck = await verifyMcpServerLive(mcpPath);
  const hookCheck = await verifySessionStartLive(hookPath, targetDir);

  report.mcpTools = mcpCheck.tools;
  report.hookLatencyMs = hookCheck.durationMs;
  report.hookBytes = hookCheck.bytes;

  if (hasAgy) {
    const valRes = spawnCliSync("agy", ["plugin", "validate", "--strict", targetDir], {
      encoding: "utf8",
      timeout: 10_000,
    });
    report.agyValidated = !valRes.error && valRes.status === 0;
    report.agyValidateOutput = [valRes.error?.message, valRes.stdout, valRes.stderr]
      .filter((s) => typeof s === "string" && s.trim())
      .join("\n")
      .trim();
  }

  const manifest = await readJsonSafe(path.join(targetDir, "plugin.json"));
  const installedVersion =
    manifest && typeof manifest.version === "string" ? manifest.version : "unknown";
  const cacheDir = getUpdaterCacheDir();
  const statePath = await getUpdaterStatePath(targetDir);
  const updaterCfg = (await readJsonSafe(path.join(cacheDir, "config.json"))) || {};
  const updaterState = (await readJsonSafe(statePath)) || {};
  const effectiveAutoMode =
    process.env.AGY_FAST_AUTO_UPDATE?.trim().toLowerCase() ||
    updaterCfg.autoUpdate ||
    "notify";
  const effectiveInterval =
    process.env.AGY_FAST_UPDATE_INTERVAL_HOURS?.trim() ||
    updaterCfg.checkIntervalHours ||
    4;
  const effectiveChannel =
    process.env.AGY_FAST_UPDATE_CHANNEL?.trim().toLowerCase() ||
    updaterCfg.channel ||
    "release";
  const rawEnvEditsFormat = process.env.AGY_FAST_EDITS_FORMAT?.trim().toLowerCase() || "";
  const validEnvEditsFormat = ["auto", "array", "string"].includes(rawEnvEditsFormat)
    ? rawEnvEditsFormat
    : "";
  const validCfgEditsFormat =
    typeof updaterCfg.editsFormat === "string" &&
    ["auto", "array", "string"].includes(updaterCfg.editsFormat.trim().toLowerCase())
      ? updaterCfg.editsFormat.trim().toLowerCase()
      : "";
  const effectiveEditsFormat = validEnvEditsFormat || validCfgEditsFormat || "auto";
  const effectiveToolLoading =
    parseToolLoadingValue(process.env.AGY_FAST_TOOL_LOADING || "") ||
    parseToolLoadingValue(updaterCfg.toolLoading) ||
    "eager";
  const installedMcpCfg = await readJsonSafe(path.join(targetDir, "mcp_config.json"));
  const installedToolsMap =
    installedMcpCfg?.mcpServers?.fast?.tools &&
    typeof installedMcpCfg.mcpServers.fast.tools === "object"
      ? installedMcpCfg.mcpServers.fast.tools
      : {};
  const eagerToolCount = EXPECTED_MCP_TOOLS.filter(
    (t) => installedToolsMap?.[t]?.eager === true,
  ).length;
  const rawHostOverride = process.env.AGY_FAST_HOST?.trim() || "";
  const validHostOverride =
    /^(?:cli|desktop|app|antigravity|ide|unknown)(?:[@\-/\s]v?\d+\.\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?)?$/i.test(
      rawHostOverride,
    )
      ? rawHostOverride
      : "";
  const hostEnvLabel =
    validHostOverride || process.env.ANTIGRAVITY_LS_VERSION?.trim() || "auto";

  const isolatedProfiles = doctorOpts.checkIsolated
    ? await Promise.all(
        (await discoverIsolatedPluginDirs(targetDir)).map((iso) =>
          inspectIsolatedPluginDir(iso),
        ),
      )
    : [];
  report.isolatedProfiles = isolatedProfiles;
  report.spillCache = await inspectSpillCache();
  report.localStorage = doctorOpts.checkStorage
    ? await inspectLocalAntigravityStorage()
    : null;
  report.hostHygiene = doctorOpts.checkHygiene
    ? await inspectHostContextHygiene(doctorOpts.workspaceDir || process.cwd())
    : null;

  const missingTools = EXPECTED_MCP_TOOLS.filter((t) => !mcpCheck.tools.includes(t));
  const hasAllExpectedTools = missingTools.length === 0;
  const hasLocalRules =
    report.agyValidated === false ? await hasLocalRuleFiles(targetDir) : false;

  if (!quiet) {
    console.log("agy-fast health check:");
    console.log(`  - Plugin path : ${targetDir}`);
    console.log(`  - Version     : v${installedVersion}`);
    console.log(`  - Node.js     : v${nodeVer} (OK)`);
    console.log(
      `  - ripgrep (rg): ${hasRg ? "available (fast search active)" : "not found (automatic Node.js fallback active)"}`,
    );
    console.log(
      `  - MCP server  : ${
        hasAllExpectedTools
          ? `OK (${mcpCheck.tools.length} tools: ${mcpCheck.tools.join(", ")})`
          : `FAILED (missing: ${missingTools.join(", ")}; found: ${mcpCheck.tools.join(", ") || "none"})`
      }`,
    );
    console.log(
      `  - Tool loading: ${effectiveToolLoading} (${eagerToolCount}/${EXPECTED_MCP_TOOLS.length} tools eager in mcp_config.json)`,
    );
    console.log(
      `  - Host compat : editsFormat=${effectiveEditsFormat} (active edits schema: ${mcpCheck.applyEditsSchemaType}; host=${hostEnvLabel})`,
    );
    console.log(
      `  - SessionStart: ${hookCheck.bytes > 0 ? "OK" : "EMPTY (FAILED)"} (${hookCheck.durationMs}ms, ${hookCheck.bytes} bytes)`,
    );
    const sc = report.spillCache;
    if (sc) {
      const spillParts = [];
      if (sc.source === "env") {
        spillParts.push(`env AGY_FAST_SPILL=${sc.envValue}`);
      } else if (sc.source === "config" && !sc.enabled) {
        spillParts.push("config.json");
      }
      const countLabel = sc.truncatedScan ? `${sc.fileCount}+` : `${sc.fileCount}`;
      const fileWord = sc.fileCount === 1 ? "file" : "files";
      if (sc.fileCount > 0) {
        spillParts.push(`${countLabel} ${fileWord}, ${formatSpillByteSize(sc.totalBytes)}`);
      } else {
        spillParts.push("0 files");
      }
      if (sc.expiredCount > 0) {
        spillParts.push(`${sc.expiredCount} expired >24h`);
      }
      if (sc.orphanedStagingCount > 0) {
        spillParts.push(`${sc.orphanedStagingCount} orphaned staging dir(s)`);
      }
      if (sc.unsafePath) {
        spillParts.push("unsafe/symlink cache path skipped");
      }
      if (sc.spillDir && (sc.enabled || sc.fileCount > 0 || sc.orphanedStagingCount > 0)) {
        spillParts.push(`dir: ${formatDisplayPath(sc.spillDir)}`);
      }
      console.log(`  - Spill cache : ${sc.enabled ? "on" : "off"} (${spillParts.join("; ")})`);
    }
    const availCmp = updaterState.availableVersion
      ? compareSemverSimple(updaterState.availableVersion, installedVersion)
      : null;
    const hasFreshSemverUpdate =
      Boolean(updaterState.availableVersion) && (availCmp === null || availCmp > 0);
    const skipCmp = updaterState.skippedVersion
      ? compareSemverSimple(updaterState.skippedVersion, installedVersion)
      : null;
    const hasActiveSkip =
      Boolean(updaterState.skippedVersion) && (skipCmp === null || skipCmp > 0);
    const hasMainUpdate =
      !updaterState.availableVersion &&
      Boolean(updaterState.availableCommit) &&
      updaterState.availableCommit !== updaterState.lastAppliedCommit;

    const checkParts = [];
    if (
      hasFreshSemverUpdate &&
      (!hasActiveSkip || updaterState.availableVersion !== updaterState.skippedVersion)
    ) {
      checkParts.push(`update available: v${updaterState.availableVersion}`);
    } else if (hasMainUpdate) {
      checkParts.push(
        `update available: ${updaterState.availableRef || "main"} (${String(updaterState.availableCommit).slice(0, 7)})`,
      );
    } else if (hasActiveSkip) {
      checkParts.push(`skipped: v${updaterState.skippedVersion}`);
    }
    if (updaterState.lastCheckAt) {
      checkParts.push(`last check: ${updaterState.lastCheckAt}`);
    } else if (checkParts.length === 0) {
      checkParts.push("not checked yet");
    }
    if (updaterState.lastError) {
      const compactErr = String(updaterState.lastError).replace(/\s+/g, " ").trim().slice(0, 120);
      checkParts.push(`last error: ${compactErr}`);
    }
    console.log(
      `  - Auto-update : ${effectiveAutoMode} (interval: ${effectiveInterval}h, channel: ${effectiveChannel}; ${checkParts.join("; ")})`,
    );
    if (
      (hasFreshSemverUpdate || hasMainUpdate) &&
      (!hasActiveSkip || updaterState.availableVersion !== updaterState.skippedVersion) &&
      updaterState.availableReleaseUrl
    ) {
      console.log(`      Release: ${updaterState.availableReleaseUrl}`);
    }
    if (hasAgy) {
      console.log(
        `  - agy validate: ${report.agyValidated ? "PASSED (--strict)" : "FAILED"}`,
      );
      if (!report.agyValidated && report.agyValidateOutput) {
        for (const line of report.agyValidateOutput.split(/\r?\n/).slice(0, 12)) {
          if (line.trim()) console.log(`      ${line.trim()}`);
        }
      }
      if (!report.agyValidated && hasLocalRules) {
        console.log(
          "      Hint: custom rules/*.local.md files require YAML frontmatter (`---\\ntrigger: always_on\\n---`) for Antigravity to load and validate them.",
        );
      }
    }
    for (const iso of isolatedProfiles) {
      const desc =
        iso.status === "ok"
          ? iso.mode === "symlink"
            ? `OK (linked -> ${iso.linkTarget})`
            : `OK (installed v${iso.version || "unknown"})`
          : iso.status === "disabled"
            ? "DISABLED in profile config.json"
            : iso.status === "broken"
              ? `BROKEN (${iso.pluginDir})`
              : `MISSING (${iso.pluginDir} — run 'install' to sync)`;
      console.log(`  - ${iso.label}: ${desc}`);
    }
    const stg = report.localStorage;
    if (stg && (stg.totalTrackedBytes > 0 || stg.brainSessionDirs > 0)) {
      const staleNote =
        stg.staleSessions60d > 0
          ? `; ${stg.staleSessions60d} session(s) older than ${STORAGE_STALE_DAYS}d`
          : "";
      const partialNote = stg.partial ? "; partial scan (time budget reached)" : "";
      console.log(
        `  - Storage     : ${formatByteSize(stg.totalTrackedBytes)} tracked (conversations: ${formatByteSize(stg.conversationDbBytes)} / ${stg.conversationDbFiles} DBs, transcripts: ${formatByteSize(stg.transcriptBytes)} / ${stg.brainSessionDirs} brain dirs${staleNote}${partialNote})`,
      );
      if (stg.totalTrackedBytes >= STORAGE_WARN_BYTES || stg.staleSessions60d >= 50) {
        console.log(
          "      Tip: archive or prune old local Antigravity conversations/brain sessions (e.g. ~/.gemini/antigravity* or custom GEMINI_HOME) periodically to keep disk & benchmark scans lean (read-only notice; agy-fast never deletes your history).",
        );
      }
    }
    const hyg = report.hostHygiene;
    if (hyg) {
      if (hyg.oversizedRules.length > 0) {
        const items = hyg.oversizedRules
          .slice(0, 4)
          .map(
            (r) =>
              `${r.label} (${formatByteSize(r.bytes)}, -${formatByteSize(r.truncatedBytes)} truncated)`,
          )
          .join("; ");
        console.log(
          `  - Rule cap    : WARNING (>24,000 B silent truncation on Antigravity Desktop v2.34-v2.36 / CLI v1.5.x): ${items}`,
        );
        console.log(
          "      Tip: keep rule files <=24,000 B or split detail into on-demand skills/docs so rules.go does not silently drop tail rules.",
        );
      } else if (hyg.nearCapRules.length > 0) {
        const items = hyg.nearCapRules
          .slice(0, 4)
          .map((r) => `${r.label} (${formatByteSize(r.bytes)})`)
          .join("; ");
        console.log(
          `  - Rule cap    : NEAR 24,000 B cap (Desktop v2.34-v2.36 / CLI v1.5.x): ${items}`,
        );
      }
      if (hyg.mcpSurfaces.length > 0 || hyg.staleDisabledMcp.length > 0) {
        const surfText = hyg.mcpSurfaces
          .map((s) => `${s.label}: ${s.serverCount} server(s), ${formatByteSize(s.totalBytes)}`)
          .join(" | ");
        console.log(`  - MCP schemas : ${surfText || "none"}`);
        if (hyg.staleDisabledMcp.length > 0) {
          const staleText = hyg.staleDisabledMcp
            .slice(0, 4)
            .map((s) => `${s.surface}/${s.serverDir} (${formatByteSize(s.bytes)}, disabled plugin '${s.pluginId}')`)
            .join("; ");
          console.log(`      Notice: disabled plugin MCP schema residue found: ${staleText}`);
        }
      }
    }
  }

  const hasBrokenIsolated = isolatedProfiles.some((iso) => iso.status === "broken");
  const ok =
    hasAllExpectedTools &&
    hookCheck.bytes > 0 &&
    !hasBrokenIsolated &&
    (report.agyValidated === null || report.agyValidated === true);
  return { ok, report };
}

async function runInstall(opts) {
  checkNodeVersion();

  const resolvedSrc = await fs.realpath(REPO_ROOT);
  const resolvedDst = path.resolve(opts.targetDir);
  const dstStat = await lstatSafe(resolvedDst);

  let sameDirectory = false;
  if (dstStat && !dstStat.isSymbolicLink()) {
    const srcCompare = toComparePath(resolvedSrc);
    const dstCompare = toComparePath(await fs.realpath(resolvedDst));
    sameDirectory = srcCompare === dstCompare;
    if (isStrictAncestorPath(dstCompare, srcCompare)) {
      throw new Error(
        `Refusing to install into ${resolvedDst}: target is an ancestor directory of ${resolvedSrc}.`,
      );
    }
  }

  await assertSourceFilesPresent(resolvedSrc);
  const effectiveToolLoading = await resolveEffectiveToolLoading(opts.toolLoading);
  const installOpts = { ...opts, effectiveToolLoading };

  if (sameDirectory) {
    if (!opts.quiet) {
      console.log(`Repository is already at target plugin directory: ${resolvedDst}`);
    }
  } else if (opts.useLink) {
    await assertRemovableTarget(resolvedDst, dstStat);
    const { preserved: replacedLocalRules } = await snapshotLocalRuleFiles(resolvedDst);
    await fs.mkdir(path.dirname(resolvedDst), { recursive: true });
    try {
      await removeTargetPath(resolvedDst, dstStat, { quiet: opts.quiet });
    } catch (err) {
      if (isLockedTargetError(err)) {
        throw formatLockedTargetError(resolvedDst, err);
      }
      throw err;
    }
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await fs.symlink(resolvedSrc, resolvedDst, linkType);
    if (!opts.quiet) {
      console.log(`Linked ${resolvedDst} -> ${resolvedSrc}`);
      if (replacedLocalRules.length > 0) {
        console.log(
          `Note: --link replaced ${resolvedDst}; local rule file(s) were not copied into dev checkout: ${replacedLocalRules.map((f) => `rules/${f.name}`).join(", ")}`,
        );
      }
    }
  } else {
    // Preserve clean target directory and any user-authored rules/*.local.md when re-installing / upgrading
    await assertRemovableTarget(resolvedDst, dstStat);
    const { preserved: preservedLocalRules, skipped: skippedLocalRules } =
      await snapshotLocalRuleFiles(resolvedDst);
    let inPlaceSynced = false;
    if (dstStat) {
      try {
        await removeTargetPath(resolvedDst, dstStat, { quiet: opts.quiet });
      } catch (err) {
        if (dstStat.isDirectory() && !dstStat.isSymbolicLink() && isLockedTargetError(err)) {
          try {
            await syncRuntimeFilesAtomically(resolvedSrc, resolvedDst);
          } catch (syncErr) {
            if (isLockedTargetError(syncErr)) {
              throw formatLockedTargetError(resolvedDst, syncErr);
            }
            throw syncErr;
          }
          inPlaceSynced = true;
        } else if (isLockedTargetError(err)) {
          throw formatLockedTargetError(resolvedDst, err);
        } else {
          throw err;
        }
      }
    }
    if (!inPlaceSynced) {
      await copyRuntimeFiles(resolvedSrc, resolvedDst);
    }
    await applyToolLoadingToCopiedPluginDir(resolvedDst, effectiveToolLoading);
    const { restored } = await restoreLocalRuleFiles(resolvedDst, preservedLocalRules);
    if (!opts.quiet) {
      console.log(`Installed agy-fast to ${resolvedDst}`);
      if (inPlaceSynced) {
        console.log(
          `Note: ${resolvedDst} was locked by a running process; updated files atomically in-place. Reload your host window to load the new MCP server.`,
        );
      }
      if (effectiveToolLoading === "lazy") {
        console.log("Applied MCP tool loading mode: lazy (all 5 tools via call_mcp_tool).");
      }
      if (restored.length > 0) {
        console.log(
          `Preserved local rule file(s): ${restored.map((n) => `rules/${n}`).join(", ")}`,
        );
      }
      if (skippedLocalRules.length > 0) {
        console.log(
          `Skipped unsafe/oversized local rule file(s): ${skippedLocalRules.map((s) => `rules/${s.name} (${s.reason})`).join(", ")}`,
        );
      }
    }
  }

  const hasAgy = hasCommand("agy", ["--version"]);
  const isGlobalTarget = !opts.isProject && !opts.isCustomTarget;
  const syncIsolated = isGlobalTarget && !opts.skipAcp;
  const isolatedTargets = syncIsolated ? await discoverIsolatedPluginDirs(resolvedDst) : [];
  for (const isolated of isolatedTargets) {
    await syncIsolatedPluginDir(resolvedSrc, resolvedDst, isolated, installOpts);
  }

  if (hasAgy && !opts.skipEnable && isGlobalTarget) {
    const enableRes = spawnCliSync("agy", ["plugin", "enable", PLUGIN_NAME], {
      encoding: "utf8",
      timeout: 10_000,
    });
    if (!opts.quiet) {
      if (!enableRes.error && enableRes.status === 0) {
        console.log(`Enabled plugin '${PLUGIN_NAME}' via agy CLI.`);
      } else {
        console.log(
          `Note: could not auto-enable via 'agy plugin enable ${PLUGIN_NAME}'. Enable it in Antigravity Customizations UI.`,
        );
      }
    }
  }

  if (
    opts.autoUpdate ||
    opts.intervalHours !== null ||
    opts.channel ||
    opts.repoUrl ||
    opts.editsFormat ||
    opts.toolLoading ||
    opts.spill !== null
  ) {
    const patch = {};
    if (opts.autoUpdate) patch.autoUpdate = opts.autoUpdate;
    if (opts.intervalHours !== null) patch.checkIntervalHours = opts.intervalHours;
    if (opts.channel) patch.channel = opts.channel;
    if (opts.repoUrl) patch.repoUrl = opts.repoUrl;
    if (opts.editsFormat) patch.editsFormat = opts.editsFormat;
    if (opts.toolLoading) patch.toolLoading = opts.toolLoading;
    if (opts.spill !== null) patch.spill = opts.spill;
    await writeUpdaterConfigFile(patch);
  }

  const { ok } = await runDoctor(resolvedDst, opts.quiet, { checkIsolated: syncIsolated });
  if (!ok) {
    throw new Error("Post-install health check failed.");
  }

  if (!opts.quiet) {
    console.log("");
    console.log("Installation complete. Next steps:");
    console.log("  - Antigravity CLI (agy)    : Start a new session to activate agy-fast.");
    console.log("  - Antigravity Desktop / IDE: Open Customizations -> Installed and ensure 'agy-fast' is enabled.");
    if (isolatedTargets.length > 0) {
      console.log(
        `  - T3 Code / ACP (${isolatedTargets.length})        : Start a new thread (or reload provider) to activate agy-fast.`,
      );
    }
  }
}

async function runConfig(opts) {
  const patch = {};
  if (opts.autoUpdate) patch.autoUpdate = opts.autoUpdate;
  if (opts.intervalHours !== null) patch.checkIntervalHours = opts.intervalHours;
  if (opts.channel) patch.channel = opts.channel;
  if (opts.repoUrl) patch.repoUrl = opts.repoUrl;
  if (opts.editsFormat) patch.editsFormat = opts.editsFormat;
  if (opts.toolLoading) patch.toolLoading = opts.toolLoading;
  if (opts.spill !== null) patch.spill = opts.spill;

  let cfgPath = path.join(getUpdaterCacheDir(), "config.json");
  let cfg;
  if (Object.keys(patch).length > 0) {
    const res = await writeUpdaterConfigFile(patch);
    cfgPath = res.cfgPath;
    cfg = res.config;
  } else {
    cfg = (await readJsonSafe(cfgPath)) || {};
  }

  let appliedToolLoadingNote = "";
  if (opts.toolLoading) {
    const resolvedDst = path.resolve(opts.targetDir);
    const applyRes = await applyToolLoadingToCopiedPluginDir(resolvedDst, opts.toolLoading);
    if (applyRes.applied) {
      const isGlobalTarget = !opts.isProject && !opts.isCustomTarget;
      if (isGlobalTarget && !opts.skipAcp) {
        const isolatedTargets = await discoverIsolatedPluginDirs(resolvedDst);
        for (const iso of isolatedTargets) {
          await applyToolLoadingToCopiedPluginDir(iso.pluginDir, opts.toolLoading);
        }
      }
      appliedToolLoadingNote = `Applied '${opts.toolLoading}' mode to ${path.join(resolvedDst, "mcp_config.json")} (start a new session to take effect).`;
    } else if (applyRes.reason === "symlink" || applyRes.reason === "git-clone") {
      appliedToolLoadingNote = `Saved toolLoading='${opts.toolLoading}' in config.json (skipped rewriting ${resolvedDst}/mcp_config.json because it is a ${applyRes.reason}; edit manually or reinstall as a copied install).`;
    }
  }

  if (!opts.quiet) {
    console.log(`agy-fast updater config (${cfgPath}):`);
    console.log(`  - autoUpdate        : ${cfg.autoUpdate || "notify"}`);
    console.log(`  - checkIntervalHours: ${cfg.checkIntervalHours || 4}`);
    console.log(`  - channel           : ${cfg.channel || "release"}`);
    console.log(`  - repoUrl           : ${cfg.repoUrl || "https://github.com/INK-Q/agy-fast.git"}`);
    console.log(`  - editsFormat       : ${cfg.editsFormat || "auto"}`);
    console.log(`  - toolLoading       : ${cfg.toolLoading || "eager"}`);
    const spillCfgVal = parseSpillConfigValue(cfg.spill);
    console.log(
      `  - spill             : ${spillCfgVal === false ? "off" : "on (save >8.8 KB tool outputs to private cache)"}`,
    );
    if (appliedToolLoadingNote) {
      console.log(`  ${appliedToolLoadingNote}`);
    }
  }
}

function invokeUpdaterJson(updaterPath, args) {
  const res = spawnSync(process.execPath, [updaterPath, ...args, "--json"], {
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
  });
  let parsed = null;
  try {
    parsed = JSON.parse((res.stdout || "").trim());
  } catch {
    // Non-JSON error output handled below
  }
  if (!parsed) {
    const detail = (res.stderr || res.stdout || res.error?.message || "updater failed").trim();
    throw new Error(detail);
  }
  return parsed;
}

async function promptUpdateDecision(question) {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const raw = await rl.question(question);
    const ans = raw.trim().toLowerCase();
    if (ans === "y" || ans === "yes") return "yes";
    if (ans === "s" || ans === "skip") return "skip";
    return "no";
  } catch {
    return "no";
  } finally {
    rl.close();
  }
}

async function runUpdate(opts) {
  checkNodeVersion();
  const resolvedDst = path.resolve(opts.targetDir);
  if (!(await pathExists(resolvedDst))) {
    throw new Error(
      `agy-fast is not installed at ${resolvedDst}. Run 'install' first.`,
    );
  }

  if (
    opts.autoUpdate ||
    opts.intervalHours !== null ||
    opts.editsFormat ||
    opts.toolLoading ||
    opts.spill !== null
  ) {
    const patch = {};
    if (opts.autoUpdate) patch.autoUpdate = opts.autoUpdate;
    if (opts.intervalHours !== null) patch.checkIntervalHours = opts.intervalHours;
    if (opts.editsFormat) patch.editsFormat = opts.editsFormat;
    if (opts.toolLoading) patch.toolLoading = opts.toolLoading;
    if (opts.spill !== null) patch.spill = opts.spill;
    await writeUpdaterConfigFile(patch);
  }

  // Prefer the updater paired with this install.mjs so new CLI flags (e.g. --skip-version)
  // are never sent to an older installed dist/updater.mjs that might ignore unknown flags.
  const repoUpdater = path.join(REPO_ROOT, "dist", "updater.mjs");
  const installedUpdater = path.join(resolvedDst, "dist", "updater.mjs");
  const updaterPath = (await pathExists(repoUpdater))
    ? repoUpdater
    : installedUpdater;
  if (!(await pathExists(updaterPath))) {
    throw new Error("Missing dist/updater.mjs. Run 'npm run build' or reinstall agy-fast.");
  }

  const runSkipCommand = (rawVer) => {
    const lower = rawVer.toLowerCase();
    const isClear = lower === "none" || lower === "clear";
    const expectedStatus = isClear ? "cleared-skip" : "skipped-version";
    const skipArgs = isClear
      ? ["--plugin-dir", resolvedDst, "--clear-skip"]
      : ["--plugin-dir", resolvedDst, "--skip-version", rawVer];
    const skipParsed = invokeUpdaterJson(updaterPath, skipArgs);
    if (skipParsed.status === "error") {
      throw new Error(skipParsed.error || skipParsed.message || "Failed to update skip preference.");
    }
    if (skipParsed.status !== expectedStatus) {
      throw new Error(
        `Updater at ${updaterPath} does not support --skip-version (returned status: '${skipParsed.status}').`,
      );
    }
    if (!opts.quiet) {
      console.log(skipParsed.message);
    }
  };

  if (opts.skipVersion) {
    runSkipCommand(opts.skipVersion);
    return;
  }

  const baseArgs = ["--plugin-dir", resolvedDst];
  if (opts.channel) baseArgs.push("--channel", opts.channel);
  if (opts.repoUrl) baseArgs.push("--repo", opts.repoUrl);

  const installerScriptPath = path.join(resolvedDst, "scripts", "install.mjs");
  let parsed = null;

  if (opts.promptUpdate && !opts.checkOnly) {
    const checkArgs = [...baseArgs, "--check"];
    if (opts.force) checkArgs.push("--force");
    const checkParsed = invokeUpdaterJson(updaterPath, checkArgs);
    if (checkParsed.status === "error") {
      if (!opts.quiet) console.log(checkParsed.message);
      throw new Error(checkParsed.error || checkParsed.message);
    }
    if (checkParsed.status !== "available") {
      // Reuse checkParsed without returning early so --tool-loading and isolated ACP sync still run on up-to-date
      parsed = checkParsed;
    } else {
      if (!opts.quiet) {
        console.log(checkParsed.message);
        if (checkParsed.commitSha) {
          console.log(`Commit       : ${checkParsed.commitSha.slice(0, 12)}`);
        }
        if (checkParsed.compareUrl) {
          console.log(`Compare diff : ${checkParsed.compareUrl}`);
        }
        if (checkParsed.releaseUrl) {
          console.log(`Release notes: ${checkParsed.releaseUrl}`);
        }
        if (checkParsed.publishedAt) {
          console.log(`Published at : ${checkParsed.publishedAt}`);
        }
      }

      const targetLabel = checkParsed.latestVersion
        ? `v${checkParsed.currentVersion} -> v${checkParsed.latestVersion}`
        : `branch '${checkParsed.latestRef || "main"}'`;
      const isManagedUpdate =
        checkParsed.installKind === "copied" || checkParsed.installKind === "git-clone";
      const question = isManagedUpdate
        ? `Update agy-fast ${targetLabel} now? [y]es / [n]o / [s]kip this version (default: n): `
        : `This install (${checkParsed.installKind}) requires manual git pull/build. Skip notifications for ${targetLabel}? [s]kip / [n]o (default: n): `;

      const decision = await promptUpdateDecision(question);
      if (decision === "skip") {
        if (checkParsed.latestVersion) {
          runSkipCommand(checkParsed.latestVersion);
        } else if (!opts.quiet) {
          console.log("Skipped for now (no semver version tag to persist).");
        }
        return;
      }
      if (decision !== "yes" || !isManagedUpdate) {
        if (!opts.quiet) {
          console.log(
            isManagedUpdate
              ? `Update declined. Run \`node "${installerScriptPath}" update\` whenever you are ready.`
              : "No changes made.",
          );
        }
        return;
      }
    }
  }

  if (!parsed) {
    const updaterArgs = [...baseArgs];
    if (opts.checkOnly) updaterArgs.push("--check");
    if (opts.force) updaterArgs.push("--force");
    parsed = invokeUpdaterJson(updaterPath, updaterArgs);
  }
  if (opts.toolLoading && !opts.checkOnly) {
    await applyToolLoadingToCopiedPluginDir(resolvedDst, opts.toolLoading);
  }

  if (!opts.quiet) {
    console.log(parsed.message);
    if (opts.checkOnly && parsed.status === "available") {
      if (parsed.commitSha) {
        console.log(`Commit       : ${parsed.commitSha.slice(0, 12)}`);
      }
      if (parsed.compareUrl) {
        console.log(`Compare diff : ${parsed.compareUrl}`);
      }
      if (parsed.releaseUrl) {
        console.log(`Release notes: ${parsed.releaseUrl}`);
      }
      console.log(`  - Update now : node "${installerScriptPath}" update`);
      if (parsed.latestVersion) {
        console.log(
          `  - Skip v${parsed.latestVersion}: node "${installerScriptPath}" update --skip-version ${parsed.latestVersion}`,
        );
      }
      console.log(
        `  - Auto-update: node "${installerScriptPath}" config --auto-update auto`,
      );
      console.log(
        `  - Turn off   : node "${installerScriptPath}" config --auto-update off`,
      );
    }
  }

  if (parsed.status === "error") {
    throw new Error(parsed.error || parsed.message);
  }

  const isGlobalTarget = !opts.isProject && !opts.isCustomTarget;
  const syncIsolated = isGlobalTarget && !opts.skipAcp;
  if (
    syncIsolated &&
    !opts.checkOnly &&
    (parsed.status === "updated" || parsed.status === "up-to-date" || opts.force)
  ) {
    const isolatedTargets = await discoverIsolatedPluginDirs(resolvedDst);
    if (isolatedTargets.length > 0) {
      let linkTarget;
      try {
        linkTarget = await fs.realpath(resolvedDst);
      } catch (err) {
        if (err?.code === "ENOENT") {
          throw new Error(
            `Primary plugin path ${resolvedDst} is a broken symlink. Run 'install' to repair it.`,
          );
        }
        throw err;
      }
      const linkTargetCompare = toComparePath(linkTarget);
      for (const isolated of isolatedTargets) {
        const info = await inspectIsolatedPluginDir(isolated);
        const resolvedLinkTarget =
          (info.status === "ok" || info.status === "disabled") && info.mode === "symlink"
            ? await canonicalizeExistingPath(isolated.pluginDir)
            : null;
        const alreadyLinkedToGlobal =
          resolvedLinkTarget !== null &&
          toComparePath(resolvedLinkTarget) === linkTargetCompare;
        if (!alreadyLinkedToGlobal) {
          await syncIsolatedPluginDir(linkTarget, linkTarget, isolated, {
            ...opts,
            useLink: false,
          });
        }
      }
    }
  }

  if (parsed.status === "updated") {
    const { ok } = await runDoctor(resolvedDst, opts.quiet, { checkIsolated: syncIsolated });
    if (!ok) {
      throw new Error("Post-update health check failed.");
    }
    if (!opts.quiet) {
      console.log("");
      console.log("Update complete. Start a new session (or reload Desktop/IDE window) to load the updated MCP server.");
    }
  }
}

async function checkSafeCacheDirForCleanup(cacheDir, strictDirs) {
  if (!cacheDir || hasUnsafeControlChars(cacheDir)) {
    return { exists: false, safe: false, reason: "invalid cache path" };
  }
  const resolved = path.resolve(cacheDir);
  if (path.dirname(resolved) === resolved) {
    return { exists: true, safe: false, reason: "filesystem root" };
  }
  const dirsToCheck = strictDirs && strictDirs.length > 0 ? strictDirs : [resolved];
  for (const dir of dirsToCheck) {
    const st = await lstatSafe(dir);
    if (!st) {
      return { exists: false, safe: false, reason: "not-found" };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { exists: true, safe: false, reason: `symlink or non-directory (${dir})` };
    }
    if (!isOwnedByCurrentUser(st)) {
      return { exists: true, safe: false, reason: `not owned by current user (${dir})` };
    }
  }
  let realCache;
  try {
    realCache = await fs.realpath(resolved);
  } catch {
    return { exists: false, safe: false, reason: "not-found" };
  }
  if (path.dirname(realCache) === realCache) {
    return { exists: true, safe: false, reason: "filesystem root" };
  }
  const cacheCmp = toComparePath(realCache);
  const realRepo = await canonicalizeExistingPath(REPO_ROOT);
  const repoCmp = toComparePath(realRepo);
  if (cacheCmp === repoCmp || isStrictAncestorPath(cacheCmp, repoCmp)) {
    return { exists: true, safe: false, reason: "repository or ancestor directory" };
  }
  const homeCandidates = new Set([getHomeDir(), getPrivateHomeDir()].filter(Boolean));
  for (const home of homeCandidates) {
    const realHome = await canonicalizeExistingPath(home);
    const homeCmp = toComparePath(realHome);
    if (cacheCmp === homeCmp || isStrictAncestorPath(cacheCmp, homeCmp)) {
      return { exists: true, safe: false, reason: "home or ancestor directory" };
    }
  }
  const realTmp = await canonicalizeExistingPath(os.tmpdir());
  if (cacheCmp === toComparePath(realTmp)) {
    return { exists: true, safe: false, reason: "temp root directory" };
  }
  return { exists: true, safe: true, realCache };
}

async function unlinkFileSafe(filePath) {
  try {
    await fs.unlink(filePath);
  } catch (err) {
    if (err?.code === "EPERM" || err?.code === "EACCES") {
      await fs.chmod(filePath, 0o600).catch(() => {});
      await fs.unlink(filePath);
    } else {
      throw err;
    }
  }
}

async function removeRealDirSafely(dirPath, expectedParentRealPath, maxDepth = 16) {
  const result = { fullyRemoved: false, removedFiles: 0, removedBytes: 0 };
  if (maxDepth < 0) return result;
  const st = await lstatSafe(dirPath);
  if (!st || st.isSymbolicLink() || !st.isDirectory() || !isOwnedByCurrentUser(st)) {
    return result;
  }
  let realDir;
  try {
    realDir = await fs.realpath(dirPath);
  } catch {
    return result;
  }
  if (toComparePath(path.dirname(realDir)) !== toComparePath(expectedParentRealPath)) {
    return result;
  }
  let entries;
  try {
    entries = await fs.readdir(realDir);
  } catch {
    return result;
  }
  let allChildrenRemoved = true;
  for (const name of entries) {
    const childPath = path.join(realDir, name);
    const childStat = await lstatSafe(childPath);
    if (!childStat) continue;
    if (childStat.isSymbolicLink()) {
      allChildrenRemoved = false;
      continue;
    }
    if (childStat.isDirectory()) {
      const sub = await removeRealDirSafely(childPath, realDir, maxDepth - 1);
      result.removedFiles += sub.removedFiles;
      result.removedBytes += sub.removedBytes;
      if (!sub.fullyRemoved) allChildrenRemoved = false;
    } else if (childStat.isFile()) {
      if (!isOwnedByCurrentUser(childStat)) {
        allChildrenRemoved = false;
        continue;
      }
      try {
        await unlinkFileSafe(childPath);
        result.removedFiles++;
        result.removedBytes += childStat.size;
      } catch {
        allChildrenRemoved = false;
      }
    } else {
      allChildrenRemoved = false;
    }
  }
  if (allChildrenRemoved) {
    try {
      await fs.rmdir(realDir);
      result.fullyRemoved = true;
    } catch {
      result.fullyRemoved = false;
    }
  }
  return result;
}

async function verifyRealSubdir(parentRealPath, childName) {
  const childPath = path.join(parentRealPath, childName);
  const st = await lstatSafe(childPath);
  if (!st) return { exists: false, safe: false, realPath: null };
  if (st.isSymbolicLink() || !st.isDirectory() || !isOwnedByCurrentUser(st)) {
    return { exists: true, safe: false, realPath: null };
  }
  try {
    const realChild = await fs.realpath(childPath);
    if (
      toComparePath(path.dirname(realChild)) !== toComparePath(parentRealPath) ||
      toComparePath(path.basename(realChild)) !== toComparePath(childName)
    ) {
      return { exists: true, safe: false, realPath: null };
    }
    return { exists: true, safe: true, realPath: realChild };
  } catch {
    return { exists: true, safe: false, realPath: null };
  }
}

async function cleanupPerInstallUpdaterState(statePath, updaterCacheDir, updaterStrictDirs) {
  const check = await checkSafeCacheDirForCleanup(updaterCacheDir, updaterStrictDirs);
  if (!check.exists || !check.safe) {
    return;
  }
  const realCache = check.realCache;
  const stateDir = path.dirname(path.resolve(statePath));
  const resolvedCache = path.resolve(updaterCacheDir);

  if (toComparePath(stateDir) === toComparePath(resolvedCache)) {
    for (const fileName of ["update-state.json", "update.lock"]) {
      const filePath = path.join(realCache, fileName);
      const st = await lstatSafe(filePath);
      if (st && !st.isSymbolicLink() && st.isFile() && isOwnedByCurrentUser(st)) {
        await unlinkFileSafe(filePath).catch(() => {});
      }
    }
    return;
  }

  const installsParent = path.dirname(stateDir);
  const installKey = path.basename(stateDir);
  if (
    toComparePath(path.dirname(installsParent)) !== toComparePath(resolvedCache) ||
    path.basename(installsParent) !== "installs" ||
    !/^[0-9a-f]{16}$/.test(installKey)
  ) {
    return;
  }

  const installsCheck = await verifyRealSubdir(realCache, "installs");
  if (!installsCheck.safe || !installsCheck.realPath) return;

  const hashCheck = await verifyRealSubdir(installsCheck.realPath, installKey);
  if (!hashCheck.safe || !hashCheck.realPath) return;

  for (const fileName of ["update-state.json", "update.lock"]) {
    const filePath = path.join(hashCheck.realPath, fileName);
    const st = await lstatSafe(filePath);
    if (st && !st.isSymbolicLink() && st.isFile() && isOwnedByCurrentUser(st)) {
      await unlinkFileSafe(filePath).catch(() => {});
    }
  }
  await fs.rmdir(hashCheck.realPath).catch(() => {});
  await fs.rmdir(installsCheck.realPath).catch(() => {});
}

async function purgeCacheDirSafely(cacheDir, strictDirs) {
  const res = {
    cacheDir,
    existed: false,
    safe: true,
    unsafeReason: "",
    removedFiles: 0,
    removedSpillFiles: 0,
    removedStagingDirs: 0,
    removedBytes: 0,
    removedCacheDir: false,
    preservedEntries: [],
    skippedUnsafe: [],
  };

  const check = await checkSafeCacheDirForCleanup(cacheDir, strictDirs);
  if (!check.exists) {
    return res;
  }
  res.existed = true;
  if (!check.safe) {
    res.safe = false;
    res.unsafeReason = check.reason;
    return res;
  }

  const realCache = check.realCache;

  // 1. Inside cacheDir/spills: delete ONLY non-symlink regular spill files matching SPILL_FILENAME_RE
  const spillsCheck = await verifyRealSubdir(realCache, "spills");
  if (spillsCheck.exists) {
    if (!spillsCheck.safe || !spillsCheck.realPath) {
      res.skippedUnsafe.push("spills");
    } else {
      const entries = await fs.readdir(spillsCheck.realPath).catch(() => []);
      for (const name of entries) {
        const entryPath = path.join(spillsCheck.realPath, name);
        const st = await lstatSafe(entryPath);
        if (!st) continue;
        if (!SPILL_FILENAME_RE.test(name)) {
          res.preservedEntries.push(`spills/${name}`);
          continue;
        }
        if (st.isSymbolicLink() || !st.isFile() || !isOwnedByCurrentUser(st)) {
          res.skippedUnsafe.push(`spills/${name}`);
          continue;
        }
        try {
          await unlinkFileSafe(entryPath);
          res.removedFiles++;
          res.removedSpillFiles++;
          res.removedBytes += st.size;
        } catch {
          res.skippedUnsafe.push(`spills/${name}`);
        }
      }
      await fs.rmdir(spillsCheck.realPath).catch(() => {});
    }
  }

  // 2. Inside cacheDir/installs: delete ONLY non-symlink update-state.json & update.lock inside real subdirs
  const installsCheck = await verifyRealSubdir(realCache, "installs");
  if (installsCheck.exists) {
    if (!installsCheck.safe || !installsCheck.realPath) {
      res.skippedUnsafe.push("installs");
    } else {
      const subNames = await fs.readdir(installsCheck.realPath).catch(() => []);
      for (const subName of subNames) {
        const subCheck = await verifyRealSubdir(installsCheck.realPath, subName);
        if (!subCheck.exists) continue;
        if (!subCheck.safe || !subCheck.realPath) {
          res.skippedUnsafe.push(`installs/${subName}`);
          continue;
        }
        const subEntries = await fs.readdir(subCheck.realPath).catch(() => []);
        for (const entryName of subEntries) {
          const entryPath = path.join(subCheck.realPath, entryName);
          const st = await lstatSafe(entryPath);
          if (!st) continue;
          const isAllowedStateFile =
            entryName === "update-state.json" ||
            entryName === "update.lock" ||
            INSTALL_STATE_TMP_RE.test(entryName);
          if (!isAllowedStateFile) {
            res.preservedEntries.push(`installs/${subName}/${entryName}`);
            continue;
          }
          if (st.isSymbolicLink() || !st.isFile() || !isOwnedByCurrentUser(st)) {
            res.skippedUnsafe.push(`installs/${subName}/${entryName}`);
            continue;
          }
          try {
            await unlinkFileSafe(entryPath);
            res.removedFiles++;
            res.removedBytes += st.size;
          } catch {
            res.skippedUnsafe.push(`installs/${subName}/${entryName}`);
          }
        }
        await fs.rmdir(subCheck.realPath).catch(() => {});
      }
      await fs.rmdir(installsCheck.realPath).catch(() => {});
    }
  }

  // 3. Inside cacheDir: delete ONLY strictly allowlisted config/state/lock/tmp files and real staging-* dirs
  const topEntries = await fs.readdir(realCache).catch(() => []);
  for (const name of topEntries) {
    if (name === "spills" || name === "installs") continue;
    const entryPath = path.join(realCache, name);
    const st = await lstatSafe(entryPath);
    if (!st) continue;
    const isAllowedFile =
      name === "config.json" ||
      name === "update-state.json" ||
      name === "update.lock" ||
      CACHE_TMP_FILE_RE.test(name);
    if (isAllowedFile) {
      if (st.isSymbolicLink() || !st.isFile() || !isOwnedByCurrentUser(st)) {
        res.skippedUnsafe.push(name);
        continue;
      }
      try {
        await unlinkFileSafe(entryPath);
        res.removedFiles++;
        res.removedBytes += st.size;
      } catch {
        res.skippedUnsafe.push(name);
      }
    } else if (STAGING_DIR_RE.test(name)) {
      if (st.isSymbolicLink() || !st.isDirectory() || !isOwnedByCurrentUser(st)) {
        res.skippedUnsafe.push(name);
        continue;
      }
      const stagingRes = await removeRealDirSafely(entryPath, realCache);
      res.removedFiles += stagingRes.removedFiles;
      res.removedBytes += stagingRes.removedBytes;
      if (stagingRes.fullyRemoved) {
        res.removedStagingDirs++;
      } else {
        res.skippedUnsafe.push(name);
      }
    } else {
      res.preservedEntries.push(name);
    }
  }

  // 4. Remove cacheDir ONLY if completely empty
  try {
    await fs.rmdir(realCache);
    res.removedCacheDir = true;
  } catch {
    res.removedCacheDir = false;
  }

  return res;
}

async function printRetainedCacheHintIfAny(updaterCacheDir, updaterStrictDirs) {
  const spillInfo = await inspectSpillCache();
  let hasConfigJson = false;
  const check = await checkSafeCacheDirForCleanup(updaterCacheDir, updaterStrictDirs);
  if (check.exists && check.safe) {
    const cfgStat = await lstatSafe(path.join(check.realCache, "config.json"));
    if (cfgStat && !cfgStat.isSymbolicLink() && cfgStat.isFile()) {
      hasConfigJson = true;
    }
  }
  if (
    spillInfo.fileCount === 0 &&
    !hasConfigJson &&
    spillInfo.orphanedStagingCount === 0
  ) {
    return;
  }
  const displayDir =
    spillInfo.fileCount > 0 && spillInfo.cacheDir ? spillInfo.cacheDir : updaterCacheDir;
  const extraParts = [];
  if (hasConfigJson) extraParts.push("config.json");
  if (spillInfo.orphanedStagingCount > 0) {
    extraParts.push(`${spillInfo.orphanedStagingCount} orphaned staging dir(s)`);
  }
  const extraNote = extraParts.length > 0 ? `; ${extraParts.join(", ")}` : "";
  console.log(
    `Retained agy-fast cache at ${displayDir} (${spillInfo.fileCount} spill file(s), ${formatSpillByteSize(spillInfo.totalBytes)}${extraNote}); re-run 'uninstall --purge' to remove.`,
  );
}

async function runUninstall(opts) {
  const resolvedDst = path.resolve(opts.targetDir);
  const dstStat = await lstatSafe(resolvedDst);
  const isGlobalTarget = !opts.isProject && !opts.isCustomTarget;
  const syncIsolated = isGlobalTarget && !opts.skipAcp;
  const isolatedTargets = syncIsolated ? await discoverIsolatedPluginDirs(resolvedDst) : [];
  const existingIsolated = [];
  for (const isolated of isolatedTargets) {
    const isoStat = await lstatSafe(isolated.pluginDir);
    if (isoStat) {
      existingIsolated.push({ isolated, stat: isoStat });
    }
  }

  // Compute statePath BEFORE removing resolvedDst so symlink targets hash identically to updater-core.ts.
  const statePath = await getUpdaterStatePath(resolvedDst);
  const updaterCacheDir = getUpdaterCacheDir();
  const updaterStrictDirs = process.env.AGY_FAST_CACHE_DIR?.trim()
    ? [updaterCacheDir]
    : [path.dirname(updaterCacheDir), updaterCacheDir];

  const hadInstalledTarget = Boolean(dstStat) || existingIsolated.length > 0;

  if (hadInstalledTarget) {
    const resolvedSrc = await fs.realpath(REPO_ROOT);
    const srcCompare = toComparePath(resolvedSrc);
    const hasSrcDir = await pathExists(path.join(resolvedSrc, "src"));

    const guardTarget = async (targetPath, stat) => {
      if (!stat.isSymbolicLink()) {
        const targetCompare = toComparePath(await fs.realpath(targetPath));
        if (srcCompare === targetCompare && hasSrcDir) {
          throw new Error(
            `Refusing to delete the active source repository at ${targetPath}. Remove it manually if desired.`,
          );
        }
        if (isStrictAncestorPath(targetCompare, srcCompare)) {
          throw new Error(
            `Refusing to delete ${targetPath}: target is an ancestor directory of ${resolvedSrc}.`,
          );
        }
      }
      await assertRemovableTarget(targetPath, stat);
    };

    if (dstStat) {
      await guardTarget(resolvedDst, dstStat);
    }
    for (const { isolated, stat } of existingIsolated) {
      await guardTarget(isolated.pluginDir, stat);
    }

    if (dstStat && hasCommand("agy", ["--version"]) && !opts.skipEnable && isGlobalTarget) {
      spawnCliSync("agy", ["plugin", "disable", PLUGIN_NAME], {
        stdio: "ignore",
        timeout: 10_000,
      });
    }

    for (const { isolated, stat } of existingIsolated) {
      try {
        await removeTargetPath(isolated.pluginDir, stat, { quiet: opts.quiet });
      } catch (err) {
        if (isLockedTargetError(err)) {
          throw formatLockedTargetError(isolated.pluginDir, err);
        }
        throw err;
      }
      if (!opts.quiet) {
        console.log(`Removed agy-fast from ${isolated.pluginDir} (${isolated.label})`);
      }
    }

    if (dstStat) {
      try {
        await removeTargetPath(resolvedDst, dstStat, { quiet: opts.quiet });
      } catch (err) {
        if (isLockedTargetError(err)) {
          throw formatLockedTargetError(resolvedDst, err);
        }
        throw err;
      }
      if (!opts.quiet) {
        console.log(`Removed agy-fast from ${resolvedDst}`);
      }
    }
  }

  if (opts.purge) {
    const purgeTargets = [];
    const seenKeys = new Set();
    const addPurgeTarget = (cacheDir, strictDirs) => {
      if (!cacheDir || hasUnsafeControlChars(cacheDir)) return;
      const resolved = path.resolve(cacheDir);
      const key = toComparePath(resolved);
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      purgeTargets.push({ cacheDir: resolved, strictDirs });
    };
    addPurgeTarget(updaterCacheDir, updaterStrictDirs);
    const spillPaths = resolveSpillCachePaths(process.env, process.platform);
    if (spillPaths) {
      addPurgeTarget(spillPaths.cacheDir, spillPaths.strictDirs.slice(0, -1));
    }

    let anyCacheActivity = false;
    for (const target of purgeTargets) {
      const purgeRes = await purgeCacheDirSafely(target.cacheDir, target.strictDirs);
      if (!purgeRes.existed) continue;
      anyCacheActivity = true;
      if (!opts.quiet) {
        if (!purgeRes.safe) {
          console.warn(
            `Warning: refused to purge ${target.cacheDir} (${purgeRes.unsafeReason}); no cache files were deleted.`,
          );
          continue;
        }
        if (
          purgeRes.removedFiles > 0 ||
          purgeRes.removedStagingDirs > 0 ||
          purgeRes.removedCacheDir
        ) {
          const summaryParts = [];
          if (purgeRes.removedFiles > 0) {
            summaryParts.push(`${purgeRes.removedFiles} file(s)`);
          }
          if (purgeRes.removedStagingDirs > 0) {
            summaryParts.push(`${purgeRes.removedStagingDirs} staging dir(s)`);
          }
          if (purgeRes.removedBytes > 0) {
            summaryParts.push(formatSpillByteSize(purgeRes.removedBytes));
          }
          const detail = summaryParts.length > 0 ? ` (${summaryParts.join(", ")})` : "";
          console.log(`Purged agy-fast cache at ${target.cacheDir}${detail}.`);
        }
        const retained = [...purgeRes.preservedEntries, ...purgeRes.skippedUnsafe];
        if (retained.length > 0) {
          const shown = retained.slice(0, 6).join(", ");
          const suffix = retained.length > 6 ? `, +${retained.length - 6} more` : "";
          console.log(
            `Preserved non-agy-fast or unsafe entries in ${target.cacheDir}: ${shown}${suffix}`,
          );
        }
      }
    }

    if (!hadInstalledTarget && !anyCacheActivity && !opts.quiet) {
      console.log(`Nothing to remove (${resolvedDst} does not exist; no agy-fast cache found).`);
    }
    return;
  }

  if (hadInstalledTarget) {
    await cleanupPerInstallUpdaterState(statePath, updaterCacheDir, updaterStrictDirs);
  } else if (!opts.quiet) {
    console.log(`Nothing to remove (${resolvedDst} does not exist).`);
  }

  if (!opts.quiet) {
    await printRetainedCacheHintIfAny(updaterCacheDir, updaterStrictDirs);
  }
}

function parseMcpConfigTools(rawTools) {
  if (rawTools === null) return null;
  const trimmed = String(rawTools).trim();
  if (!trimmed) {
    throw new Error(
      `Invalid --tools value "${rawTools}". Expected comma-separated tool names from: ${EXPECTED_MCP_TOOLS.join(", ")}.`,
    );
  }
  const parts = trimmed.split(",").map((s) => s.trim());
  if (parts.some((p) => !p)) {
    throw new Error(
      `Invalid --tools value "${rawTools}": empty tool entry in comma-separated list. Valid tools: ${EXPECTED_MCP_TOOLS.join(", ")}.`,
    );
  }
  const invalid = parts.filter((name) => !EXPECTED_MCP_TOOLS.includes(name));
  if (invalid.length > 0) {
    throw new Error(
      `Unknown tool(s) in --tools: ${invalid.join(", ")}. Valid tools: ${EXPECTED_MCP_TOOLS.join(", ")}.`,
    );
  }
  return [...new Set(parts)];
}

async function resolveMcpEntryPosix(opts) {
  const targetMcp = path.join(path.resolve(opts.targetDir), "dist", "mcp-server.mjs");
  const repoMcp = path.join(REPO_ROOT, "dist", "mcp-server.mjs");
  let chosen = targetMcp;
  if (!opts.isCustomTarget && !opts.isProject) {
    if (!(await pathExists(targetMcp)) && (await pathExists(repoMcp))) {
      chosen = repoMcp;
    }
  }
  const exists = await pathExists(chosen);
  return { posix: chosen.split(path.sep).join("/"), exists };
}

function renderMcpConfigSnippet(host, mcpEntryPosix, opts, selectedTools = null) {
  const args = [mcpEntryPosix];
  if (selectedTools !== null) {
    args.push("--tools", selectedTools.join(","));
  }
  if (opts.schemaCompat === "minimal") {
    args.push("--schema-compat=minimal");
  }
  if (host === "antigravity") {
    const serverCfg = {
      command: "node",
      args,
    };
    if (opts.toolLoading !== "lazy") {
      const eagerTools = selectedTools ?? EXPECTED_MCP_TOOLS;
      serverCfg.tools = Object.fromEntries(
        eagerTools.map((name) => [name, { eager: true }]),
      );
    }
    return `${JSON.stringify(
      {
        mcpServers: {
          fast: serverCfg,
        },
      },
      null,
      2,
    )}\n`;
  }
  return `${JSON.stringify(
    {
      mcpServers: {
        "agy-fast": {
          command: "node",
          args,
        },
      },
    },
    null,
    2,
  )}\n`;
}

function escapePosixDoubleQuoted(str) {
  return str.replace(/(["\\$`])/g, "\\$1");
}

function renderGenericRulesTemplate(selectedTools, mcpEntryPosix) {
  const enabled = new Set(selectedTools || EXPECTED_MCP_TOOLS);
  const rows = [];
  if (enabled.has("quick_outline")) {
    rows.push(
      "| Map symbol/section line ranges in unknown large files (>800 lines, or >=3 >300-line files; max 40) | `quick_outline` | Avoids blind full-file reads |",
    );
  }
  if (enabled.has("read_slices")) {
    rows.push(
      "| Read multiple <=120-line symbol ranges across files in one call | `read_slices` | Inline cap <=8.8 KB UTF-8 |",
    );
  }
  if (enabled.has("batch_search")) {
    rows.push(
      "| Run >=2 text/regex/glob/fuzzy/read-only git queries (even across repos) | `batch_search` | `pattern` always required; `contextLines` 0..10 |",
    );
  }
  if (enabled.has("apply_edits")) {
    rows.push(
      "| Apply >=2 non-contiguous hunks, multi-file edits, or edit + inline `verify` | `apply_edits` | `create` XOR `hunks`; omit bounds on unique blocks |",
    );
  }
  if (enabled.has("run_checks")) {
    rows.push(
      "| Run >=2 independent non-interactive shell commands concurrently | `run_checks` | Default `compact`; shared 150s budget |",
    );
  }

  const bullets = [
    "- **Pass explicit `cwd` when `roots/list` is unavailable**: Provide an absolute workspace `cwd` on tool calls when running in hosts without MCP `roots/list` (or pass explicit full absolute target paths).",
  ];
  if (enabled.has("quick_outline")) {
    bullets.push(
      "- **Outline before reading**: For unknown files >800 lines (or >=3 >300-line files), run `quick_outline` first to map exact line ranges, then fetch targeted ranges.",
    );
  }
  if (enabled.has("read_slices")) {
    bullets.push(
      "- **Use `read_slices` for targeted small ranges**: Prefer `lineRanges: ['path:start-end,s2-e2']` for <=150 total lines (max 30 slices/lineRanges, max 40 outlines); for larger reads, use native ranged file reads instead of bulk-slicing >150 lines (8.8 KB inline cap).",
    );
  }
  if (enabled.has("batch_search")) {
    bullets.push(
      "- **Batch searches & respect schema bounds**: Pack multiple queries into one `batch_search` using per-query `path`; `pattern` is always required (e.g., `\"*\"` for `glob`), glob uses `*`/`{a,b}` (no `|`), `contextLines` is `0..10`, and for large `git diff`/`git show` run `--stat` or path-scoped diffs first.",
    );
  }
  if (enabled.has("apply_edits")) {
    bullets.push(
      "- **Safe multi-file edits**: Never call `apply_edits` in read-only plan modes; writes stay inside `cwd` by default (`AGY_FAST_ALLOW_OUTSIDE_CWD=1` to opt out). Use `create` XOR `hunks` per entry; omit `startLine`/`endLine` on unique code blocks (unique drifts `<=50` lines auto-recover); pass `bestEffort: true` when touching >=3 files so one mismatch does not roll back valid edits, pass `diff: true` for compact `+-2`-line diffs when helpful, and keep inline `verify` commands fast (<=45s; `verifyTimeoutSec` max `150`s).",
    );
  }
  if (enabled.has("run_checks")) {
    bullets.push(
      "- **Use `run_checks` for >=2 commands**: Keep single lightweight commands in the native shell (or use `run_checks` when 1 command emits >10 KB noisy logs); default to `outputMode: \"compact\"` (use `\"full\"` only when passing stdout is needed) and stay within the shared `150`s MCP budget.",
    );
  }
  if (enabled.has("batch_search") || enabled.has("apply_edits") || enabled.has("run_checks")) {
    bullets.push(
      "- **Inspect saved spill files on demand**: When a truncated output ends with `Full output saved: <path>`, inspect the saved file via targeted ranged reads or `batch_search`.",
    );
  }

  const cliMap = [
    ["batch_search", "search"],
    ["quick_outline", "outline"],
    ["read_slices", "slice"],
    ["apply_edits", "edit"],
    ["run_checks", "check"],
  ];
  const cliSubcmds = cliMap
    .filter(([tool]) => enabled.has(tool))
    .map(([, sub]) => sub);
  if (cliSubcmds.length > 0) {
    const cliNotes = [];
    if (enabled.has("batch_search")) {
      cliNotes.push("put per-query modifiers before each query");
    }
    cliNotes.push("supports `--from-file`/`--file <json>` for JSON payloads");
    bullets.push(
      `- **CLI fallback for subagents/scripts**: Invoke \`node "${escapePosixDoubleQuoted(mcpEntryPosix)}" --cli <${cliSubcmds.join("|")}> ...\` (${cliNotes.join("; ")}).`,
    );
  }

  return [
    "# agy-fast Tool Routing Rules",
    "",
    "Batch independent operations into one `agy-fast` MCP call whenever possible (output hard-capped at <=8.8 KB UTF-8):",
    "",
    "| Task | Preferred Tool | Notes |",
    "| :--- | :--- | :--- |",
    ...rows,
    "",
    "## Guidelines",
    "",
    ...bullets,
    "",
  ].join("\n");
}

async function runMcpConfig(opts) {
  const host = opts.mcpHost || "mcp-only";
  const tools = parseMcpConfigTools(opts.mcpToolsRaw);
  if (opts.printRules && opts.mcpHost && !opts.quiet) {
    console.error(`Warning: --host '${opts.mcpHost}' is ignored when --rules is set.`);
  }
  const entry = await resolveMcpEntryPosix(opts);
  if (!entry.exists && !opts.quiet) {
    console.error(
      `Warning: MCP server entrypoint not found at ${entry.posix} (run 'install' or 'npm run build' first).`,
    );
  }
  if (opts.printRules) {
    process.stdout.write(renderGenericRulesTemplate(tools, entry.posix));
    return;
  }
  process.stdout.write(renderMcpConfigSnippet(host, entry.posix, opts, tools));
}

async function main() {
  if (process.argv[2] === "mcp") {
    const mcpServerPath = path.join(REPO_ROOT, "dist", "mcp-server.mjs");
    if (!(await pathExists(mcpServerPath))) {
      throw new Error(
        `Built MCP server not found at ${mcpServerPath}. Run 'npm run build' first.`,
      );
    }
    process.argv = [process.argv[0], mcpServerPath, ...process.argv.slice(3)];
    await import(pathToFileURL(mcpServerPath).href);
    return;
  }

  const opts = parseArgs(process.argv);
  if (opts.showHelp) {
    printHelp();
    return;
  }

  if (
    opts.command !== "mcp-config" &&
    (opts.mcpHost || opts.mcpToolsRaw !== null || opts.schemaCompat || opts.printRules)
  ) {
    throw new Error(
      "--host, --tools, --schema-compat, and --rules are only supported with the 'mcp-config' command.",
    );
  }

  if (opts.purge && opts.command !== "uninstall") {
    throw new Error("--purge is only supported with the 'uninstall' command.");
  }

  switch (opts.command) {
    case "install":
      await runInstall(opts);
      break;
    case "update":
      await runUpdate(opts);
      break;
    case "config":
      await runConfig(opts);
      break;
    case "mcp-config":
      await runMcpConfig(opts);
      break;
    case "uninstall":
      await runUninstall(opts);
      break;
    case "status":
    case "doctor": {
      const checkIsolated = !opts.isProject && !opts.isCustomTarget && !opts.skipAcp;
      const { ok } = await runDoctor(opts.targetDir, opts.quiet, {
        checkIsolated,
        checkStorage: true,
        checkHygiene: true,
        workspaceDir: process.cwd(),
      });
      if (!ok) process.exitCode = 1;
      break;
    }
    default:
      throw new Error(`Unknown command: ${opts.command}. Run with --help for usage.`);
  }
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
