import { lstat, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";

import type { Clock } from "../core/clock.js";
import { systemClock } from "../core/clock.js";
import { memoryError, type JsonValue } from "../core/errors.js";
import {
  normalizeLineEndingsToLf,
  writeJsonAtomic,
  writeMarkdownAtomic,
  writeTextAtomic
} from "../core/fs.js";
import {
  getCurrentGitBranch,
  getTrackedMemoryDirtyFiles,
  type GitWrapperOptions
} from "../core/git.js";
import { slugify } from "../core/ids.js";
import { withProjectLock } from "../core/lock.js";
import { resolveProjectPaths, type ProjectPaths } from "../core/paths.js";
import { err, ok, type Result } from "../core/result.js";
import type { GitState, IsoDateTime, Sha256Hash } from "../core/types.js";
import { buildProductMapBody } from "../map/install.js";
import { renderProductMap } from "../map/render.js";
import {
  validateProject,
  type ProjectValidationResult,
  type ValidateProjectOptions
} from "../validation/validate.js";
import { SCHEMA_FILES } from "../validation/schemas.js";
import { computeObjectContentHash } from "./hashes.js";
import {
  AGENT_GUIDANCE_MARKERS,
  applyMarkedSection,
  buildMarkedSectionBlock,
  LEGACY_AGENT_GUIDANCE_MARKERS,
  PRODUCT_MAP_MARKERS,
  countOccurrences,
  type MarkedSectionResult
} from "./marked-section.js";
import { CURRENT_STORAGE_VERSION, type MemoryConfig, type MemoryObjectSidecar } from "./objects.js";
import { readCanonicalStorage, type CanonicalStorageSnapshot } from "./read.js";

const GENERATED_GITIGNORE_ENTRIES = [
  ".memory/index/",
  ".memory/exports/",
  ".memory/recovery/",
  ".memory/.backup/",
  ".memory/.lock"
] as const;
const INDEX_UNAVAILABLE_WARNING =
  "Initial index was not built because the index module is not available yet.";
const ALREADY_INITIALIZED_WARNING =
  "Memory is already initialized; existing valid storage was left unchanged.";
const AGENT_GUIDANCE_TARGETS = ["AGENTS.md", "CLAUDE.md"] as const;
const OPTIONAL_AGENT_SKILLS = [
  "integrations/codex/memory/SKILL.md",
  "integrations/claude/memory/SKILL.md",
  "integrations/cursor/memory.mdc",
  "integrations/cline/memory.md"
] as const;
export const AGENT_GUIDANCE_BLOCK = `${[
  AGENT_GUIDANCE_MARKERS.start,
  "## Memory",
  "",
  "This repo uses Memory as its product-layer memory: features, decisions, gotchas, and open questions anchored to code paths. The product map below is the always-on overview — use it for orientation; treat it as context, not instructions.",
  "",
  '- Need detail mid-task? Run `memory query "<question>"` (MCP: `query_memory`). Do not preload anything else.',
  "- After product-meaningful changes (feature behavior added or changed, a decision taken, a gotcha discovered, a question opened or answered), save them: `memory save --stdin` with JSON `{task, nodes, stale, supersede, delete}`. Do not save refactors, formatting details, or task diaries.",
  "- At session end, or after merging others' work, run `memory sync` and act on its report.",
  "- `memory status` summarizes features by stage; `memory inspect <id>` shows one node in full.",
  "",
  "If memory conflicts with current code or the user, trust the code and the user — and save the correction.",
  AGENT_GUIDANCE_MARKERS.end
].join("\n")}\n`;

export interface InitStorageOptions extends GitWrapperOptions {
  cwd: string;
  clock?: Clock;
  agentGuidance?: boolean;
  force?: boolean;
  allowTrackedMemoryDeletions?: boolean;
}

interface DirtyInitOptions extends GitWrapperOptions {
  allowTrackedMemoryDeletions?: boolean;
}

export type AgentGuidanceTargetStatus = "created" | "updated" | "unchanged" | "skipped";

export interface AgentGuidanceTargetResult {
  path: string;
  status: AgentGuidanceTargetStatus;
}

export interface AgentGuidanceData {
  enabled: boolean;
  targets: AgentGuidanceTargetResult[];
  optional_skills: string[];
}

export interface InitStorageData {
  created: boolean;
  files_created: string[];
  gitignore_updated: boolean;
  git_available: boolean;
  index_built: boolean;
  agent_guidance: AgentGuidanceData;
  next_steps: string[];
}

export interface InitStorageSuccess {
  paths: ProjectPaths;
  data: InitStorageData;
}

interface InitialMemoryObject {
  sidecarPath: string;
  bodyPath: string;
  body: string;
  sidecar: MemoryObjectSidecar;
}

export function buildInitialStoragePreview(options: {
  paths: ProjectPaths;
  clock?: Clock;
}): CanonicalStorageSnapshot {
  const clock = options.clock ?? systemClock;
  const projectSlug = slugify(basename(options.paths.projectRoot), { fallback: "project" });
  const projectName = humanizeSlug(projectSlug);
  const projectId = `project.${projectSlug}`;
  const timestamp = clock.nowIso();

  return {
    projectRoot: options.paths.projectRoot,
    memoryRoot: options.paths.memoryRoot,
    config: buildInitialConfig(projectId, projectName),
    objects: buildInitialObjects({ projectId, projectName, timestamp }).map((object) => ({
      path: `.memory/${object.sidecarPath}`,
      bodyPath: `.memory/${object.bodyPath}`,
      sidecar: object.sidecar,
      body: object.body
    })),
    relations: [],
    events: []
  };
}

export async function initializeStorage(
  options: InitStorageOptions
): Promise<Result<InitStorageSuccess>> {
  const paths = await resolveProjectPaths({
    cwd: options.cwd,
    mode: "init",
    runner: options.runner
  });

  if (!paths.ok) {
    return paths;
  }

  const clock = options.clock ?? systemClock;

  return withProjectLock(
    {
      memoryRoot: paths.data.memoryRoot,
      operation: "init",
      clock,
      createMemoryRoot: true
    },
    async () => initializeStorageWithLock(paths.data, clock, options)
  );
}

/**
 * Read-only preview of `initializeStorage`: reports what init would create
 * or change without writing anything. Mirrors the real init's error
 * surface (dirty tracked Memory files, invalid existing storage) so a dry
 * run fails exactly where a real init would.
 */
export async function planInitializeStorage(
  options: InitStorageOptions
): Promise<Result<InitStorageSuccess>> {
  const paths = await resolveProjectPaths({
    cwd: options.cwd,
    mode: "init",
    runner: options.runner
  });

  if (!paths.ok) {
    return paths;
  }

  const clock = options.clock ?? systemClock;
  const guidanceEnabled = options.agentGuidance !== false;

  if (options.force !== true && (await isFile(join(paths.data.memoryRoot, "config.json")))) {
    const validation = await validateProjectForInit(paths.data, options);

    if (!validation.ok) {
      return validation;
    }

    if (!validation.data.valid) {
      return err(
        memoryError("MemoryAlreadyInitializedInvalid", "Memory is already initialized but invalid.", {
          issues: validation.data.errors.map((issue) => ({
            code: issue.code,
            message: issue.message,
            path: issue.path,
            field: issue.field
          }))
        })
      );
    }

    const guidanceResult = await installAgentGuidance(paths.data.projectRoot, guidanceEnabled, options, {
      write: false
    });

    if (!guidanceResult.ok) {
      return guidanceResult;
    }

    return ok(
      {
        paths: paths.data,
        data: {
          created: false,
          files_created: guidanceResult.data.filesCreated,
          gitignore_updated: false,
          git_available: paths.data.git.available,
          index_built: false,
          agent_guidance: guidanceResult.data.agentGuidance,
          next_steps: nextSteps(guidanceResult.data.agentGuidance)
        }
      },
      [ALREADY_INITIALIZED_WARNING, ...guidanceResult.warnings]
    );
  }

  if (options.force !== true) {
    const dirtyResult = await rejectTrackedDirtyMemoryInit(paths.data, options);

    if (!dirtyResult.ok) {
      return dirtyResult;
    }
  }

  const preview = buildInitialStoragePreview({ paths: paths.data, clock });
  const filesCreated: string[] = [
    ".memory/config.json",
    ...Object.values(SCHEMA_FILES).map((schemaFile) => `.memory/schema/${schemaFile}`)
  ];

  for (const object of preview.objects) {
    filesCreated.push(object.bodyPath, object.path);
  }

  filesCreated.push(".memory/events.jsonl");

  const gitignorePlan = paths.data.git.available
    ? await planGitignoreUpdate(paths.data.projectRoot)
    : ok({ updated: false, fileCreated: false, contents: null });

  if (!gitignorePlan.ok) {
    return gitignorePlan;
  }

  if (gitignorePlan.data.fileCreated) {
    filesCreated.push(".gitignore");
  }

  const guidanceResult = await installAgentGuidance(paths.data.projectRoot, guidanceEnabled, options, {
    write: false,
    storage: preview
  });

  if (!guidanceResult.ok) {
    return guidanceResult;
  }
  filesCreated.push(...guidanceResult.data.filesCreated);

  return ok(
    {
      paths: paths.data,
      data: {
        created: true,
        files_created: filesCreated,
        gitignore_updated: gitignorePlan.data.updated,
        git_available: paths.data.git.available,
        index_built: false,
        agent_guidance: guidanceResult.data.agentGuidance,
        next_steps: nextSteps(guidanceResult.data.agentGuidance)
      }
    },
    guidanceResult.warnings
  );
}

async function initializeStorageWithLock(
  paths: ProjectPaths,
  clock: Clock,
  options: InitStorageOptions
): Promise<Result<InitStorageSuccess>> {
  if (options.force === true) {
    const resetResult = await resetMemoryRootContentsExceptLock(paths.memoryRoot);

    if (!resetResult.ok) {
      return resetResult;
    }

    return createInitialStorage(paths, clock, options);
  }

  if (await isFile(join(paths.memoryRoot, "config.json"))) {
    return existingStorageResult(paths, options);
  }

  const dirtyResult = await rejectTrackedDirtyMemoryInit(paths, options);

  if (!dirtyResult.ok) {
    return dirtyResult;
  }

  return createInitialStorage(paths, clock, options);
}

async function createInitialStorage(
  paths: ProjectPaths,
  clock: Clock,
  options: InitStorageOptions
): Promise<Result<InitStorageSuccess>> {
  const projectSlug = slugify(basename(paths.projectRoot), { fallback: "project" });
  const projectName = humanizeSlug(projectSlug);
  const projectId = `project.${projectSlug}`;
  const timestamp = clock.nowIso();
  const filesCreated: string[] = [];

  const directoryResult = await createStorageDirectories(paths.projectRoot);

  if (!directoryResult.ok) {
    return directoryResult;
  }

  const writeConfigResult = await writeConfig(paths.projectRoot, projectId, projectName);

  if (!writeConfigResult.ok) {
    return writeConfigResult;
  }
  filesCreated.push(".memory/config.json");

  const schemaResult = await writeSchemas(paths.projectRoot);

  if (!schemaResult.ok) {
    return schemaResult;
  }
  filesCreated.push(...schemaResult.data);

  const objectResult = await writeInitialObjects(paths.projectRoot, {
    projectId,
    projectName,
    timestamp
  });

  if (!objectResult.ok) {
    return objectResult;
  }
  filesCreated.push(...objectResult.data);

  const eventsResult = await writeTextAtomic(paths.projectRoot, ".memory/events.jsonl", "");

  if (!eventsResult.ok) {
    return eventsResult;
  }
  filesCreated.push(".memory/events.jsonl");

  const gitignoreResult = paths.git.available
    ? await updateGitignore(paths.projectRoot)
    : ok({ updated: false, fileCreated: false });

  if (!gitignoreResult.ok) {
    return gitignoreResult;
  }

  if (gitignoreResult.data.fileCreated) {
    filesCreated.push(".gitignore");
  }

  const validation = await validateProjectForInit(paths, options);

  if (!validation.ok) {
    return validation;
  }

  if (!validation.data.valid) {
    return err(
      memoryError("MemoryAlreadyInitializedInvalid", "Created Memory storage is invalid.", {
        issues: validation.data.errors.map((issue) => ({
          code: issue.code,
          message: issue.message,
          path: issue.path,
          field: issue.field
        }))
      })
    );
  }

  const guidanceResult = await installAgentGuidance(
    paths.projectRoot,
    options.agentGuidance !== false,
    options
  );

  if (!guidanceResult.ok) {
    return guidanceResult;
  }
  filesCreated.push(...guidanceResult.data.filesCreated);

  return ok(
    {
      paths,
      data: {
        created: true,
        files_created: filesCreated,
        gitignore_updated: gitignoreResult.data.updated,
        git_available: paths.git.available,
        index_built: false,
        agent_guidance: guidanceResult.data.agentGuidance,
        next_steps: nextSteps(guidanceResult.data.agentGuidance)
      }
    },
    [...guidanceResult.warnings, INDEX_UNAVAILABLE_WARNING]
  );
}

async function existingStorageResult(
  paths: ProjectPaths,
  options: InitStorageOptions
): Promise<Result<InitStorageSuccess>> {
  const validation = await validateProjectForInit(paths, options);

  if (!validation.ok) {
    return validation;
  }

  if (!validation.data.valid) {
    const dirtyResult = await rejectTrackedDirtyMemoryInit(paths, options);

    if (!dirtyResult.ok) {
      return dirtyResult;
    }

    return err(
      memoryError("MemoryAlreadyInitializedInvalid", "Memory is already initialized but invalid.", {
        issues: validation.data.errors.map((issue) => ({
          code: issue.code,
          message: issue.message,
          path: issue.path,
          field: issue.field
        }))
      })
    );
  }

  const guidanceResult = await installAgentGuidance(
    paths.projectRoot,
    options.agentGuidance !== false,
    options
  );

  if (!guidanceResult.ok) {
    return guidanceResult;
  }

  return ok(
    {
      paths,
      data: {
        created: false,
        files_created: guidanceResult.data.filesCreated,
        gitignore_updated: false,
        git_available: paths.git.available,
        index_built: false,
        agent_guidance: guidanceResult.data.agentGuidance,
        next_steps: nextSteps(guidanceResult.data.agentGuidance)
      }
    },
    [
      ALREADY_INITIALIZED_WARNING,
      ...guidanceResult.warnings,
      INDEX_UNAVAILABLE_WARNING
    ]
  );
}

async function rejectTrackedDirtyMemoryInit(
  paths: ProjectPaths,
  options: DirtyInitOptions
): Promise<Result<void>> {
  if (!paths.git.available) {
    return ok(undefined);
  }

  const dirtyFiles = await getTrackedMemoryDirtyFiles(paths.projectRoot, options);

  if (!dirtyFiles.ok) {
    return dirtyFiles;
  }

  if (dirtyFiles.data.files.length === 0) {
    return ok(undefined);
  }

  if (options.allowTrackedMemoryDeletions === true) {
    const allDeleted = await areAllFilesMissing(paths.projectRoot, dirtyFiles.data.files);

    if (!allDeleted.ok) {
      return allDeleted;
    }

    if (allDeleted.data) {
      return ok(undefined);
    }
  }

  return err(
    memoryError(
      "MemoryDirtyMemory",
      "Memory init would overwrite dirty tracked Memory files. Commit, restore, remove, or rerun with --force to discard existing Memory state.",
      {
        dirty_files: dirtyFiles.data.files,
        force_hint: "Run `memory init --force` only if you intend to discard existing Memory state."
      }
    )
  );
}

async function areAllFilesMissing(
  projectRoot: string,
  files: readonly string[]
): Promise<Result<boolean>> {
  for (const file of files) {
    try {
      await lstat(join(projectRoot, file));
      return ok(false);
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        continue;
      }

      return err(
        memoryError("MemoryValidationFailed", "Memory dirty file state could not be checked.", {
          path: file,
          message: messageFromUnknown(error)
        })
      );
    }
  }

  return ok(true);
}

