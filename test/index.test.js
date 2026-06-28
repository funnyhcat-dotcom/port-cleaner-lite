import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { parseArgs, parsePorts, parseLsof, findPortProcesses, isPortOpen, scanPorts, renderText, renderJson } from '../src/index.js';

test('parsePorts supports lists and ranges', () => {
  assert.deepEqual(parsePorts('3000,5173'), [3000, 5173]);
  assert.deepEqual(parsePorts('3000-3002'), [3000, 3001, 3002]);
  assert.throws(() => parsePorts('0'), /Invalid port/);
  assert.throws(() => parsePorts('5-3'), /Invalid port range/);
});

test('parseArgs defaults to common ports and validates kill safety', () => {
  assert.ok(parseArgs([]).ports.includes(3000));
  assert.deepEqual(parseArgs(['3000,3001']).ports, [3000, 3001]);
  assert.equal(parseArgs(['--kill', '--yes']).kill, true);
  assert.throws(() => parseArgs(['--signal', 'TERM']), /SIG/);
});

test('parseLsof extracts unique processes', () => {
  const out = `COMMAND   PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME\nnode    1234 me   21u  IPv4 0x00      0t0  TCP *:3000 (LISTEN)\nnode    1234 me   22u  IPv6 0x00      0t0  TCP *:3000 (LISTEN)\npython  4321 me   10u  IPv4 0x00      0t0  TCP *:3000 (LISTEN)`;
  const rows = parseLsof(out);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].pid, 1234);
  assert.equal(rows[1].command, 'python');
});

test('findPortProcesses uses injected runner', () => {
  const rows = findPortProcesses(3000, () => 'COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\nnode 99 me 1u IPv4 x 0t0 TCP *:3000 (LISTEN)');
  assert.equal(rows[0].port, 3000);
  assert.equal(rows[0].pid, 99);
});

test('isPortOpen and scanPorts detect a real local listener', async () => {
  const server = net.createServer((socket) => { socket.on('error', () => {}); socket.end('ok'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  assert.equal(await isPortOpen(port), true);
  const results = await scanPorts([port], { runner: () => { throw new Error('no lsof'); }, timeout: 500 });
  assert.equal(results[0].open, true);
  server.close();
});

test('renderers produce useful output', () => {
  const results = [{ port: 3000, open: true, processes: [{ pid: 10, command: 'node', user: 'me' }] }];
  assert.match(renderText(results), /3000 is busy/);
  assert.equal(JSON.parse(renderJson(results)).results[0].port, 3000);
});
