import * as vscode from 'vscode';
import { spawn, ChildProcess } from 'child_process';
import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { findPossibleLeaks, StaticOptions } from './static/analyzer';
import { buildSpec, interactiveValgrindSpec, ProcessSpec, valgrindSpec, ValgrindSettings } from './valgrind/command';
import { distroFromUnc, wslToWindows } from './valgrind/paths';
import { describe, mapErrors, MappedError } from './valgrind/report';
import { readValgrindXmlDir } from './valgrind/xml';

const LANGS = new Set(['c', 'cpp']);
const SOURCE = 'Leaklert';

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('Leaklert');
  const staticCheck = new StaticCheck();
  const valgrind = new ValgrindRunner(output);
  context.subscriptions.push(
    output,
    staticCheck,
    valgrind,
    vscode.commands.registerCommand('leaklert.runValgrind', () => valgrind.run()),
    vscode.commands.registerCommand('leaklert.clearValgrind', () => valgrind.clear()),
    vscode.commands.registerCommand('leaklert.selectProgram', () => valgrind.selectProgram()),
    vscode.languages.registerCodeActionsProvider([{ language: 'c' }, { language: 'cpp' }], new IgnoreAction(), {
      providedCodeActionKinds: [vscode.CodeActionKind.QuickFix],
    }),
  );
}

export function deactivate(): void { /* disposables handle cleanup */ }

// ---------------------------------------------------------------- static check

class StaticCheck implements vscode.Disposable {
  private readonly diagnostics = vscode.languages.createDiagnosticCollection('leaklert-static');
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly disposables: vscode.Disposable[] = [];
  private warnedTooLarge = new Set<string>();

  constructor() {
    this.disposables.push(
      vscode.workspace.onDidOpenTextDocument(d => this.analyze(d)),
      vscode.workspace.onDidChangeTextDocument(e => this.schedule(e.document)),
      vscode.workspace.onDidSaveTextDocument(d => this.analyze(d)),
      vscode.workspace.onDidCloseTextDocument(d => this.forget(d.uri)),
      // VS Code keeps a document alive for a while after its tab closes, so
      // onDidCloseTextDocument can come late. Follow the tabs as well.
      vscode.window.tabGroups.onDidChangeTabs(e => this.onTabsChanged(e)),
      vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('leaklert.static')) this.reanalyzeAll();
      }),
    );
    this.reanalyzeAll();
  }

  private reanalyzeAll(): void {
    for (const d of vscode.workspace.textDocuments) this.analyze(d);
  }

  private schedule(doc: vscode.TextDocument): void {
    if (!LANGS.has(doc.languageId)) return;
    const key = doc.uri.toString();
    clearTimeout(this.timers.get(key));
    const delay = vscode.workspace.getConfiguration('leaklert.static', doc.uri).get<number>('debounceMs', 400);
    this.timers.set(key, setTimeout(() => { this.timers.delete(key); this.analyze(doc); }, delay));
  }

  private analyze(doc: vscode.TextDocument): void {
    if (!LANGS.has(doc.languageId) || doc.isClosed) return;
    const cfg = vscode.workspace.getConfiguration('leaklert.static', doc.uri);
    if (!cfg.get<boolean>('enable', true)) { this.diagnostics.delete(doc.uri); return; }

    const text = doc.getText();
    const maxKB = cfg.get<number>('maxFileSizeKB', 1024);
    if (text.length > maxKB * 1024) {
      this.diagnostics.delete(doc.uri);
      const key = doc.uri.toString();
      if (!this.warnedTooLarge.has(key)) {
        this.warnedTooLarge.add(key);
        vscode.window.setStatusBarMessage(`Leaklert: ${path.basename(doc.fileName)} exceeds ${maxKB} KB; static check skipped`, 5000);
      }
      return;
    }

    const opts: Partial<StaticOptions> = {
      cpp: doc.languageId === 'cpp',
      allocators: cfg.get<string[]>('allocators'),
      cleanupFunctions: cfg.get<string[]>('cleanupFunctions'),
      cleanupAttributes: cfg.get<string[]>('cleanupAttributes'),
      nonOwningFunctions: cfg.get<string[]>('nonOwningFunctions'),
    };
    let findings;
    try {
      findings = findPossibleLeaks(text, opts);
    } catch (e) {
      // The analyzer is designed not to throw; never let a bug break the editor.
      console.error('Leaklert static check failed', e);
      return;
    }
    this.diagnostics.set(doc.uri, findings.map(f => {
      const d = new vscode.Diagnostic(
        new vscode.Range(doc.positionAt(f.start), doc.positionAt(f.end)),
        f.message,
        vscode.DiagnosticSeverity.Warning,
      );
      d.source = SOURCE;
      d.code = 'possible-leak';
      return d;
    }));
  }

  private onTabsChanged(e: vscode.TabChangeEvent): void {
    const shown = new Set<string>();
    for (const g of vscode.window.tabGroups.all) for (const t of g.tabs) {
      const u = tabUri(t);
      if (u) shown.add(u.toString());
    }
    for (const t of e.closed) {
      const u = tabUri(t);
      if (u && !shown.has(u.toString())) this.forget(u);
    }
    for (const t of e.opened) {
      const u = tabUri(t)?.toString();
      const doc = u && vscode.workspace.textDocuments.find(d => d.uri.toString() === u);
      if (doc && !this.diagnostics.has(doc.uri)) this.analyze(doc);
    }
  }

  private forget(uri: vscode.Uri): void {
    const key = uri.toString();
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    this.warnedTooLarge.delete(key);
    this.diagnostics.delete(uri);
  }

  dispose(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.disposables.forEach(d => d.dispose());
    this.diagnostics.dispose();
  }
}

