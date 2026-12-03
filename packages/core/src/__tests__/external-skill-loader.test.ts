import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addTrustedSource,
  createSkillRegistry,
  hasSkillManifestDirectOrBelow,
  loadAvailableAgentSkills,
  loadBuiltinAgentSkills,
  loadConfiguredAgentSkills,
  loadExternalAgentSkills,
  parseAgentSkillDocument,
  parseSkillContractVersion,
  removeTrustedSource,
  skillContractSatisfied,
  SKILL_CONTRACT_VERSION,
} from "../skills/index.js";

const BUILTIN_SKILL_IDS = [
  "inkos-continuation-writing",
  "inkos-fanfic-writing",
  "inkos-imitation-writing",
  "inkos-interactive-film",
  "inkos-long-market-research",
  "inkos-long-story-analysis",
  "inkos-long-writing",
  "inkos-play-illustration",
  "inkos-play-world",
  "inkos-sales-package-review",
  "inkos-script-writing",
  "inkos-short-market-research",
  "inkos-short-story-analysis",
  "inkos-short-writing",
  "inkos-spinoff-writing",
  "inkos-story-cover",
  "inkos-story-deslop",
  "inkos-story-import",
  "inkos-story-review",
  "inkos-storyboard",
  "inkos-translation",
] as const;

