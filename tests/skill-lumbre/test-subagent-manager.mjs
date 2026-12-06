#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  backUpUnmanagedTarget,
  loadDefinitions,
  renderAgent,
  renderInstructions,
  runManager,
  targetPath,
} from "../../skills/lumbre/scripts/manage-subagents.mjs";

const testDir = resolve(fileURLToPath(new URL(".", import.meta.url)));
const repoRoot = resolve(testDir, "..", "..");
const skillDir = join(repoRoot, "skills", "lumbre");
const definitions = loadDefinitions(skillDir);

function captureIo() {
  const lines = [];
  return {
    lines,
    io: {
      log: (line) => lines.push(String(line)),
      error: (line) => lines.push(String(line)),
    },
  };
}

function options(home, overrides = {}) {
  return {
    command: "install",
    runtime: "all",
    home,
    skillDir,
    dryRun: false,
    replaceManaged: false,
    replaceUnmanaged: false,
    ...overrides,
  };
}

function claudeTools(source) {
  return source
    .match(/^tools:\s*(.+)$/m)?.[1]
    .split(",")
    .map((tool) => tool.trim());
}

function assertPromptContract(agentName, source) {
  const expected = renderInstructions(
    definitions.contracts,
    definitions.contracts.agents.find((agent) => agent.name === agentName),
  ).trim();
  assert.ok(source.includes(expected), `${agentName}: generated runtime lost canonical prompt`);
}

const portable = JSON.stringify(definitions.contracts);
assert.doesNotMatch(portable, /(?:claude|codex|anthropic|openai|haiku|luna|sonnet|opus|gpt-)/i);
assert.doesNotMatch(portable, /bookkeeper/i);

for (const agent of definitions.contracts.agents) {
  const claude = renderAgent(definitions, "claude", agent.name, {
    claudeToolPrefixes: ["mcp__test_lumbre__", "mcp__claude_alias__"],
  });
  const codex = renderAgent(definitions, "codex", agent.name);
  assertPromptContract(agent.name, claude);
  assertPromptContract(agent.name, codex);
  assert.match(claude, /^model: haiku$/m);
  assert.match(codex, /^model = "gpt-5\.6-luna"$/m);
  assert.match(codex, /^description = .*model=gpt-5\.6-luna.*tools se heredan/m);
  assert.match(codex, /^model_reasoning_effort = "low"$/m);
  assert.doesNotMatch(codex, /^tools\s*=/m, "Codex cannot enforce a per-agent tool allowlist");
  assert.deepEqual(
    claudeTools(claude),
    ["mcp__test_lumbre__", "mcp__claude_alias__"].flatMap((prefix) =>
      agent.allowedOperations.map((operation) => `${prefix}${operation}`),
    ),
  );
  assert.doesNotMatch(`${claude}\n${codex}`, /bookkeeper/i);
}

// Sin `--claude-tool-prefix`, Claude recibe los tres alias reales del conector
// (CLI, claude.ai con «Lumbre» y claude.ai en minúscula): un alias que falte deja
// al subagente sin tools aunque el MCP esté conectado.
const defaultPrefixes = ["mcp__lumbre__", "mcp__claude_ai_Lumbre__", "mcp__claude_ai_lumbre__"];
assert.deepEqual(definitions.runtimeProfiles.profiles.claude.defaultToolPrefixes, defaultPrefixes);
for (const agent of definitions.contracts.agents) {
  assert.deepEqual(
    claudeTools(renderAgent(definitions, "claude", agent.name)),
    defaultPrefixes.flatMap((prefix) =>
      agent.allowedOperations.map((operation) => `${prefix}${operation}`),
    ),
    `${agent.name}: default Claude tools must cover the three connector aliases`,
  );
}
assert.ok(
  claudeTools(renderAgent(definitions, "claude", "lumbre-reader")).includes(
    "mcp__claude_ai_lumbre__get_task",
  ),
  "the lowercase claude.ai alias must be covered by default",
);

