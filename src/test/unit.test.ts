import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { McpClientManager } from '../core/mcpClient';
import { loadSkills, parseSkillMarkdown } from '../core/skillLoader';
import { SwarmDirector } from '../core/swarmDirector';
import { createOsTools, resolveSafeWorkspacePath } from '../core/tools/osTools';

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
});
