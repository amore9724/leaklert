/**
 * Runs inside the Extension Development Host. Plain async checks; any thrown
 * error fails the run. Set LEAKLERT_SKIP_VALGRIND=1 to skip the Valgrind part
 * (e.g. on machines without WSL/Valgrind).
 */
import * as assert from 'assert';
import * as path from 'path';
import { promises as fsp } from 'fs';
import * as vscode from 'vscode';

const results: string[] = [];

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  const t0 = Date.now();
  try {
    await fn();
    results.push(`  ✔ ${name} (${Date.now() - t0} ms)`);
  } catch (e) {
    results.push(`  ✖ ${name}\n${String((e as Error).stack ?? e).replace(/^/gm, '      ')}`);
    throw e;
  }
}

/** Polls until `get()` returns a value accepted by `ok`, or throws after `ms`. */
async function waitFor<T>(what: string, get: () => T, ok: (v: T) => boolean, ms = 10000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = get();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}; last value: ${JSON.stringify(v, null, 1)}`);
    await new Promise(r => setTimeout(r, 100));
  }
}

const lines = (ds: readonly vscode.Diagnostic[]) => ds.map(d => d.range.start.line + 1).sort((a, b) => a - b);
const fromSource = (uri: vscode.Uri, source: string) => vscode.languages.getDiagnostics(uri).filter(d => d.source === source);

export async function run(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  assert.ok(folder, 'samples/ should be open as the workspace');
  const demoPath = path.join(folder.uri.fsPath, 'demo.cpp');
  const original = await fsp.readFile(demoPath, 'utf8');
  const uri = vscode.Uri.file(demoPath);

  try {
    let doc!: vscode.TextDocument;
    let editor!: vscode.TextEditor;

    await check('extension activates when a C++ file is opened', async () => {
      doc = await vscode.workspace.openTextDocument(uri);
      editor = await vscode.window.showTextDocument(doc);
      assert.equal(doc.languageId, 'cpp');
      const ext = await waitFor('extension', () => vscode.extensions.all.find(e => e.packageJSON.name === 'leaklert'), e => !!e);
      await waitFor('activation', () => ext!.isActive, a => a);
    });

    await check('static warnings appear inline on the three possible leaks', async () => {
      const ds = await waitFor('static diagnostics', () => fromSource(uri, 'Leaklert'), d => d.length === 3);
      assert.deepEqual(lines(ds), [30, 33, 42]);
      for (const d of ds) {
        assert.equal(d.severity, vscode.DiagnosticSeverity.Warning);
        assert.match(d.message, /^Possible leak/);
        assert.equal(d.code, 'possible-leak');
      }
      const tmp = ds.find(d => d.range.start.line === 29)!;
      assert.equal(doc.getText(tmp.range), 'strdup("temporary")');
    });

    await check('warnings update as the code is edited (debounced)', async () => {
      // Add a free(tmp); after the printf on line 31: the warning on line 30 must go away.
      await editor.edit(e => e.insert(new vscode.Position(30, doc.lineAt(30).text.length), ' free(tmp);'));
      await waitFor('line 30 cleared', () => lines(fromSource(uri, 'Leaklert')), l => l.join() === '33,42');
      // Type a new leak: it must appear.
      await editor.edit(e => e.insert(new vscode.Position(41, 0), '  char *extra = (char *)malloc(5);\n'));
      await waitFor('new leak on line 42', () => lines(fromSource(uri, 'Leaklert')), l => l.join() === '33,42,43');
      await vscode.commands.executeCommand('undo');
      await vscode.commands.executeCommand('undo');
      await waitFor('back to original', () => lines(fromSource(uri, 'Leaklert')), l => l.join() === '30,33,42');
    });

    await check('"ignore" quick fix suppresses a warning', async () => {
      const target = fromSource(uri, 'Leaklert').find(d => d.range.start.line === 32)!;
      const actions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
        'vscode.executeCodeActionProvider', uri, target.range);
      const fix = actions.find(a => a.title === 'Leaklert: ignore this possible leak');
      assert.ok(fix?.edit, `quick fix offered; got ${actions.map(a => a.title).join(', ')}`);
      await vscode.workspace.applyEdit(fix.edit!);
      assert.match(doc.lineAt(32).text, /\/\/ leaklert-ignore$/);
      await waitFor('line 33 suppressed', () => lines(fromSource(uri, 'Leaklert')), l => l.join() === '30,42');
      await vscode.commands.executeCommand('undo');
      await waitFor('restored', () => lines(fromSource(uri, 'Leaklert')), l => l.join() === '30,33,42');
    });

    await check('closing the file clears its warnings', async () => {
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
      // VS Code keeps a closed document alive briefly; wait for the close event.
      await waitFor('cleared', () => fromSource(uri, 'Leaklert').length, n => n === 0, 15000);
      doc = await vscode.workspace.openTextDocument(uri);
      editor = await vscode.window.showTextDocument(doc);
      await waitFor('back after reopen', () => fromSource(uri, 'Leaklert').length, n => n === 3);
    });

    if (process.env.LEAKLERT_SKIP_VALGRIND) {
      results.push('  - Valgrind checks skipped (LEAKLERT_SKIP_VALGRIND)');
    } else {
      await check('"Leaklert: Run Valgrind" builds, runs and shows results inline (via WSL)', async () => {
        const cfg = vscode.workspace.getConfiguration('leaklert.valgrind');
        const G = vscode.ConfigurationTarget.Global; // isolated test profile, not your settings
        await cfg.update('program', '${workspaceFolder}/demo', G);
        await cfg.update('buildCommand', 'g++ -g -O0 demo.cpp -o demo', G);
        await vscode.commands.executeCommand('leaklert.runValgrind');
        const ds = await waitFor('valgrind diagnostics', () => fromSource(uri, 'Valgrind'), d => d.length > 0, 120000);
        assert.deepEqual(lines(ds), [14, 30, 33, 42]);
        for (const d of ds) {
          assert.equal(d.code, 'Leak_DefinitelyLost');
          assert.equal(d.severity, vscode.DiagnosticSeverity.Warning);
          assert.match(d.message, /^Valgrind: \d+ bytes in 1 blocks are definitely lost \(allocated by /);
        }
        const viaMake = ds.find(d => d.range.start.line === 13)!;
        assert.ok(viaMake.relatedInformation?.some(r => r.location.range.start.line === 26 && /main/.test(r.message)),
          'leak inside make_name links back to the call in main (line 27)');
        // Static warnings are kept separately and still there.
        assert.equal(fromSource(uri, 'Leaklert').length, 3);
      });

      await check('"Leaklert: Clear Valgrind Results" removes only Valgrind results', async () => {
        await vscode.commands.executeCommand('leaklert.clearValgrind');
        await waitFor('cleared', () => fromSource(uri, 'Valgrind').length, n => n === 0);
        assert.equal(fromSource(uri, 'Leaklert').length, 3);
      });
    }
  } finally {
    console.log('\nLeaklert integration checks:\n' + results.join('\n') + '\n');
    await fsp.writeFile(demoPath, original);
    await fsp.rm(path.join(folder.uri.fsPath, 'demo'), { force: true });
  }
}