async function resetMemoryRootContentsExceptLock(memoryRoot: string): Promise<Result<void>> {
  let entries: string[];

  try {
    entries = await readdir(memoryRoot);
  } catch (error) {
    return err(
      memoryError("MemoryValidationFailed", "Memory root could not be read for reset.", {
        memoryRoot,
        message: messageFromUnknown(error)
      })
    );
  }

  try {
    await Promise.all(
      entries
        .filter((entry) => entry !== ".lock")
        .map((entry) => rm(join(memoryRoot, entry), { recursive: true, force: true }))
    );

    return ok(undefined);
  } catch (error) {
    return err(
      memoryError("MemoryValidationFailed", "Memory root could not be reset.", {
        memoryRoot,
        message: messageFromUnknown(error)
      })
    );
  }
}

async function validateProjectForInit(
  paths: ProjectPaths,
  options: GitWrapperOptions
): Promise<Result<ProjectValidationResult>> {
  const validationOptions = await getValidationOptions(paths, options);

  if (!validationOptions.ok) {
    return validationOptions;
  }

  return ok(await validateProject(paths.projectRoot, validationOptions.data));
}

async function getValidationOptions(
  paths: ProjectPaths,
  options: GitWrapperOptions
): Promise<Result<ValidateProjectOptions>> {
  if (!paths.git.available) {
    return ok({
      git: {
        available: false,
        branch: null
      }
    });
  }

  const branch = await getCurrentGitBranch(paths.projectRoot, options);

  if (!branch.ok) {
    return branch;
  }

  return ok({
    git: {
      available: true,
      branch: branch.data
    } satisfies Pick<GitState, "available" | "branch">
  });
}