const taggerContract = definitions.contracts.agents.find((agent) => agent.name === "lumbre-tagger");
const taggerPrompt = renderInstructions(definitions.contracts, taggerContract);
assert.match(taggerPrompt, /taskId[\s\S]*primero con get_task/i);
assert.match(taggerPrompt, /content íntegro devuelto por get_task/i);
assert.match(taggerPrompt, /No copies el texto de display de list_tasks/i);
assert.match(taggerPrompt, /Conserva byte a byte el resto del contenido/i);
assert.match(taggerPrompt, /éxito parcial/i);
assert.match(taggerPrompt, /refresh_sync una sola vez[\s\S]*relee una segunda vez/i);
assert.match(taggerPrompt, /limita mutate_tasks a operaciones update con taskId y content/i);
assert.match(taggerContract.description, /Solo para lotes de 5 o más tareas; una etiqueta suelta la cambia la sesión principal con mutate_tasks/);
assert.match(renderAgent(definitions, "claude", "lumbre-tagger"), /description: .*Solo para lotes de 5 o más tareas/);
assert.match(taggerPrompt, /solo en lotes de 5 o más tareas; hasta 4 las cambia el coordinador con mutate_tasks/);
assert.ok(!taggerContract.allowedOperations.includes("organize"));
assert.ok(!taggerContract.allowedOperations.includes("update_task"));
assert.match(taggerPrompt, /@not-done es una señal humana/i);
// Cierre sin @wip, con la única excepción del agente despachado que sigue trabajando.
assert.match(taggerPrompt, /si el encargo cierra el lote o el turno, escribe @acked/i);
assert.match(taggerPrompt, /agente despachado sigue trabajando en la tarea, no escribas @acked/i);

const readerContract = definitions.contracts.agents.find((agent) => agent.name === "lumbre-reader");
assert.deepEqual(readerContract.allowedOperations, [
  "refresh_sync",
  "list_lists",
  "list_organizations",
  "list_tasks",
  "get_task",
  "read_attachment",
  "get_list",
  "get_list_links",
  "get_task_links",
  "get_agenda",
  "list_brl_entries",
  "list_habits",
]);
assert.match(renderInstructions(definitions.contracts, readerContract), /estrictamente read-only/i);

const dailyContract = definitions.contracts.agents.find(
  (agent) => agent.name === "lumbre-daily-operator",
);
// `organize` es la tool que borra y reorganiza (lumbre-mcp, 2026-09-19): la
// frontera del daily operator ya no es una regla en prosa, es que esa tool no
// está en su allowlist y sus ops no existen en `mutate_tasks`. Las nueve tools
// sueltas de antes (`delete_task`, `remove_section`…) ya no existen en el MCP.
for (const forbiddenOperation of ["organize", "delete_task", "remove_section", "move_to_list"]) {
  assert.ok(
    !dailyContract.allowedOperations.includes(forbiddenOperation),
    `daily operator unexpectedly allows ${forbiddenOperation}`,
  );
}
const dailyPrompt = renderInstructions(definitions.contracts, dailyContract);
assert.ok(dailyContract.allowedOperations.includes("mutate_tasks"));
assert.match(dailyPrompt, /Borrar tareas, proyectos, áreas, secciones, adjuntos/i);
assert.match(dailyPrompt, /mover tareas entre ellos; triar o reorganizar backlogs/i);
assert.match(dailyPrompt, /esas ops no existen en mutate_tasks, viven en organize/i);
assert.match(dailyPrompt, /refresh_sync una vez y relee una segunda vez/i);
assert.match(dailyPrompt, /@acked, @wip, @done o @not-done/i);

