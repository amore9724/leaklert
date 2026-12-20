import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ErrorBlockSplitter, parseErrorBlock, readValgrindXml, readValgrindXmlDir } from '../src/valgrind/xml';
import { windowsToWsl, wslToWindows, distroFromUnc, isInside } from '../src/valgrind/paths';
import { mapErrors, describe } from '../src/valgrind/report';
import { valgrindSpec, buildSpec, interactiveValgrindSpec, ValgrindSettings } from '../src/valgrind/command';

// Representative output of `valgrind --leak-check=full --xml=yes` (protocol 4).
const XML = `<?xml version="1.0"?>
<valgrindoutput>
<protocolversion>4</protocolversion>
<protocoltool>memcheck</protocoltool>
<error>
  <unique>0x0</unique>
  <tid>1</tid>
  <kind>MismatchedFree</kind>
  <what>Mismatched free() / delete / delete []</what>
  <stack>
    <frame><ip>0x484B27F</ip><obj>/usr/libexec/valgrind/vgpreload_memcheck-amd64-linux.so</obj><fn>free</fn><dir>./coregrind/m_replacemalloc</dir><file>vg_replace_malloc.c</file><line>872</line></frame>
    <frame><ip>0x1091A2</ip><obj>/mnt/c/proj/demo</obj><fn>main</fn><dir>/mnt/c/proj/src</dir><file>main.cpp</file><line>12</line></frame>
  </stack>
  <auxwhat>Address 0x4a4e080 is 0 bytes inside a block of size 4 alloc'd</auxwhat>
  <stack>
    <frame><ip>0x4849013</ip><fn>operator new(unsigned long)</fn><dir>./coregrind/m_replacemalloc</dir><file>vg_replace_malloc.c</file><line>422</line></frame>
    <frame><ip>0x109190</ip><fn>main</fn><dir>/mnt/c/proj/src</dir><file>main.cpp</file><line>11</line></frame>
  </stack>
</error>
<error>
  <unique>0x1</unique>
  <tid>1</tid>
  <kind>Leak_DefinitelyLost</kind>
  <xwhat>
    <text>6 bytes in 1 blocks are definitely lost in loss record 1 of 2</text>
    <leakedbytes>6</leakedbytes>
    <leakedblocks>1</leakedblocks>
  </xwhat>
  <stack>
    <frame><ip>0x4846828</ip><obj>/usr/libexec/valgrind/vgpreload_memcheck-amd64-linux.so</obj><fn>malloc</fn><dir>./coregrind/m_replacemalloc</dir><file>vg_replace_malloc.c</file><line>442</line></frame>
    <frame><ip>0x49158DE</ip><obj>/usr/lib/x86_64-linux-gnu/libc.so.6</obj><fn>strdup</fn></frame>
    <frame><ip>0x109179</ip><obj>/mnt/c/proj/demo</obj><fn>make_name(char const*)</fn><dir>/mnt/c/proj/src</dir><file>util.cpp</file><line>5</line></frame>
    <frame><ip>0x1091B9</ip><obj>/mnt/c/proj/demo</obj><fn>main</fn><dir>/mnt/c/proj/src</dir><file>main.cpp</file><line>20</line></frame>
  </stack>
</error>
<error>
  <unique>0x2</unique>
  <tid>1</tid>
  <kind>Leak_StillReachable</kind>
  <xwhat><text>72,704 bytes in 1 blocks are still reachable in loss record 2 of 2</text><leakedbytes>72704</leakedbytes><leakedblocks>1</leakedblocks></xwhat>
  <stack>
    <frame><ip>0x4846828</ip><fn>malloc</fn><dir>./coregrind/m_replacemalloc</dir><file>vg_replace_malloc.c</file><line>442</line></frame>
    <frame><ip>0x1091B9</ip><fn>main</fn><dir>/mnt/c/proj/src</dir><file>main.cpp</file><line>3</line></frame>
  </stack>
</error>
<error>
  <unique>0x3</unique>
  <tid>1</tid>
  <kind>Leak_PossiblyLost</kind>
  <xwhat><text>16 bytes in 1 blocks are possibly lost in loss record 1 of 1</text></xwhat>
  <stack>
    <frame><ip>0x4846828</ip><fn>malloc</fn><dir>./coregrind/m_replacemalloc</dir><file>vg_replace_malloc.c</file><line>442</line></frame>
    <frame><ip>0x40000</ip><obj>/usr/lib/libfoo.so</obj><fn>foo_init</fn></frame>
  </stack>
</error>
<errorcounts><pair><count>1</count><unique>0x0</unique></pair></errorcounts>
</valgrindoutput>
`;