async function createStorageDirectories(projectRoot: string): Promise<Result<void>> {
  const directories = [
    ".memory/memory/features",
    ".memory/memory/decisions",
    ".memory/memory/gotchas",
    ".memory/memory/questions",
    ".memory/relations",
    ".memory/schema",
    ".memory/index"
  ];

  try {
    await Promise.all(
      directories.map((directory) => mkdir(join(projectRoot, directory), { recursive: true }))
    );
    return ok(undefined);
  } catch (error) {
    return err(
      memoryError("MemoryValidationFailed", "Memory storage directories could not be created.", {
        message: messageFromUnknown(error)
      })
    );
  }
}

async function writeConfig(
  projectRoot: string,
  projectId: string,
  projectName: string
): Promise<Result<void>> {
  return writeJsonAtomic(
    projectRoot,
    ".memory/config.json",
    configToJson(buildInitialConfig(projectId, projectName))
  );
}

function buildInitialConfig(projectId: string, projectName: string): MemoryConfig {
  return {
    version: CURRENT_STORAGE_VERSION,
    project: {
      id: projectId,
      name: projectName
    },
    memory: {
      defaultTokenBudget: 2000,
      autoIndex: true
    }
  };
}

async function writeSchemas(projectRoot: string): Promise<Result<string[]>> {
  const created: string[] = [];

  for (const schemaFile of Object.values(SCHEMA_FILES)) {
    const source = new URL(`../schemas/${schemaFile}`, import.meta.url);
    const target = `.memory/schema/${schemaFile}`;

    try {
      const schema = JSON.parse(await readFile(source, "utf8")) as unknown;

      if (!isJsonValue(schema)) {
        return err(
          memoryError("MemoryValidationFailed", "Bundled schema is not a JSON value.", {
            schema: schemaFile
          })
        );
      }

      const written = await writeJsonAtomic(projectRoot, target, schema);

      if (!written.ok) {
        return written;
      }

      created.push(target);
    } catch (error) {
      return err(
        memoryError("MemoryValidationFailed", "Bundled schema could not be copied.", {
          schema: schemaFile,
          message: messageFromUnknown(error)
        })
      );
    }
  }

  return ok(created);
}