const temporaryHome = await mkdtemp(join(tmpdir(), "lumbre-subagents-test-"));
try {
  let capture = captureIo();
  assert.equal(runManager(options(temporaryHome, { dryRun: true }), capture.io), 0);
  assert.ok(capture.lines.some((line) => line.startsWith("PLAN claude/lumbre-tagger")));
  assert.equal(existsSync(join(temporaryHome, ".claude")), false, "dry-run wrote files");

  const preexistingPath = targetPath(definitions, "claude", "lumbre-tagger", temporaryHome);
  mkdirSync(dirname(preexistingPath), { recursive: true });
  writeFileSync(preexistingPath, "personal agent\n");
  capture = captureIo();
  assert.equal(runManager(options(temporaryHome), capture.io), 1);
  assert.match(capture.lines.join("\n"), /ABORT no files written/);
  assert.equal(
    existsSync(targetPath(definitions, "claude", "lumbre-reader", temporaryHome)),
    false,
    "a conflicting file caused a partial install",
  );
  assert.equal(existsSync(join(temporaryHome, ".codex")), false);
  unlinkSync(preexistingPath);

  capture = captureIo();
  assert.equal(runManager(options(temporaryHome), capture.io), 0);
  assert.equal(
    capture.lines.filter((line) => line.startsWith("WRITE ")).length,
    6,
    "first install must generate both adapters for all three agents",
  );

  capture = captureIo();
  assert.equal(runManager(options(temporaryHome), capture.io), 0);
  assert.equal(capture.lines.filter((line) => line.startsWith("KEEP ")).length, 6);

  const managedPath = targetPath(definitions, "claude", "lumbre-tagger", temporaryHome);
  const managedExpected = renderAgent(definitions, "claude", "lumbre-tagger");
  writeFileSync(managedPath, `${managedExpected}\nlocal drift\n`);
  capture = captureIo();
  assert.equal(runManager(options(temporaryHome), capture.io), 1);
  assert.match(capture.lines.join("\n"), /REFUSE claude\/lumbre-tagger managed-stale/);
  assert.match(readFileSync(managedPath, "utf8"), /local drift/);

  capture = captureIo();
  assert.equal(
    runManager(options(temporaryHome, { replaceManaged: true }), capture.io),
    0,
  );
  assert.equal(readFileSync(managedPath, "utf8"), managedExpected);
  assert.deepEqual(
    readdirSync(dirname(managedPath)).filter((name) => name.includes(".bak-")),
    [],
    "managed-stale replacement must not create a backup",
  );

  const unmanagedPath = targetPath(definitions, "codex", "lumbre-reader", temporaryHome);
  writeFileSync(unmanagedPath, "name = \"personal-reader\"\n");
  capture = captureIo();
  assert.equal(
    runManager(options(temporaryHome, { replaceManaged: true }), capture.io),
    1,
  );
  assert.match(capture.lines.join("\n"), /REFUSE codex\/lumbre-reader unmanaged/);
  assert.equal(readFileSync(unmanagedPath, "utf8"), "name = \"personal-reader\"\n");

  const backupsOf = () =>
    readdirSync(dirname(unmanagedPath)).filter((name) => name.includes(".bak-"));
  capture = captureIo();
  assert.equal(
    runManager(options(temporaryHome, { replaceUnmanaged: true, dryRun: true }), capture.io),
    0,
  );
  assert.match(capture.lines.join("\n"), /PLAN BACKUP codex\/lumbre-reader/);
  assert.equal(readFileSync(unmanagedPath, "utf8"), "name = \"personal-reader\"\n");
  assert.deepEqual(backupsOf(), []);

  capture = captureIo();
  assert.equal(
    runManager(options(temporaryHome, { replaceUnmanaged: true }), capture.io),
    0,
  );
  assert.match(capture.lines.join("\n"), /BACKUP codex\/lumbre-reader: .*\.bak-\d{8}T\d{6}/);
  const [backupName] = backupsOf();
  assert.match(backupName, /^lumbre-reader\.toml\.bak-\d{8}T\d{6}$/);
  assert.equal(
    readFileSync(join(dirname(unmanagedPath), backupName), "utf8"),
    "name = \"personal-reader\"\n",
  );
  const fixedDate = new Date("2026-12-06T10:20:30Z");
  const firstBackup = backUpUnmanagedTarget(unmanagedPath, fixedDate);
  const secondBackup = backUpUnmanagedTarget(unmanagedPath, fixedDate);
  assert.equal(firstBackup, `${unmanagedPath}.bak-20261206T102030`);
  assert.equal(secondBackup, `${firstBackup}-1`);
  assert.ok(existsSync(firstBackup) && existsSync(secondBackup));
  assert.equal(readFileSync(unmanagedPath, "utf8"), renderAgent(definitions, "codex", "lumbre-reader"));
  // NTFS no tiene bits de permiso: Node devuelve 0o666 en win32.
  if (process.platform !== "win32") assert.equal(statSync(unmanagedPath).mode & 0o777, 0o600);

  capture = captureIo();
  assert.equal(
    runManager(options(temporaryHome, { command: "check" }), capture.io),
    0,
  );
  assert.equal(capture.lines.filter((line) => line.startsWith("OK ")).length, 6);

  const customPrefixes = ["mcp__lumbre__", "mcp__claude_ai_Lumbre__"];
  capture = captureIo();
  assert.equal(
    runManager(
      options(temporaryHome, {
        replaceManaged: true,
        claudeToolPrefixes: customPrefixes,
      }),
      capture.io,
    ),
    0,
  );
  capture = captureIo();
  assert.equal(
    runManager(options(temporaryHome, { command: "check" }), capture.io),
    0,
  );
  assert.match(capture.lines.join("\n"), /NOTE Claude: recovered managed tool prefixes/);
  capture = captureIo();
  assert.equal(
    runManager(options(temporaryHome, { replaceManaged: true }), capture.io),
    0,
  );
  assert.match(
    readFileSync(managedPath, "utf8"),
    /mcp__claude_ai_Lumbre__refresh_sync/,
    "updating without explicit prefixes must preserve managed Claude aliases",
  );

  const inconsistentPath = targetPath(definitions, "claude", "lumbre-reader", temporaryHome);
  writeFileSync(inconsistentPath, renderAgent(definitions, "claude", "lumbre-reader"));
  assert.throws(
    () => runManager(options(temporaryHome, { command: "check" }), captureIo().io),
    /managed Claude agents disagree on tool prefixes/,
  );
} finally {
  await rm(temporaryHome, { recursive: true, force: true });
}