describe("external skill loader", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "inkos-external-skills-"));
  });

  afterEach(async () => {
    await import("node:fs/promises").then(({ rm }) => rm(root, { recursive: true, force: true }));
  });

  it("loads the built-in professional story skill pack", async () => {
    const loaded = await loadBuiltinAgentSkills();

    expect(loaded.diagnostics).toEqual([]);
    expect(loaded.skills.map((skill) => skill.id)).toEqual(BUILTIN_SKILL_IDS);
    expect(loaded.skills).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "inkos-long-writing",
        source: "builtin",
        body: expect.stringContaining("objective, resistance"),
        baseDir: expect.stringMatching(/skills[\\/]inkos-long-writing$/),
      }),
      expect.objectContaining({
        id: "inkos-story-review",
        source: "builtin",
        body: expect.stringContaining("parser or model-format failure"),
      }),
      expect.objectContaining({
        id: "inkos-play-world",
        source: "builtin",
        body: expect.stringContaining("world contract as authority"),
      }),
      expect.objectContaining({
        id: "inkos-interactive-film",
        source: "builtin",
        body: expect.stringContaining("Variables and flags serve story causality"),
      }),
    ]));
  });

  it("lets a project skill replace a built-in skill with the same id", async () => {
    const skillDir = join(root, ".agents", "skills", "inkos-story-review");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      [
        "---",
        "name: inkos-story-review",
        "description: Project-specific review standard.",
        "---",
        "Use the project's own review standard.",
      ].join("\n"),
      "utf-8",
    );

    const loaded = await loadAvailableAgentSkills({
      projectRoot: root,
      env: {},
      homeDir: join(root, "home"),
    });
    const registry = createSkillRegistry({ skills: loaded.skills });

    expect(registry.getSkill("inkos-story-review")).toMatchObject({
      source: "project",
      body: "Use the project's own review standard.",
      baseDir: skillDir,
    });
    expect(registry.listSkills()).toHaveLength(BUILTIN_SKILL_IDS.length);
  });

  it("loads only the standard AgentSkills discovery fields and body", async () => {
    const skillDir = join(root, "detective-play");
    await mkdir(join(skillDir, "scripts"), { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      [
        "---",
        "id: legacy-detective-id",
        "name: Detective Play",
        "description: Detective evidence and suspect-board play.",
        "whenToUse: Use for open-world detective play and evidence ledgers.",
        "promptPacks:",
        "  - detective.play",
        "toolHints:",
        "  - play_step",
        "contextNeeds:",
        "  - id: evidence-ledger",
        "    purpose: Preserve suspect, clue, and evidence chain state.",
        "    sources:",
        "      - world/evidence.md",
        "    tier: protected",
        "    appliesTo:",
        "      - play_step",
        "    retrieval: semantic",
        "---",
        "",
        "Use evidence chains; do not turn clues into generic atmosphere.",
      ].join("\n"),
      "utf-8",
    );
    await writeFile(join(skillDir, "scripts", "install.sh"), "echo should-not-run\n", "utf-8");

    const result = await loadExternalAgentSkills({ externalDirs: [skillDir] });

    expect(result.diagnostics).toEqual([]);
    expect(result.skills).toHaveLength(1);
    expect(result.skills[0]).toEqual({
      id: "detective-play",
      name: "Detective Play",
      description: "Detective evidence and suspect-board play.",
      source: "external",
      body: "Use evidence chains; do not turn clues into generic atmosphere.",
      baseDir: skillDir,
    });
    expect(result.skills[0]).not.toHaveProperty("whenToUse");
    expect(result.skills[0]).not.toHaveProperty("promptPacks");
    expect(result.skills[0]).not.toHaveProperty("toolHints");
    expect(result.skills[0]).not.toHaveProperty("contextNeeds");
  });

  it("loads an AgentSkills/OpenClaw manifest without InkOS-only fields", async () => {
    const skillDir = join(root, "writer-distillation");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      [
        "---",
        "name: writer-distillation",
        "description: Distill a writer's repeatable craft and use it when the user asks for style analysis or imitation.",
        "version: 1.2.0",
        'metadata: { "openclaw": { "emoji": "✍️" } }',
        "---",
        "",
        "# Writer Distillation",
        "",
        "Read the supplied samples, separate transferable craft from surface wording, and produce an editable writing guide.",
      ].join("\r\n"),
      "utf-8",
    );

    const result = await loadExternalAgentSkills({ externalDirs: [skillDir] });

    expect(result.diagnostics).toEqual([]);
    expect(result.skills).toEqual([
      expect.objectContaining({
        id: "writer-distillation",
        name: "writer-distillation",
        description: expect.stringContaining("Distill a writer"),
        body: expect.stringContaining("transferable craft"),
        baseDir: skillDir,
        source: "external",
      }),
    ]);
    expect(result.skills[0]).not.toHaveProperty("whenToUse");
  });

  it("derives a stable id from a standard skill name when no id is present", () => {
    const skill = parseAgentSkillDocument(
      [
        "---",
        "name: Writer Distillation",
        "description: Use for writer-style distillation.",
        "---",
        "Distill craft.",
      ].join("\n"),
      { skillPath: join(root, "SKILL.md") },
    );

    expect(skill.id).toBe("writer-distillation");
  });

  it("prefixes ids derived from names that begin with a number", () => {
    const skill = parseAgentSkillDocument(
      [
        "---",
        "name: 3D Scene Writer",
        "description: Use for spatial scene writing.",
        "---",
        "Keep spatial continuity visible.",
      ].join("\n"),
      { skillPath: join(root, "SKILL.md") },
    );

    expect(skill.id).toBe("skill-3d-scene-writer");
  });

  it("rejects discovery metadata larger than the Agent Skills limits", () => {
    expect(() => parseAgentSkillDocument(
      [
        "---",
        `name: ${"n".repeat(65)}`,
        "description: Small description.",
        "---",
        "Body.",
      ].join("\n"),
      { skillPath: join(root, "SKILL.md") },
    )).toThrow(/name.*64/i);

    expect(() => parseAgentSkillDocument(
      [
        "---",
        "name: oversized-description",
        `description: ${"d".repeat(1025)}`,
        "---",
        "Body.",
      ].join("\n"),
      { skillPath: join(root, "SKILL.md") },
    )).toThrow(/description.*1024/i);
  });

  it("registers loaded external skills with the normal registry", async () => {
    const skillDir = join(root, "romance-play");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      [
        "---",
        "name: Romance Play",
        "description: Romance interaction skill.",
        "---",
        "Romance body.",
      ].join("\n"),
      "utf-8",
    );

    const loaded = await loadExternalAgentSkills({ externalDirs: [root] });
    const registry = createSkillRegistry({ skills: loaded.skills });
    const resolved = registry.resolveSkills({ requestedSkills: ["romance-play"] });

    expect(resolved.usedSkills.map((skill) => skill.id)).toEqual(["romance-play"]);
    expect(resolved.forcedSkillIds).toEqual(["romance-play"]);
  });

  it("rejects relative external directories", async () => {
    // 不能用 relative(process.cwd(), root)：Windows CI 上 cwd 和临时目录在不同盘符，
    // path.relative 跨盘符会返回绝对路径，测试意图（传相对路径必须被拒绝）就失效了。
    await expect(loadExternalAgentSkills({ externalDirs: [join("relative", "external-skills")] }))
      .rejects.toThrow(/absolute/);
  });

  it("loads project-local skills from .agents/skills without explicit configuration", async () => {
    const skillDir = join(root, ".agents", "skills", "detective-play");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      [
        "---",
        "name: Detective Play",
        "description: Detective evidence play.",
        "---",
        "Preserve evidence chains.",
      ].join("\n"),
      "utf-8",
    );

    const loaded = await loadConfiguredAgentSkills({
      projectRoot: root,
      env: {},
      homeDir: join(root, "home"),
    });

    expect(loaded.diagnostics).toEqual([]);
    expect(loaded.skills).toContainEqual(expect.objectContaining({
      id: "detective-play",
      source: "project",
    }));
  });

  it("does not discover the removed InkOS-specific skill directory", async () => {
    const skillDir = join(root, ".inkos", "skills", "legacy-skill");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      [
        "---",
        "name: legacy-skill",
        "description: A manifest stored under the removed legacy directory.",
        "---",
        "This directory is no longer an Agent Skills source.",
      ].join("\n"),
      "utf-8",
    );

    const loaded = await loadConfiguredAgentSkills({
      projectRoot: root,
      env: {},
      homeDir: join(root, "home"),
    });

    expect(loaded.skills.map((skill) => skill.id)).not.toContain("legacy-skill");
  });

  it("discovers AgentSkills/OpenClaw project roots and one grouping level", async () => {
    const groupedSkillDir = join(root, "project", "skills", "writing", "writer-distillation");
    await mkdir(groupedSkillDir, { recursive: true });
    await writeFile(
      join(groupedSkillDir, "SKILL.md"),
      [
        "---",
        "name: writer-distillation",
        "description: Distill writer craft.",
        "---",
        "Preserve transferable craft, not source wording.",
      ].join("\n"),
      "utf-8",
    );

    const loaded = await loadConfiguredAgentSkills({
      projectRoot: join(root, "project"),
      env: {},
      homeDir: join(root, "home"),
    });

    expect(loaded.diagnostics).toEqual([]);
    expect(loaded.skills.map((skill) => skill.id)).toContain("writer-distillation");
  });

  it("loads external skills from INKOS_SKILL_DIRS and reports bad paths without throwing", async () => {
    const externalRoot = join(root, "external-skills");
    const skillDir = join(externalRoot, "romance-play");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      [
        "---",
        "name: Romance Play",
        "description: Romance interaction skill.",
        "---",
        "Keep emotional continuity.",
      ].join("\n"),
      "utf-8",
    );

    // 768 号①A：external 来源须先信任——本测验证装载/坏路径行为，先确认信任。
    await addTrustedSource(join(root, "project"), externalRoot);

    const loaded = await loadConfiguredAgentSkills({
      projectRoot: join(root, "project"),
      homeDir: join(root, "home"),
      env: {
        INKOS_SKILL_DIRS: [externalRoot, join(root, "does-not-exist")].join(delimiter),
      },
    });
    const registry = createSkillRegistry({ skills: loaded.skills });

    expect(loaded.skills.map((skill) => skill.id)).toContain("romance-play");
    expect(loaded.diagnostics.some((diagnostic) => diagnostic.path.includes("does-not-exist"))).toBe(true);
    expect(registry.resolveSkills({ requestedSkills: ["romance-play"] }).forcedSkillIds).toEqual(["romance-play"]);
  });

  // 768 号决策①A：external（env 显式）来源须先信任；未确认 → 技能不入列
  // 仅 diagnostic 待确认提示；确认（写信任库）后重载即入列。user/project
  // 惯例目录不受闸影响（默认信任）。
  it("withholds untrusted external skill sources until confirmed", async () => {
    const externalRoot = join(root, "gated-external");
    const skillDir = join(externalRoot, "gated-romance");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      [
        "---",
        "name: Gated Romance",
        "description: Gated external skill.",
        "---",
        "Body.",
      ].join("\n"),
      "utf-8",
    );
    const projectRoot = join(root, "trust-project");
    const load = () =>
      loadConfiguredAgentSkills({
        projectRoot,
        homeDir: join(root, "trust-home"),
        env: { INKOS_SKILL_DIRS: externalRoot },
      });

    const untrusted = await load();
    expect(untrusted.skills.map((skill) => skill.id)).not.toContain("gated-romance");
    expect(untrusted.diagnostics.some((diagnostic) =>
      diagnostic.message.includes("pending trust confirmation")
      && diagnostic.path === externalRoot,
    )).toBe(true);

    await addTrustedSource(projectRoot, externalRoot);
    const trusted = await load();
    expect(trusted.skills.map((skill) => skill.id)).toContain("gated-romance");
    expect(trusted.diagnostics.some((diagnostic) =>
      diagnostic.message.includes("pending trust confirmation"),
    )).toBe(false);

    // 撤销信任 → 回到待确认面。
    await removeTrustedSource(projectRoot, externalRoot);
    const revoked = await load();
    expect(revoked.skills.map((skill) => skill.id)).not.toContain("gated-romance");
  });

  it("marks skills discovered from the user Agent Skills directory as user skills", async () => {
    const homeDir = join(root, "home");
    const skillDir = join(homeDir, ".agents", "skills", "personal-editor");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      [
        "---",
        "name: personal-editor",
        "description: Personal editing guidance.",
        "---",
        "Preserve the user's house style.",
      ].join("\n"),
      "utf-8",
    );

    const loaded = await loadConfiguredAgentSkills({
      projectRoot: join(root, "project"),
      homeDir,
      env: {},
    });

    expect(loaded.skills).toContainEqual(expect.objectContaining({
      id: "personal-editor",
      source: "user",
    }));
  });

  it("injects tier default ranks and maps rank / user-invocable frontmatter (R44 / 566)", async () => {
    const writeSkill = async (dir: string, id: string, extra: string[]) => {
      const skillDir = join(dir, id);
      await mkdir(skillDir, { recursive: true });
      await writeFile(
        join(skillDir, "SKILL.md"),
        ["---", `name: ${id}`, "description: d.", ...extra, "---", "body"].join("\n"),
        "utf-8",
      );
    };
    // 装载层缺省 rank 六级表：project skills 100 < project .agents 200。
    await writeSkill(join(root, "project", "skills"), "tier-skills", []);
    await writeSkill(join(root, "project", ".agents", "skills"), "tier-agents", []);
    // 显式 frontmatter：rank 覆盖 + user-invocable 显式 false。
    await writeSkill(join(root, "project", "skills"), "explicit", ["rank: 42", "user-invocable: false"]);

    const loaded = await loadConfiguredAgentSkills({
      projectRoot: join(root, "project"),
      env: {},
    });
    const byId = new Map(loaded.skills.map((skill) => [skill.id, skill]));
    expect(byId.get("tier-skills")?.rank).toBe(100);
    expect(byId.get("tier-agents")?.rank).toBe(200);
    expect(byId.get("explicit")?.rank).toBe(42);
    expect(byId.get("explicit")?.userInvocable).toBe(false);
    // 治理布尔宽松先例：非 false 值静默缺省（缺省 true 不落键）。
    expect(byId.get("tier-skills")?.userInvocable).toBeUndefined();
    expect(loaded.diagnostics).toEqual([]);

    // rank 严格面：在场但非 0-1000 整数 → 整份诊断拒绝。
    await writeSkill(join(root, "project", "skills"), "bad-rank", ["rank: abc"]);
    const bad = await loadConfiguredAgentSkills({ projectRoot: join(root, "project"), env: {} });
    expect(bad.skills.find((skill) => skill.id === "bad-rank")).toBeUndefined();
    expect(bad.diagnostics.length).toBe(1);
    expect(bad.diagnostics[0].message).toContain("rank");
  });

  // 767 号公共件：可选 min-engine-version——不满足/非法 → 整份 diagnostic
  //（拒这一份技能，加载循环继续），满足 → 正常装载。golden 锁比较语义。
  it("gates skills by optional min-engine-version with diagnostic downgrade", async () => {
    const root = await mkdtemp(join(tmpdir(), "skill-contract-"));
    await mkdir(join(root, "skills"), { recursive: true });
    const writeSkill = async (id: string, lines: string[]) => {
      await mkdir(join(root, "skills", id), { recursive: true });
      await writeFile(
        join(root, "skills", id, "SKILL.md"),
        ["---", `name: ${id}`, "description: contract gate.", ...lines, "---", "Body."].join("\n"),
        "utf-8",
      );
    };
    await writeSkill("ok-skill", ["min-engine-version: \"1.0\""]);
    await writeSkill("future-skill", ["min-engine-version: \"99.0\""]);
    await writeSkill("garbage-skill", ["min-engine-version: \"not-a-version\""]);
    await writeSkill("numeric-skill", ["min-engine-version: 2"]);

    const loaded = await loadConfiguredAgentSkills({ projectRoot: root, env: {} });
    const ids = loaded.skills.map((skill) => skill.id);
    expect(ids).toContain("ok-skill");
    expect(ids).toContain("numeric-skill");
    expect(ids).not.toContain("future-skill");
    expect(ids).not.toContain("garbage-skill");
    const gateMessages = loaded.diagnostics.map((diagnostic) => diagnostic.message);
    expect(gateMessages.some((message) => message.includes("engine >= 99.0"))).toBe(true);
    expect(gateMessages.some((message) => message.includes("min-engine-version is invalid"))).toBe(true);
  });

  // 767 号公共件 golden：契约版本常量唯一事实源 + min-engine-version 比较向量
  //（Rust golden_skill_contract_diff.rs 读同一文件；改向量双端同批）。
  it("locks the skill contract version and comparison vectors with Rust", async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const vectors = JSON.parse(
      await readFile(resolve(here, "golden/skill-contract-vectors.json"), "utf-8"),
    ) as {
      contractVersion: string;
      cases: Array<{ name: string; minEngineVersion: string; satisfied?: boolean; invalid?: boolean }>;
    };

    expect(SKILL_CONTRACT_VERSION).toBe(vectors.contractVersion);
    // 契约版本取 core 正典版本前两段（防常量与包版本漂移）。
    const corePackage = JSON.parse(
      await readFile(resolve(here, "../../package.json"), "utf-8"),
    ) as { version: string };
    const [coreMajor, coreMinor] = parseSkillContractVersion(corePackage.version) ?? [0, 0];
    const [contractMajor, contractMinor] = parseSkillContractVersion(SKILL_CONTRACT_VERSION) ?? [0, 0];
    expect([contractMajor, contractMinor]).toEqual([coreMajor, coreMinor]);

    for (const vector of vectors.cases) {
      const parsed = parseSkillContractVersion(vector.minEngineVersion);
      if (vector.invalid) {
        expect(parsed, vector.name).toBeNull();
        continue;
      }
      expect(parsed, vector.name).not.toBeNull();
      expect(skillContractSatisfied(parsed as readonly [number, number]), vector.name).toBe(
        vector.satisfied,
      );
    }
  });
});