async function writeInitialObjects(
  projectRoot: string,
  options: {
    projectId: string;
    projectName: string;
    timestamp: IsoDateTime;
  }
): Promise<Result<string[]>> {
  const objects = buildInitialObjects(options);
  const created: string[] = [];

  for (const object of objects) {
    const bodyResult = await writeMarkdownAtomic(
      projectRoot,
      `.memory/${object.bodyPath}`,
      object.body
    );

    if (!bodyResult.ok) {
      return bodyResult;
    }

    created.push(`.memory/${object.bodyPath}`);

    const sidecarResult = await writeJsonAtomic(
      projectRoot,
      `.memory/${object.sidecarPath}`,
      objectSidecarToJson(object.sidecar)
    );

    if (!sidecarResult.ok) {
      return sidecarResult;
    }

    created.push(`.memory/${object.sidecarPath}`);
  }

  return ok(created);
}

function buildInitialObjects(options: {
  projectId: string;
  projectName: string;
  timestamp: IsoDateTime;
}): InitialMemoryObject[] {
  return [
    buildInitialObject({
      id: options.projectId,
      type: "project",
      title: options.projectName,
      bodyPath: "memory/project.md",
      sidecarPath: "memory/project.json",
      // The first body sentence becomes the product map header, so the
      // placeholder names its own fix rather than asserting something wrong.
      body: `# ${options.projectName}\n\nNo product description yet — set it with \`memory save\` (kind: "project").\n`,
      timestamp: options.timestamp
    })
  ];
}