test('splitter handles blocks split across arbitrary chunk boundaries', () => {
  for (const size of [1, 3, 7, 64, 100000]) {
    const s = new ErrorBlockSplitter();
    const blocks: string[] = [];
    for (let i = 0; i < XML.length; i += size) blocks.push(...s.push(XML.slice(i, i + size)));
    assert.equal(blocks.length, 4, `chunk size ${size}`);
    assert.ok(blocks.every(b => b.startsWith('<error>') && b.endsWith('</error>')));
  }
});

test('parses leak and memory-error blocks', () => {
  const s = new ErrorBlockSplitter();
  const [mismatch, leak] = s.push(XML).map(parseErrorBlock);
  assert.equal(mismatch.kind, 'MismatchedFree');
  assert.equal(mismatch.what, 'Mismatched free() / delete / delete []');
  assert.equal(mismatch.stack.length, 2);
  assert.equal(mismatch.auxwhat, "Address 0x4a4e080 is 0 bytes inside a block of size 4 alloc'd");
  assert.equal(mismatch.auxStack?.[1].line, 11);
  assert.equal(leak.kind, 'Leak_DefinitelyLost');
  assert.equal(leak.leakedBytes, 6);
  assert.deepEqual(leak.stack[1], { fn: 'strdup', obj: '/usr/lib/x86_64-linux-gnu/libc.so.6' });
  assert.equal(leak.stack[2].fn, 'make_name(char const*)');
});

