#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const VERSION = '0.1.0';
const COMMON_PORTS = [3000, 3001, 4200, 5173, 5174, 8000, 8080, 9000];

export function parseArgs(argv) {
  const args = { ports: [], json: false, kill: false, yes: false, signal: 'SIGTERM', timeout: 1500, common: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--version' || arg === '-v') args.version = true;
    else if (arg === '--json') args.json = true;
    else if (arg === '--kill') args.kill = true;
    else if (arg === '--yes' || arg === '-y') args.yes = true;
    else if (arg === '--common') args.common = true;
    else if (arg === '--signal') args.signal = argv[++i];
    else if (arg === '--timeout') args.timeout = Number(argv[++i]);
    else if (arg === '--ports') args.ports.push(...parsePorts(argv[++i]));
    else if (/^\d/.test(arg)) args.ports.push(...parsePorts(arg));
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (args.common || args.ports.length === 0) args.ports.push(...COMMON_PORTS);
  args.ports = [...new Set(args.ports)].sort((a, b) => a - b);
  if (!Number.isFinite(args.timeout) || args.timeout < 100) throw new Error('--timeout must be at least 100ms');
  if (!/^SIG[A-Z0-9]+$/.test(args.signal)) throw new Error('--signal must look like SIGTERM or SIGKILL');
  return args;
}

export function parsePorts(value) {
  if (!value) throw new Error('Missing port value');
  const ports = [];
  for (const part of String(value).split(',')) {
    if (part.includes('-')) {
      const [start, end] = part.split('-').map(Number);
      validatePort(start); validatePort(end);
      if (end < start) throw new Error(`Invalid port range: ${part}`);
      for (let p = start; p <= end; p++) ports.push(p);
    } else {
      const p = Number(part.trim());
      validatePort(p);
      ports.push(p);
    }
  }
  return ports;
}

function validatePort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid port: ${port}`);
}

export function parseLsof(output) {
  const rows = [];
  const lines = String(output || '').split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const command = parts[0];
    const pid = Number(parts[1]);
    if (!Number.isInteger(pid)) continue;
    const user = parts[2] || '';
    const name = parts.slice(8).join(' ') || parts.at(-1) || '';
    rows.push({ command, pid, user, name });
  }
  return dedupeProcesses(rows);
}

function dedupeProcesses(rows) {
  const map = new Map();
  for (const row of rows) map.set(row.pid, row);
  return [...map.values()].sort((a, b) => a.pid - b.pid);
}

export function findPortProcesses(port, runner = execFileSync) {
  validatePort(port);
  const platform = os.platform();
  try {
    if (platform === 'win32') return findWindows(port, runner);
    const out = runner('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return parseLsof(out).map(row => ({ ...row, port }));
  } catch {
    return [];
  }
}

function findWindows(port, runner) {
  const output = runner('cmd.exe', ['/c', `netstat -ano | findstr :${port}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const pids = new Set();
  for (const line of output.split(/\r?\n/)) {
    if (!/LISTENING/i.test(line)) continue;
    const pid = Number(line.trim().split(/\s+/).at(-1));
    if (Number.isInteger(pid)) pids.add(pid);
  }
  return [...pids].map(pid => ({ port, pid, command: 'unknown', user: '', name: `PID ${pid}` }));
}

export async function isPortOpen(port, host = '127.0.0.1', timeout = 800) {
  validatePort(port);
  return await new Promise(resolve => {
    const socket = net.createConnection({ host, port });
    const done = value => { socket.removeAllListeners(); socket.destroy(); resolve(value); };
    socket.setTimeout(timeout);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

export async function scanPorts(ports, options = {}) {
  const findings = [];
  for (const port of ports) {
    const processes = findPortProcesses(port, options.runner);
    const open = processes.length ? true : await isPortOpen(port, '127.0.0.1', options.timeout || 800);
    findings.push({ port, open, processes });
  }
  return findings;
}

export function killProcesses(findings, options = {}) {
  const signal = options.signal || 'SIGTERM';
  const killed = [];
  const failed = [];
  for (const item of findings) {
    for (const proc of item.processes) {
      if (proc.pid === process.pid) continue;
      const result = os.platform() === 'win32'
        ? spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { encoding: 'utf8' })
        : spawnSync('kill', [`-${signal}`, String(proc.pid)], { encoding: 'utf8' });
      const entry = { port: item.port, pid: proc.pid, command: proc.command };
      if (result.status === 0) killed.push(entry);
      else failed.push({ ...entry, error: (result.stderr || result.stdout || '').trim() || `exit ${result.status}` });
    }
  }
  return { killed, failed };
}

export function renderText(results, action) {
  const lines = [];
  for (const item of results) {
    if (!item.open) {
      lines.push(`✅ ${item.port} is free`);
    } else if (!item.processes.length) {
      lines.push(`⚠️  ${item.port} is open, but no local process was identified`);
    } else {
      lines.push(`🔒 ${item.port} is busy:`);
      for (const p of item.processes) lines.push(`   - PID ${p.pid} ${p.command}${p.user ? ` (${p.user})` : ''}`);
    }
  }
  if (action) {
    if (action.killed.length) lines.push('', `Killed: ${action.killed.map(x => `${x.pid} on ${x.port}`).join(', ')}`);
    if (action.failed.length) lines.push('', `Failed: ${action.failed.map(x => `${x.pid} on ${x.port}: ${x.error}`).join('; ')}`);
  }
  return lines.join('\n');
}

export function renderJson(results, action) {
  return JSON.stringify({ results, action: action || null }, null, 2);
}

function help() {
  return `port-cleaner-lite\n\nFind and safely free busy development ports from the terminal.\n\nUsage:\n  port-cleaner-lite [ports] [--common] [--json]\n  port-cleaner-lite 3000,5173 --kill --yes\n  pclean 3000-3005\n\nOptions:\n  --ports list     Comma list or range, e.g. 3000,5173 or 3000-3005.\n  --common         Check common dev ports: ${COMMON_PORTS.join(', ')}.\n  --json           Print JSON output.\n  --kill           Kill detected listener processes.\n  --yes, -y        Required with --kill to avoid accidental termination.\n  --signal name    Signal for Unix kill. Defaults to SIGTERM.\n  --timeout ms     Socket fallback timeout. Defaults to 1500.\n\nExamples:\n  port-cleaner-lite\n  port-cleaner-lite 3000 5173\n  port-cleaner-lite --ports 3000-3005 --json\n  port-cleaner-lite 3000 --kill --yes\n`;
}

export async function main(argv = process.argv.slice(2)) {
  try {
    const args = parseArgs(argv);
    if (args.help) { console.log(help()); return 0; }
    if (args.version) { console.log(VERSION); return 0; }
    if (args.kill && !args.yes) throw new Error('--kill requires --yes to avoid accidental process termination');
    const results = await scanPorts(args.ports, args);
    const action = args.kill ? killProcesses(results, args) : null;
    console.log(args.json ? renderJson(results, action) : renderText(results, action));
    return action?.failed?.length ? 1 : 0;
  } catch (error) {
    console.error(`port-cleaner-lite: ${error.message}`);
    return 2;
  }
}

const current = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === current) {
  main().then(code => { process.exitCode = code; });
}