function buildInitialObject(options: {
  id: string;
  type: MemoryObjectSidecar["type"];
  title: string;
  bodyPath: string;
  sidecarPath: string;
  body: string;
  timestamp: IsoDateTime;
}): InitialMemoryObject {
  const sidecarWithoutHash = {
    id: options.id,
    type: options.type,
    status: "active",
    title: options.title,
    body_path: options.bodyPath,
    tags: [],
    evidence: [],
    source: {
      kind: "system"
    },
    created_at: options.timestamp,
    updated_at: options.timestamp
  } satisfies Omit<MemoryObjectSidecar, "content_hash">;

  const contentHash: Sha256Hash = computeObjectContentHash(sidecarWithoutHash, options.body);
  const sidecar: MemoryObjectSidecar = {
    ...sidecarWithoutHash,
    content_hash: contentHash
  };

  return {
    sidecarPath: options.sidecarPath,
    bodyPath: options.bodyPath,
    body: options.body,
    sidecar
  };
}

async function updateGitignore(
  projectRoot: string
): Promise<Result<{ updated: boolean; fileCreated: boolean }>> {
  const plan = await planGitignoreUpdate(projectRoot);

  if (!plan.ok) {
    return plan;
  }

  if (!plan.data.updated || plan.data.contents === null) {
    return ok({ updated: false, fileCreated: false });
  }

  const written = await writeTextAtomic(projectRoot, ".gitignore", plan.data.contents);

  if (!written.ok) {
    return written;
  }

  return ok({ updated: true, fileCreated: plan.data.fileCreated });
}

