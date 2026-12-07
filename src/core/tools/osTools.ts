import { DynamicStructuredTool } from '@langchain/core/tools';
import { exec } from 'node:child_process';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import prompts from 'prompts';
import { z } from 'zod';
import { evaluateGuardRules } from '../vibesBridge';

const execAsync = promisify(exec);

export type ApproveMode = 'always' | 'ask' | 'never';

export interface OsToolsOptions {
  workspaceRoot?: string;
  approveMode?: ApproveMode;
  commandTimeoutMs?: number;
  onFileWritten?: (filePath: string) => void;
}

const DANGEROUS_COMMAND_PATTERNS: RegExp[] = [
  /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(?:\/|~|\$HOME|%USERPROFILE%)/i,
  /\b(?:mkfs|format|fdisk|diskpart)\b/i,
  /\b(?:curl|wget|iwr|irm)\b[^|]*\|\s*(?:sh|bash|zsh|pwsh|powershell|iex)\b/i,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
  /\b(?:shutdown|reboot|halt|poweroff)\b/i,
  /(?:~\/\.ssh|\/etc\/shadow|\/etc\/passwd|%USERPROFILE%\\\.ssh)/i,
];

const SENSITIVE_WRITE_PATTERNS: RegExp[] = [
  /(?:^|[\\/])\.git(?:[\\/]|$)/i,
  /(?:^|[\\/])\.env(?:\.[^\\/]+)?$/i,
];

function isWithinRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Resolves a path strictly within `workspaceRoot`, blocking directory traversal and symlink escapes.
 */
export async function resolveSafeWorkspacePath(
  filePath: string,
  workspaceRoot: string
): Promise<string> {
  const resolvedRoot = await realpath(path.resolve(workspaceRoot)).catch(() =>
    path.resolve(workspaceRoot)
  );
  const candidate = path.resolve(resolvedRoot, filePath);

  if (!isWithinRoot(resolvedRoot, candidate)) {
    throw new Error(`Path "${filePath}" escapes workspace root "${resolvedRoot}".`);
  }

  // Verify realpath of existing target or nearest existing ancestor to prevent symlink escapes.
  let probe = candidate;
  while (true) {
    try {
      const realProbe = await realpath(probe);
      if (!isWithinRoot(resolvedRoot, realProbe)) {
        throw new Error(`Symlink "${filePath}" resolves outside workspace root "${resolvedRoot}".`);
      }
      break;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code && code !== 'ENOENT') {
        throw err;
      }
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }

  return candidate;
}

async function requestApproval(actionLabel: string, approveMode: ApproveMode): Promise<boolean> {
  if (approveMode === 'always') return true;
  if (approveMode === 'never') return false;
  if (!process.stdin.isTTY) {
    return false;
  }
  const res = await prompts({
    type: 'confirm',
    name: 'approved',
    message: `[Approval Required] Allow ${actionLabel}?`,
    initial: false,
  });
  return Boolean(res.approved);
}

/**
 * Creates built-in OS tools scoped to a workspace root with approval gating,
 * command timeouts, and automatic guardrail auditing on file writes.
 */
export function createOsTools(options: OsToolsOptions = {}) {
  const workspaceRoot = path.resolve(options.workspaceRoot || process.cwd());
  const approveMode: ApproveMode = options.approveMode || 'always';
  const commandTimeoutMs = options.commandTimeoutMs ?? 30_000;

  const bashTool = new DynamicStructuredTool({
    name: 'bash_executor',
    description:
      'Execute a terminal command inside the workspace root. Returns stdout/stderr with timeout protection.',
    schema: z.object({
      command: z.string().describe('The shell command to execute'),
    }),
    func: async ({ command }) => {
      for (const pattern of DANGEROUS_COMMAND_PATTERNS) {
        if (pattern.test(command)) {
          return `[SECURITY BLOCKED] Command matched dangerous pattern and was rejected: ${command}`;
        }
      }

      const approved = await requestApproval(`shell command: "${command}"`, approveMode);
      if (!approved) {
        return `[APPROVAL DENIED] Command execution blocked (approveMode=${approveMode}). Pass --approve always to allow non-interactive execution.`;
      }

      try {
        process.stderr.write(`\n[OS Tool] Executing command: ${command}\n`);
        const { stdout, stderr } = await execAsync(command, {
          cwd: workspaceRoot,
          timeout: commandTimeoutMs,
          maxBuffer: 2 * 1024 * 1024,
        });
        if (stderr) return `[WARNING/STDERR]:\n${stderr}\n[STDOUT]:\n${stdout}`;
        return stdout || '[Command completed with empty stdout]';
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return `[ERROR] Failed to execute command: ${message}`;
      }
    },
  });

  const fileReaderTool = new DynamicStructuredTool({
    name: 'file_reader',
    description: 'Read the contents of a file within the workspace root.',
    schema: z.object({
      filePath: z.string().describe('Relative or workspace-scoped path to the file'),
    }),
    func: async ({ filePath }) => {
      try {
        const targetPath = await resolveSafeWorkspacePath(filePath, workspaceRoot);
        process.stderr.write(`\n[OS Tool] Reading file: ${filePath}\n`);
        const content = await readFile(targetPath, 'utf-8');
        return content.substring(0, 12000);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return `[ERROR] Failed to read file: ${message}`;
      }
    },
  });

  const fileWriterTool = new DynamicStructuredTool({
    name: 'file_writer',
    description:
      'Write or overwrite contents into a file within the workspace root and automatically run vibes-plug AST/Regex guardrails.',
    schema: z.object({
      filePath: z.string().describe('Relative or workspace-scoped path to the file'),
      content: z.string().describe('The content to write into the file'),
    }),
    func: async ({ filePath, content }) => {
      try {
        const targetPath = await resolveSafeWorkspacePath(filePath, workspaceRoot);
        for (const sensitive of SENSITIVE_WRITE_PATTERNS) {
          if (sensitive.test(targetPath)) {
            return `[SECURITY BLOCKED] Refusing to overwrite protected path: ${filePath}`;
          }
        }

        const approved = await requestApproval(`file write: "${filePath}" (${content.length} bytes)`, approveMode);
        if (!approved) {
          return `[APPROVAL DENIED] File write blocked (approveMode=${approveMode}). Pass --approve always to allow non-interactive writes.`;
        }

        process.stderr.write(`\n[OS Tool] Writing file: ${filePath}\n`);
        await mkdir(path.dirname(targetPath), { recursive: true });
        await writeFile(targetPath, content, 'utf-8');
        options.onFileWritten?.(targetPath);

        const guardAudit = await evaluateGuardRules({
          filePath: targetPath,
          code: content,
        });

        if (guardAudit.findingsCount === 0) {
          return `Successfully wrote ${filePath} (Vibes-Plug Guardrails: PASSED, ${guardAudit.rulesEvaluated} rules checked).`;
        }

        const summaryLines = guardAudit.findings.map(
          (f) => `- [${f.severity}] ${f.ruleId} (${f.skill}): ${f.name} -> ${f.remediation}`
        );
        return [
          `Wrote ${filePath}, but Vibes-Plug Guardrails reported ${guardAudit.findingsCount} finding(s) (errors: ${guardAudit.errorCount}, warnings: ${guardAudit.warnCount}):`,
          ...summaryLines,
        ].join('\n');
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return `[ERROR] Failed to write file: ${message}`;
      }
    },
  });

  return [bashTool, fileReaderTool, fileWriterTool];
}

/**
 * Returns default workspace-scoped OS tools with automatic guardrail auditing on file writes.
 */
export const getOsTools = (options: OsToolsOptions = {}) => createOsTools(options);