test('reads from a file with a maxErrors cap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'leaklert-test-'));
  try {
    const f = join(dir, 'vg.xml');
    writeFileSync(f, XML);
    const all = await readValgrindXml(f, 100);
    assert.equal(all.errors.length, 4);
    assert.equal(all.truncated, false);
    const capped = await readValgrindXml(f, 2);
    assert.equal(capped.errors.length, 2);
    assert.equal(capped.truncated, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reads one report per traced process from a directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'leaklert-test-'));
  try {
    writeFileSync(join(dir, 'vg.100.xml'), XML);
    writeFileSync(join(dir, 'vg.101.xml'), XML);
    writeFileSync(join(dir, 'notes.txt'), 'ignored');
    const all = await readValgrindXmlDir(dir, 100);
    assert.equal(all.processes, 2);
    assert.equal(all.errors.length, 8);
    assert.equal(all.truncated, false);
    const capped = await readValgrindXmlDir(dir, 5);
    assert.equal(capped.errors.length, 5);
    assert.equal(capped.truncated, true);
    const exact = await readValgrindXmlDir(dir, 8);
    assert.equal(exact.truncated, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('empty report directory is an error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'leaklert-test-'));
  try {
    await assert.rejects(readValgrindXmlDir(dir, 10));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('maps errors to the first workspace frame (WSL paths)', () => {
  const errors = new ErrorBlockSplitter().push(XML).map(parseErrorBlock);
  const { mapped, unmapped, skipped } = mapErrors(errors, {
    toHost: p => wslToWindows(p),
    workspaceRoots: ['C:\\proj'],
    windows: true,
    includeStillReachable: false,
    includeMemoryErrors: true,
  });
  assert.equal(skipped, 1);   // still reachable
  assert.equal(unmapped, 1);  // leak entirely inside libfoo
  assert.equal(mapped.length, 2);
  const [mismatch, leak] = mapped;
  assert.deepEqual(mismatch.location, { path: 'C:\\proj\\src\\main.cpp', line: 12, fn: 'main' });
  assert.equal(mismatch.auxStack[0].line, 11);
  assert.deepEqual(leak.location, { path: 'C:\\proj\\src\\util.cpp', line: 5, fn: 'make_name(char const*)' });
  assert.equal(leak.stack[0].path, 'C:\\proj\\src\\main.cpp');
  assert.equal(describe(leak), 'Valgrind: 6 bytes in 1 blocks are definitely lost (allocated by malloc)');
});

test('path translation', () => {
  assert.equal(windowsToWsl('C:\\Users\\me\\proj\\a.out'), '/mnt/c/Users/me/proj/a.out');
  assert.equal(windowsToWsl('d:/x/y'), '/mnt/d/x/y');
  assert.equal(windowsToWsl('\\\\wsl$\\Ubuntu\\home\\me\\p'), '/home/me/p');
  assert.equal(windowsToWsl('\\\\wsl.localhost\\Ubuntu\\home\\me'), '/home/me');
  assert.equal(wslToWindows('/mnt/c/Users/me/a.c'), 'C:\\Users\\me\\a.c');
  assert.equal(wslToWindows('/home/me/a.c'), undefined);
  assert.equal(wslToWindows('/home/me/a.c', 'Ubuntu'), '\\\\wsl.localhost\\Ubuntu\\home\\me\\a.c');
  assert.equal(distroFromUnc('\\\\wsl$\\Debian\\src'), 'Debian');
  assert.ok(isInside('C:\\Proj\\src\\a.c', 'c:\\proj', true));
  assert.ok(!isInside('C:\\project2\\a.c', 'C:\\proj', true));
  assert.ok(isInside('/home/me/p/a.c', '/home/me/p', false));
});

test('builds WSL and native command lines', () => {
  const s: ValgrindSettings = {
    program: 'C:\\proj\\build\\demo', args: ['--n', '3'], cwd: 'C:\\proj', buildCommand: 'make -j4',
    valgrindPath: 'valgrind', extraArgs: ['--xml-file=/evil', '--show-leak-kinds=all'], wslDistro: 'Ubuntu',
  };
  const vg = valgrindSpec(s, 'C:\\Temp\\leaklert-x\\', true);
  assert.equal(vg.command, 'wsl.exe');
  assert.deepEqual(vg.args, [
    '-d', 'Ubuntu', '--cd', 'C:\\proj', '--exec', 'valgrind', '--leak-check=full', '--xml=yes',
    '--xml-file=/mnt/c/Temp/leaklert-x/vg.%p.xml', '--show-leak-kinds=all', '/mnt/c/proj/build/demo', '--n', '3',
  ]);
  assert.deepEqual(buildSpec(s, true)?.args, ['-d', 'Ubuntu', '--cd', 'C:\\proj', '--exec', 'sh', '-c', 'make -j4']);

  const native = valgrindSpec({ ...s, program: './demo', wslDistro: '' }, '/tmp/lk', false);
  assert.equal(native.command, 'valgrind');
  assert.equal(native.cwd, 'C:\\proj');
  assert.ok(native.args.includes('--xml-file=/tmp/lk/vg.%p.xml') && native.args.includes('./demo'));
  assert.equal(buildSpec({ ...s, buildCommand: '  ' }, false), undefined);
});

test('wraps the Valgrind command for an interactive terminal', () => {
  const s: ValgrindSettings = {
    program: 'C:\\proj\\demo', args: ['a b'], cwd: 'C:\\proj', buildCommand: '',
    valgrindPath: 'valgrind', extraArgs: [], wslDistro: 'Ubuntu',
  };
  const wsl = interactiveValgrindSpec(s, 'C:\\Temp\\lk', 'C:\\Temp\\lk\\exit-code', true);
  assert.equal(wsl.command, 'wsl.exe');
  assert.deepEqual(wsl.args, [
    '-d', 'Ubuntu', '--cd', 'C:\\proj', '--exec', 'sh', '-c', '"$@"; echo $? > "$0"', '/mnt/c/Temp/lk/exit-code',
    'valgrind', '--leak-check=full', '--xml=yes', '--xml-file=/mnt/c/Temp/lk/vg.%p.xml', '/mnt/c/proj/demo', 'a b',
  ]);
  const native = interactiveValgrindSpec({ ...s, program: './demo', cwd: '/p' }, '/tmp/lk', '/tmp/lk/exit-code', false);
  assert.equal(native.command, 'sh');
  assert.equal(native.cwd, '/p');
  assert.deepEqual(native.args.slice(0, 4), ['-c', '"$@"; echo $? > "$0"', '/tmp/lk/exit-code', 'valgrind']);
});