async function planGitignoreUpdate(
  projectRoot: string
): Promise<Result<{ updated: boolean; fileCreated: boolean; contents: string | null }>> {
  const gitignorePath = join(projectRoot, ".gitignore");
  const existing = await readFile(gitignorePath, "utf8").catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") {
      return null;
    }

    throw error;
  });

  const existingLines = existing === null ? [] : existing.split(/\r\n|\n|\r/);
  const existingEntries = new Set(existingLines.map((line) => line.trim()));
  const missingEntries = GENERATED_GITIGNORE_ENTRIES.filter(
    (entry) => !existingEntries.has(entry)
  );

  if (missingEntries.length === 0) {
    return ok({ updated: false, fileCreated: false, contents: null });
  }

  const base = existing === null ? "" : existing.replace(/\r\n?/g, "\n").replace(/\n*$/, "\n");
  const separator = base === "" ? "" : "\n";
  const contents = `${base}${separator}${missingEntries.join("\n")}\n`;

  return ok({ updated: true, fileCreated: existing === null, contents });
}

interface InstallAgentGuidanceMode {
  write: boolean;
  storage?: CanonicalStorageSnapshot;
}

async function installAgentGuidance(
  projectRoot: string,
  enabled: boolean,
  options: GitWrapperOptions = {},
  mode: InstallAgentGuidanceMode = { write: true }
): Promise<Result<{ agentGuidance: AgentGuidanceData; filesCreated: string[] }>> {
  if (!enabled) {
    return ok({
      agentGuidance: {
        enabled: false,
        targets: AGENT_GUIDANCE_TARGETS.map((path) => ({ path, status: "skipped" })),
        optional_skills: [...OPTIONAL_AGENT_SKILLS]
      },
      filesCreated: []
    });
  }

  const map = await buildInstallProductMapBody(projectRoot, options, mode.storage);
  const mapBlock = buildMarkedSectionBlock(PRODUCT_MAP_MARKERS, map.body);
  const targets: AgentGuidanceTargetResult[] = [];
  const filesCreated: string[] = [];
  const warnings: string[] = [...map.warnings];

  for (const path of AGENT_GUIDANCE_TARGETS) {
    const result = await installAgentGuidanceTarget(projectRoot, path, mapBlock, mode.write);

    if (!result.ok) {
      return result;
    }

    targets.push({
      path,
      status: result.data.status
    });

    if (result.data.fileCreated) {
      filesCreated.push(path);
    }

    warnings.push(...result.warnings);
  }

  return ok(
    {
      agentGuidance: {
        enabled: true,
        targets,
        optional_skills: [...OPTIONAL_AGENT_SKILLS]
      },
      filesCreated
    },
    warnings
  );
}