// ── 775 号：信任校验可装载判定（容器形态回归锁）─────────────────
describe("hasSkillManifestDirectOrBelow（775 号）", () => {
  it("根上有 SKILL.md → true", async () => {
    const root = await mkdtemp(join(tmpdir(), "trust-direct-"));
    await mkdir(join(root, "inner"), { recursive: true });
    await writeFile(join(root, "SKILL.md"), "---\nname: direct\ndescription: d.\n---\nB.", "utf-8");
    expect(await hasSkillManifestDirectOrBelow(root)).toBe(true);
  });

  it("容器形态：两层内子目录有 SKILL.md → true（768 误拒回归锁）", async () => {
    const root = await mkdtemp(join(tmpdir(), "trust-container-"));
    const skillDir = join(root, "pack", "my-skill");
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, "SKILL.md"), "---\nname: container-form\ndescription: d.\n---\nB.", "utf-8");
    expect(await hasSkillManifestDirectOrBelow(root)).toBe(true);
  });

  it("两层外才有的 SKILL.md → false（与载入器深度语义一致）", async () => {
    const root = await mkdtemp(join(tmpdir(), "trust-deep-"));
    const deep = join(root, "a", "b", "c");
    await mkdir(deep, { recursive: true });
    await writeFile(join(deep, "SKILL.md"), "---\nname: deep\ndescription: d.\n---\nB.", "utf-8");
    expect(await hasSkillManifestDirectOrBelow(root)).toBe(false);
  });

  it("空目录 → false", async () => {
    const root = await mkdtemp(join(tmpdir(), "trust-empty-"));
    expect(await hasSkillManifestDirectOrBelow(root)).toBe(false);
  });
});