// El script debe correr cuando se invoca a través de un enlace simbólico
// (p.ej. ~/.agents apuntando a otra ruta). import.meta.url llega con la ruta
// REAL (enlaces resueltos); si el guard compara contra process.argv[1] sin
// resolver enlaces, main() nunca corre y el proceso sale con 0 sin escribir
// nada ni imprimir nada. Un exit code en verde no basta: hace falta salida y
// ficheros escritos.
const scriptPath = resolve(repoRoot, "skills", "lumbre", "scripts", "manage-subagents.mjs");
const symlinkDir = await mkdtemp(join(tmpdir(), "lumbre-subagents-symlink-"));
const symlinkHome = await mkdtemp(join(tmpdir(), "lumbre-subagents-symlink-home-"));
try {
  let symlinkScript = join(symlinkDir, "manage-subagents.mjs");
  if (process.platform === "win32") {
    // Windows sin modo desarrollador no crea symlinks de fichero (EPERM); la skill
    // se usa por una junction de directorio, que no pide privilegios.
    const linkedScripts = join(symlinkDir, "scripts");
    symlinkSync(dirname(scriptPath), linkedScripts, "junction");
    symlinkScript = join(linkedScripts, "manage-subagents.mjs");
  } else {
    symlinkSync(scriptPath, symlinkScript);
  }
  const result = spawnSync(
    process.execPath,
    [symlinkScript, "install", "--runtime", "all", "--home", symlinkHome, "--skill-dir", skillDir],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, `symlink invocation must exit 0: ${result.stderr}`);
  assert.match(
    result.stdout,
    /WRITE claude\/lumbre-tagger/,
    "symlink invocation produced no output; main() did not run",
  );
  assert.equal(
    existsSync(targetPath(definitions, "claude", "lumbre-tagger", symlinkHome)),
    true,
    "symlink invocation must write files; main() did not run",
  );
} finally {
  await rm(symlinkDir, { recursive: true, force: true });
  await rm(symlinkHome, { recursive: true, force: true });
}

console.log("lumbre subagent manager: ok (contracts=3, adapters=6)");