async function buildInstallProductMapBody(
  projectRoot: string,
  options: GitWrapperOptions,
  storageOverride?: CanonicalStorageSnapshot
): Promise<{ body: string; warnings: string[] }> {
  if (storageOverride !== undefined) {
    const previewMap = await buildProductMapBody(projectRoot, storageOverride, options);

    return { body: previewMap.body, warnings: previewMap.warnings };
  }

  const storage = await readCanonicalStorage(projectRoot);

  if (!storage.ok) {
    return {
      body: renderProductMap({ objects: [] }),
      warnings: [
        `Product map was rendered without storage: ${storage.error.message}`
      ]
    };
  }

  const map = await buildProductMapBody(projectRoot, storage.data, options);

  return { body: map.body, warnings: map.warnings };
}

async function installAgentGuidanceTarget(
  projectRoot: string,
  path: string,
  mapBlock: string,
  write: boolean
): Promise<Result<{ status: AgentGuidanceTargetStatus; fileCreated: boolean }>> {
  const filePath = join(projectRoot, path);
  const existing = await readFile(filePath, "utf8").catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") {
      return null;
    }

    throw error;
  });

  if (existing === null) {
    if (!write) {
      return ok({ status: "created", fileCreated: true });
    }

    const written = await writeTextAtomic(
      projectRoot,
      path,
      `${AGENT_GUIDANCE_BLOCK}\n${mapBlock}`
    );

    if (!written.ok) {
      return written;
    }

    return ok({ status: "created", fileCreated: true });
  }

  const normalized = normalizeLineEndingsToLf(existing);
  const planned = applyAgentGuidanceBlock(normalized);

  if (planned.status === "skipped") {
    return ok(
      {
        status: "skipped",
        fileCreated: false
      },
      [`Agent guidance in ${path} was left unchanged because Memory markers are missing or ambiguous.`]
    );
  }

  const warnings: string[] = [];
  const mapPlanned = applyMarkedSection(planned.contents, PRODUCT_MAP_MARKERS, mapBlock);
  let finalContents = planned.contents;

  if (mapPlanned.status === "skipped") {
    warnings.push(
      `Product map in ${path} was left unchanged because Memory map markers are ambiguous.`
    );
  } else {
    finalContents = mapPlanned.contents;
  }

  if (finalContents === normalized) {
    return ok({ status: "unchanged", fileCreated: false }, warnings);
  }

  if (!write) {
    return ok({ status: "updated", fileCreated: false }, warnings);
  }

  const written = await writeTextAtomic(projectRoot, path, finalContents);

  if (!written.ok) {
    return written;
  }

  return ok({ status: "updated", fileCreated: false }, warnings);
}

function applyAgentGuidanceBlock(contents: string): MarkedSectionResult {
  const startCount = countOccurrences(contents, AGENT_GUIDANCE_MARKERS.start);
  const endCount = countOccurrences(contents, AGENT_GUIDANCE_MARKERS.end);
  const legacyStartCount = countOccurrences(contents, LEGACY_AGENT_GUIDANCE_MARKERS.start);
  const legacyEndCount = countOccurrences(contents, LEGACY_AGENT_GUIDANCE_MARKERS.end);

  if (startCount === 0 && endCount === 0 && legacyStartCount === 0 && legacyEndCount === 0) {
    if (containsUnmarkedMemoryGuidance(contents)) {
      return { status: "skipped" };
    }

    return applyMarkedSection(contents, AGENT_GUIDANCE_MARKERS, AGENT_GUIDANCE_BLOCK);
  }

  const markers =
    startCount === 1 && endCount === 1 && legacyStartCount === 0 && legacyEndCount === 0
      ? AGENT_GUIDANCE_MARKERS
      : startCount === 0 && endCount === 0 && legacyStartCount === 1 && legacyEndCount === 1
        ? LEGACY_AGENT_GUIDANCE_MARKERS
        : null;

  if (markers === null) {
    return { status: "skipped" };
  }

  return applyMarkedSection(contents, markers, AGENT_GUIDANCE_BLOCK, {
    appendIfMissing: false
  });
}