class IgnoreAction implements vscode.CodeActionProvider {
  provideCodeActions(doc: vscode.TextDocument, _range: vscode.Range, ctx: vscode.CodeActionContext): vscode.CodeAction[] {
    return ctx.diagnostics
      .filter(d => d.source === SOURCE && d.code === 'possible-leak')
      .map(d => {
        const line = doc.lineAt(d.range.start.line);
        const action = new vscode.CodeAction('Leaklert: ignore this possible leak', vscode.CodeActionKind.QuickFix);
        action.edit = new vscode.WorkspaceEdit();
        action.edit.insert(doc.uri, line.range.end, ' // leaklert-ignore');
        action.diagnostics = [d];
        return action;
      });
  }
}

// -------------------------------------------------------------------- valgrind

class ValgrindRunner implements vscode.Disposable {
  private readonly diagnostics = vscode.languages.createDiagnosticCollection('leaklert-valgrind');
  private running = false;
  private terminal: vscode.Terminal | undefined;

  constructor(private readonly output: vscode.OutputChannel) {}

  clear(): void {
    this.diagnostics.clear();
  }

  dispose(): void {
    this.terminal?.dispose();
    this.diagnostics.dispose();
  }

  async selectProgram(): Promise<string | undefined> {
    const folder = this.folder();
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false,
      openLabel: 'Run under Valgrind',
      defaultUri: folder?.uri,
      title: 'Select the executable (built with -g) to run under Valgrind',
    });
    if (!picked?.[0]) return undefined;
    let value = picked[0].fsPath;
    if (folder) {
      const rel = path.relative(folder.uri.fsPath, value);
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) value = '${workspaceFolder}/' + rel.replace(/\\/g, '/');
    }
    await vscode.workspace.getConfiguration('leaklert.valgrind', folder?.uri)
      .update('program', value, folder ? vscode.ConfigurationTarget.WorkspaceFolder : vscode.ConfigurationTarget.Global);
    return value;
  }

  private folder(): vscode.WorkspaceFolder | undefined {
    const active = vscode.window.activeTextEditor?.document.uri;
    return (active && vscode.workspace.getWorkspaceFolder(active)) ?? vscode.workspace.workspaceFolders?.[0];
  }

  async run(): Promise<void> {
    if (this.running) {
      vscode.window.showInformationMessage('Leaklert: Valgrind is already running.');
      return;
    }
    const folder = this.folder();
    const cfg = vscode.workspace.getConfiguration('leaklert.valgrind', folder?.uri);
    if (!cfg.get<string>('program')) {
      if (!(await this.selectProgram())) return;
    }
    const subst = (s: string) => substitute(s, folder);
    const settings: ValgrindSettings = {
      program: subst(cfg.get<string>('program', '')),
      args: cfg.get<string[]>('args', []).map(subst),
      cwd: subst(cfg.get<string>('cwd', '${workspaceFolder}') || folder?.uri.fsPath || process.cwd()),
      buildCommand: subst(cfg.get<string>('buildCommand', '')),
      valgrindPath: cfg.get<string>('path', 'valgrind') || 'valgrind',
      extraArgs: cfg.get<string[]>('extraArgs', []).map(subst),
      wslDistro: cfg.get<string>('wslDistro', '') || distroFromUnc(folder?.uri.fsPath ?? '') || '',
    };
    const mode = cfg.get<string>('useWsl', 'auto');
    const useWsl = mode === 'always' || (mode === 'auto' && process.platform === 'win32');
    const timeoutMs = Math.max(1, cfg.get<number>('timeoutSeconds', 300)) * 1000;
    const maxErrors = Math.max(1, cfg.get<number>('maxErrors', 1000));
    const stdinText = cfg.get<string>('stdin', '');
    const interactive = cfg.get<boolean>('interactive', true) && !stdinText;
    let xmlDir: string | undefined;

    this.running = true;
    this.output.clear();
    this.output.show(true);
    try {
      xmlDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaklert-'));
      const reportDir = xmlDir;
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Leaklert', cancellable: true },
        async (progress, token) => {
          const build = buildSpec(settings, useWsl);
          if (build) {
            progress.report({ message: 'building…' });
            const code = await this.exec(build, token, timeoutMs);
            if (token.isCancellationRequested) return;
            if (code !== 0) {
              vscode.window.showErrorMessage(`Leaklert: build command failed (exit code ${code}). See the Leaklert output.`);
              return;
            }
          }
          let code: number | null;
          if (interactive) {
            progress.report({ message: 'running Valgrind in the terminal; use your program there…' });
            const marker = path.join(reportDir, 'exit-code');
            const result = await this.runInTerminal(interactiveValgrindSpec(settings, reportDir, marker, useWsl), marker, token);
            if (result === undefined || token.isCancellationRequested) return;
            code = result;
          } else {
            progress.report({ message: 'running Valgrind…' });
            code = await this.exec(valgrindSpec(settings, reportDir, useWsl), token, timeoutMs, stdinText);
          }
          if (token.isCancellationRequested) return;

          let report;
          try {
            report = await readValgrindXmlDir(reportDir, maxErrors);
          } catch {
            const hint = useWsl
              ? 'Is WSL installed with valgrind (`sudo apt install valgrind`) inside it?'
              : 'Is valgrind installed and on PATH?';
            vscode.window.showErrorMessage(`Leaklert: Valgrind produced no report (exit code ${code}). ${hint} See the Leaklert output.`);
            return;
          }
          if (report.processes > 1) this.output.appendLine(`[leaklert] Collected reports from ${report.processes} processes.`);
          this.publish(report.errors, folder, useWsl, settings.wslDistro, cfg);
          if (report.truncated) this.output.appendLine(`[leaklert] Stopped after ${maxErrors} errors (leaklert.valgrind.maxErrors).`);
        },
      );
    } finally {
      this.running = false;
      if (xmlDir) fsp.rm(xmlDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private publish(errors: Parameters<typeof mapErrors>[0], folder: vscode.WorkspaceFolder | undefined, useWsl: boolean,
    distro: string, cfg: vscode.WorkspaceConfiguration): void {
    const windows = process.platform === 'win32';
    const roots = (vscode.workspace.workspaceFolders ?? (folder ? [folder] : [])).map(f => f.uri.fsPath);
    const { mapped, unmapped, skipped } = mapErrors(errors, {
      toHost: p => (useWsl ? wslToWindows(p, distro || undefined) : p),
      workspaceRoots: roots,
      windows,
      includeStillReachable: cfg.get<boolean>('showStillReachable', false),
      includeMemoryErrors: cfg.get<boolean>('showMemoryErrors', true),
    });

    const byFile = new Map<string, vscode.Diagnostic[]>();
    let leaks = 0;
    for (const m of mapped) {
      if (m.error.kind.startsWith('Leak_')) leaks++;
      const d = toDiagnostic(m);
      const list = byFile.get(m.location.path) ?? [];
      list.push(d);
      byFile.set(m.location.path, list);
    }
    this.diagnostics.clear();
    for (const [file, list] of byFile) this.diagnostics.set(vscode.Uri.file(file), list);

    const others = mapped.length - leaks;
    const summary = mapped.length === 0
      ? 'Valgrind found no leaks or memory errors in your code.'
      : `Valgrind: ${leaks} leak${leaks === 1 ? '' : 's'}${others ? `, ${others} memory error${others === 1 ? '' : 's'}` : ''}.`;
    this.output.appendLine(`[leaklert] ${summary}`);
    if (unmapped) this.output.appendLine(`[leaklert] ${unmapped} report(s) had no stack frame in the workspace (compile with -g?) and are not shown inline.`);
    if (skipped) this.output.appendLine(`[leaklert] ${skipped} report(s) hidden by settings (still reachable / memory errors).`);
    if (mapped.length) {
      vscode.window.showWarningMessage(`Leaklert: ${summary}`, 'Show Problems').then(c => {
        if (c) vscode.commands.executeCommand('workbench.actions.view.problems');
      });
    } else {
      vscode.window.showInformationMessage(`Leaklert: ${summary}`);
    }
  }

  /**
   * Runs a process in an integrated terminal so the user can interact with it.
   * Resolves with its exit code once it writes `markerPath`, or with undefined
   * if the run is cancelled or the terminal is closed before it finishes.
   */
  private runInTerminal(spec: ProcessSpec, markerPath: string, token: vscode.CancellationToken): Promise<number | null | undefined> {
    this.output.appendLine(`> ${spec.command} ${spec.args.map(quote).join(' ')}`);
    this.output.appendLine('[leaklert] Running in the "Leaklert: Valgrind" terminal. The report is collected when the program exits.');
    this.terminal?.dispose();
    const terminal = vscode.window.createTerminal({
      name: 'Leaklert: Valgrind', shellPath: spec.command, shellArgs: spec.args, cwd: spec.cwd,
    });
    this.terminal = terminal;
    terminal.show(false);
    return new Promise(resolve => {
      let done = false;
      const finish = (value: number | null | undefined) => {
        if (done) return;
        done = true;
        clearInterval(poll);
        closed.dispose();
        cancelled.dispose();
        resolve(value);
      };
      const poll = setInterval(() => {
        fsp.readFile(markerPath, 'utf8').then(text => {
          const t = text.trim();
          if (t) finish(/^\d+$/.test(t) ? Number(t) : null);
        }, () => undefined);
      }, 250);
      const closed = vscode.window.onDidCloseTerminal(t => {
        if (t !== terminal) return;
        if (this.terminal === terminal) this.terminal = undefined;
        // The marker may have landed between two polls.
        fsp.readFile(markerPath, 'utf8').then(text => text.trim(), () => '').then(t => {
          if (t) finish(/^\d+$/.test(t) ? Number(t) : null);
          else {
            this.output.appendLine('[leaklert] The terminal was closed before Valgrind finished; no report collected.');
            finish(undefined);
          }
        });
      });
      const cancelled = token.onCancellationRequested(() => {
        this.output.appendLine('[leaklert] cancelled; closing the terminal.');
        terminal.dispose();
        finish(undefined);
      });
    });
  }

  /** Spawns a process, streams its output to the channel, resolves with the exit code. */
  private exec(spec: ProcessSpec, token: vscode.CancellationToken, timeoutMs: number, stdinText = ''): Promise<number | null> {
    this.output.appendLine(`> ${spec.command} ${spec.args.map(quote).join(' ')}`);
    return new Promise(resolve => {
      let child: ChildProcess;
      try {
        child = spawn(spec.command, spec.args, { cwd: spec.cwd, shell: spec.shell, windowsHide: true });
      } catch (e) {
        this.output.appendLine(`[leaklert] failed to start: ${String(e)}`);
        resolve(null);
        return;
      }
      const kill = (why: string) => {
        if (child.exitCode === null) { this.output.appendLine(`[leaklert] ${why}; stopping process.`); child.kill(); }
      };
      const timer = setTimeout(() => kill(`timed out after ${timeoutMs / 1000}s`), timeoutMs);
      const sub = token.onCancellationRequested(() => kill('cancelled'));
      // Feed the configured input, then close stdin so programs that read it never wait forever.
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(stdinText);
      child.stdout?.setEncoding('utf8').on('data', (s: string) => this.output.append(s));
      child.stderr?.setEncoding('utf8').on('data', (s: string) => this.output.append(s));
      child.on('error', e => this.output.appendLine(`[leaklert] ${e.message}`));
      child.on('close', code => {
        clearTimeout(timer);
        sub.dispose();
        resolve(code);
      });
    });
  }
}

function tabUri(t: vscode.Tab): vscode.Uri | undefined {
  const i = t.input;
  if (i instanceof vscode.TabInputText) return i.uri;
  if (i instanceof vscode.TabInputTextDiff) return i.modified;
  return undefined;
}

function toDiagnostic(m: MappedError): vscode.Diagnostic {
  const line = Math.max(0, m.location.line - 1);
  const kind = m.error.kind;
  const severity = kind === 'Leak_DefinitelyLost' || kind === 'Leak_IndirectlyLost' ? vscode.DiagnosticSeverity.Warning
    : kind.startsWith('Leak_') ? vscode.DiagnosticSeverity.Information
    : vscode.DiagnosticSeverity.Error;
  const d = new vscode.Diagnostic(new vscode.Range(line, 0, line, Number.MAX_SAFE_INTEGER), describe(m), severity);
  d.source = 'Valgrind';
  d.code = kind;
  const related: vscode.DiagnosticRelatedInformation[] = [];
  for (const f of m.stack.slice(0, 12)) {
    related.push(new vscode.DiagnosticRelatedInformation(
      new vscode.Location(vscode.Uri.file(f.path), new vscode.Position(Math.max(0, f.line - 1), 0)),
      `called from ${f.fn ?? '?'}`));
  }
  if (m.error.auxwhat && m.auxStack.length) {
    const f = m.auxStack[0];
    related.push(new vscode.DiagnosticRelatedInformation(
      new vscode.Location(vscode.Uri.file(f.path), new vscode.Position(Math.max(0, f.line - 1), 0)),
      m.error.auxwhat));
  }
  d.relatedInformation = related;
  return d;
}

function substitute(s: string, folder: vscode.WorkspaceFolder | undefined): string {
  return s
    .replace(/\$\{workspaceFolder\}/g, folder?.uri.fsPath ?? '')
    .replace(/\$\{workspaceFolderBasename\}/g, folder?.name ?? '')
    .replace(/\$\{env:([^}]+)\}/g, (_, n: string) => process.env[n] ?? '');
}

function quote(a: string): string {
  return /[\s"]/.test(a) ? JSON.stringify(a) : a;
}
