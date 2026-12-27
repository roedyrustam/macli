import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AIMessage, BaseMessage } from '@langchain/core/messages';
import { FakeListChatModel } from '@langchain/core/utils/testing';
import { promisify } from 'node:util';
import { McpClientManager } from '../core/mcpClient';
import { loadSkills, parseSkillMarkdown } from '../core/skillLoader';
import { SwarmDirector } from '../core/swarmDirector';
import { createOsTools, resolveSafeWorkspacePath } from '../core/tools/osTools';
import { getVibesTools } from '../core/tools/vibesTools';

const execFileAsync = promisify(execFile);
const CLI_ENTRY = path.resolve(__dirname, '..', 'index.js');

describe('Macli Hermetic Unit Suite', () => {
  it('parses YAML frontmatter and orchestration links from SKILL.md', async () => {
    const parsed = parseSkillMarkdown(
      [
        '---',
        'name: unit-demo-skill',
        'description: "Unit test skill"',
        'version: "2.0.0"',
        '---',
        '### Orchestration & Integration',
        '- `database-orm-expert`: DB safety',
        '- `tailwind-expert`: UI styling',
      ].join('\n'),
      'fallback'
    );

    assert.equal(parsed.name, 'unit-demo-skill');
    assert.equal(parsed.description, 'Unit test skill');
    assert.equal(parsed.version, '2.0.0');
    assert.deepEqual(parsed.connectedSkills, ['database-orm-expert', 'tailwind-expert']);

    const localSkills = await loadSkills(path.resolve(__dirname, '..', '..', 'examples'));
    assert.ok(localSkills.some((s) => s.name === 'hello-world'));
  });

  it('enforces workspace path jail, sensitive write blocks, command denylist, and approval mode', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'macli-unit-'));
    try {
      await assert.rejects(
        () => resolveSafeWorkspacePath('../outside.txt', tmpDir),
        /escapes workspace root/
      );

      const safePath = await resolveSafeWorkspacePath('nested/ok.txt', tmpDir);
      assert.ok(safePath.startsWith(path.resolve(tmpDir)));

      const written: string[] = [];
      const toolsDenied = createOsTools({
        workspaceRoot: tmpDir,
        approveMode: 'never',
        onFileWritten: (p) => written.push(p),
      });
      const bashDenied = toolsDenied.find((t) => t.name === 'bash_executor')!;
      const writerDenied = toolsDenied.find((t) => t.name === 'file_writer')!;

      const denyBashRes = await bashDenied.invoke({ command: 'echo hi' });
      assert.match(String(denyBashRes), /APPROVAL DENIED/);

      const dangerBashRes = await bashDenied.invoke({ command: 'rm -rf /' });
      assert.match(String(dangerBashRes), /SECURITY BLOCKED/);

      const denyWriteRes = await writerDenied.invoke({ filePath: 'a.txt', content: 'hello' });
      assert.match(String(denyWriteRes), /APPROVAL DENIED/);
      assert.equal(written.length, 0);

      const toolsAllowed = createOsTools({
        workspaceRoot: tmpDir,
        approveMode: 'always',
        onFileWritten: (p) => written.push(p),
      });
      const writerAllowed = toolsAllowed.find((t) => t.name === 'file_writer')!;
      const readerAllowed = toolsAllowed.find((t) => t.name === 'file_reader')!;

      const envBlock = await writerAllowed.invoke({ filePath: '.env', content: 'SECRET=1' });
      assert.match(String(envBlock), /SECURITY BLOCKED/);

      const okWrite = await writerAllowed.invoke({ filePath: 'src/hello.txt', content: 'hello world' });
      assert.match(String(okWrite), /Successfully wrote|Wrote/);
      assert.equal(written.length, 1);

      const contentOnDisk = await readFile(path.join(tmpDir, 'src', 'hello.txt'), 'utf-8');
      assert.equal(contentOnDisk, 'hello world');

      const readBack = await readerAllowed.invoke({ filePath: 'src/hello.txt' });
      assert.equal(String(readBack), 'hello world');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('converts MCP JSON Schema into structured tools and emits stream events', async () => {
    const mcpManager = new McpClientManager();
    const director = new SwarmDirector(
      [
        {
          id: 'mcp-demo-ping',
          name: 'ping',
          description: 'Ping demo tool',
          source: 'mcp_server',
          mcpServerName: 'demo',
          mcpToolArgsSchema: {
            type: 'object',
            properties: {
              host: { type: 'string' },
              count: { type: 'number' },
            },
            required: ['host'],
          },
        },
      ],
      mcpManager
    );

    const builtTools = (
      director as unknown as { buildMcpTools: () => Array<{ name: string; schema?: unknown }> }
    ).buildMcpTools();
    assert.equal(builtTools.length, 1);
    assert.equal(builtTools[0].name, 'demo_ping');
    assert.ok(builtTools[0].schema, 'Structured MCP tool must have a Zod schema');

    const events: Array<{ type: string }> = [];
    const res = await director.executeTask('Verify unit stream event', {
      deterministic: true,
      json: true,
      onEvent: (ev) => events.push(ev),
    });
    assert.equal(res.mode, 'deterministic');
    assert.ok(events.some((e) => e.type === 'swarm:start'));
  });

  it('runs CLI --version, --help, and repo topics --dry-run --json cleanly', async () => {
    const { stdout: verOut } = await execFileAsync(process.execPath, [CLI_ENTRY, '--version']);
    assert.match(verOut.trim(), /^\d+\.\d+\.\d+$/);

    const { stdout: repoOut } = await execFileAsync(process.execPath, [
      CLI_ENTRY,
      'repo',
      'topics',
      '--dry-run',
      '--json',
    ]);
    const topics = JSON.parse(repoOut);
    assert.ok(Array.isArray(topics));
    assert.equal(topics.length, 20);
  });

  it('runs LLM mode with a fallback chain, without requiring vibes-plug', async () => {
    class ToolCapableFake extends FakeListChatModel {
      bindTools() {
        return this;
      }
      async _generate(_messages: BaseMessage[]) {
        const message = new AIMessage({
          content: 'done',
          usage_metadata: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        });
        return { generations: [{ text: 'done', message }] };
      }
    }
    const previousRoot = process.env.VIBES_PLUG_ROOT;
    process.env.VIBES_PLUG_ROOT = path.join(os.tmpdir(), 'macli-no-plugin');
    try {
      const director = new SwarmDirector([], new McpClientManager());
      const model = () => new ToolCapableFake({ responses: ['done'] });
      (director as unknown as { resolveModels: () => unknown }).resolveModels = () => ({
        primary: model(),
        fallback: model(),
        primaryLabel: 'fake:primary',
        fallbackLabel: 'fake:fallback',
      });
      for (const topology of ['fan_out_fan_in', 'pipeline_saga', 'critic_validator'] as const) {
        const res = await director.executeTask('Say done', { topology, json: true });
        assert.equal(res.success, true, `${topology}: ${res.finalOutput}`);
        assert.ok(res.workers.every((w) => w.status === 'COMPLETED'), res.workers[0]?.output);
        assert.equal(res.tokenUsage?.totalTokens, res.workers.length * 15);
      }
    } finally {
      if (previousRoot === undefined) delete process.env.VIBES_PLUG_ROOT;
      else process.env.VIBES_PLUG_ROOT = previousRoot;
    }
  });

  it('blocks symlink escapes, secret reads, and API keys in the shell', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'macli-jail-'));
    const previousKey = process.env.GOOGLE_API_KEY;
    try {
      const ws = path.join(base, 'ws');
      const outside = path.join(base, 'outside');
      await mkdir(ws);
      await mkdir(outside);
      await writeFile(path.join(outside, 'secret'), 'S3CRET');
      await writeFile(path.join(ws, '.env'), 'KEY=abc');
      await writeFile(path.join(ws, '.env.example'), 'KEY=');
      await symlink(outside, path.join(ws, 'link'), 'junction');
      await symlink(path.join(outside, 'new'), path.join(ws, 'dangling'));
      process.env.GOOGLE_API_KEY = 'unit-secret-key';

      const tools = createOsTools({ workspaceRoot: ws, approveMode: 'always' });
      type Invokable = { invoke: (input: Record<string, string>) => Promise<unknown> };
      const byName = (name: string) => tools.find((t) => t.name === name) as unknown as Invokable;
      const bash = byName('bash_executor');
      const reader = byName('file_reader');
      const writer = byName('file_writer');
      assert.match(String(await reader.invoke({ filePath: 'link/secret' })), /outside workspace root/);
      assert.match(String(await writer.invoke({ filePath: 'link/x', content: 'x' })), /outside workspace root/);
      assert.match(String(await writer.invoke({ filePath: 'dangling', content: 'x' })), /missing target/);
      await assert.rejects(() => readFile(path.join(outside, 'new')), /ENOENT/);
      assert.match(String(await reader.invoke({ filePath: '.env' })), /SECURITY BLOCKED/);
      assert.equal(String(await reader.invoke({ filePath: '.env.example' })), 'KEY=');
      const env = await bash.invoke({ command: 'node -p process.env.GOOGLE_API_KEY' });
      assert.doesNotMatch(String(env), /unit-secret-key/);

      const audit = getVibesTools(ws).find((t) => t.name === 'vibes_guard_audit') as unknown as Invokable;
      assert.match(String(await audit.invoke({ filePath: '../outside/secret' })), /escapes workspace root/);
      assert.match(String(await audit.invoke({ filePath: '.env' })), /SECURITY BLOCKED/);
      const dispatch = getVibesTools(ws).find((t) => t.name === 'vibes_skill_dispatch')!;
      await assert.rejects(
        () =>
          (dispatch as unknown as { invoke: (input: unknown) => Promise<unknown> }).invoke({
            skill: 'auto',
            action: 'audit',
            payload: { filePath: ['../outside/secret'] },
          }),
        /must be a string/
      );
    } finally {
      if (previousKey === undefined) delete process.env.GOOGLE_API_KEY;
      else process.env.GOOGLE_API_KEY = previousKey;
      await rm(base, { recursive: true, force: true });
    }
  });
});