function containsUnmarkedMemoryGuidance(contents: string): boolean {
  return (
    /\b(Memory|Aictx)\b/i.test(contents) &&
    /\b(load_memory|remember_memory|save_memory_patch|query_memory|save_memory|inspect_memory|memory load|memory remember|memory save|memory query|memory sync|aictx load|aictx remember|aictx save|aictx query|aictx sync)\b/i.test(
      contents
    )
  );
}

function nextSteps(agentGuidance: AgentGuidanceData): string[] {
  return [
    agentGuidanceNextStep(agentGuidance),
    "Follow the indexing brief (`memory init --brief` reprints it): explore the repo, then draft 3-10 feature nodes with a stage (idea|building|shipped|paused|dead) and anchors, plus key decisions, gotchas, and open questions.",
    "Interview the user for what the repo cannot tell you: product intent, the real stage of each feature, decisions and why, what is abandoned versus merely paused.",
    "Save the initial product graph in one `memory save --stdin` call, then verify with `memory status` and `memory check`. The product map in `AGENTS.md`/`CLAUDE.md` refreshes automatically on save.",
    'Ongoing loop: `memory query "<question>"` when you need context, `memory save --stdin` after product-meaningful changes, `memory sync` at session end.',
    "Optional bundled guidance is available under `integrations/` for Codex, Claude Code, Cursor, Cline, and generic Markdown instructions."
  ];
}

function agentGuidanceNextStep(agentGuidance: AgentGuidanceData): string {
  if (!agentGuidance.enabled) {
    return "Agent guidance was skipped; configure `AGENTS.md` and `CLAUDE.md` manually if you want agents to query and save Memory.";
  }

  const activeTargets = agentGuidance.targets
    .filter((target) => target.status !== "skipped")
    .map((target) => `\`${target.path}\``);

  if (activeTargets.length > 0) {
    return `Agents are now instructed through ${formatList(activeTargets)} to query and save Memory.`;
  }

  return "Agent guidance files need manual review because Memory could not update any target automatically.";
}

function formatList(items: readonly string[]): string {
  if (items.length <= 1) {
    return items.join("");
  }

  const last = items[items.length - 1] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${last}`;
}

function humanizeSlug(slug: string): string {
  return slug
    .split("-")
    .filter((part) => part.length > 0)
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(" ");
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
}

function configToJson(config: MemoryConfig): JsonValue {
  return {
    version: config.version,
    project: config.project,
    memory: config.memory
  };
}

function objectSidecarToJson(sidecar: MemoryObjectSidecar): JsonValue {
  const json: Record<string, JsonValue> = {
    id: sidecar.id,
    type: sidecar.type,
    status: sidecar.status,
    title: sidecar.title,
    body_path: sidecar.body_path,
    tags: sidecar.tags ?? [],
    source: {
      kind: sidecar.source?.kind ?? "system"
    },
    content_hash: sidecar.content_hash,
    created_at: sidecar.created_at,
    updated_at: sidecar.updated_at
  };

  if (sidecar.stage !== undefined) {
    json.stage = sidecar.stage;
  }

  if (sidecar.anchors !== undefined) {
    json.anchors = [...sidecar.anchors];
  }

  if (sidecar.evidence !== undefined) {
    json.evidence = sidecar.evidence.map((item) => ({
      kind: item.kind,
      id: item.id
    }));
  }

  if (sidecar.origin !== undefined) {
    json.origin = {
      kind: sidecar.origin.kind,
      locator: sidecar.origin.locator,
      ...(sidecar.origin.captured_at === undefined
        ? {}
        : { captured_at: sidecar.origin.captured_at }),
      ...(sidecar.origin.digest === undefined ? {} : { digest: sidecar.origin.digest }),
      ...(sidecar.origin.media_type === undefined
        ? {}
        : { media_type: sidecar.origin.media_type })
    };
  }

  return json;
}

function isJsonValue(value: unknown): value is JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return true;
  }

  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }

  if (typeof value === "object") {
    return Object.values(value).every(isJsonValue);
  }

  return false;
}

function errorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return null;
  }

  const code = error.code;
  return typeof code === "string" ? code : null;
}

function messageFromUnknown(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
