/**
 * Builds the process invocations for the optional build step and the Valgrind
 * run, either natively (Linux/macOS, or VS Code Remote-WSL) or through wsl.exe.
 */
import { windowsToWsl } from './paths';

export interface ValgrindSettings {
  program: string;
  args: string[];
  cwd: string;
  buildCommand: string;
  valgrindPath: string;
  extraArgs: string[];
  wslDistro: string;
}

export interface ProcessSpec {
  command: string;
  args: string[];
  cwd?: string;
  shell: boolean;
}

function wslPrefix(s: ValgrindSettings): string[] {
  // --cd accepts an absolute Windows path and translates it itself.
  return [...(s.wslDistro ? ['-d', s.wslDistro] : []), '--cd', s.cwd, '--exec'];
}

function programPath(program: string, useWsl: boolean): string {
  if (!useWsl) return program;
  return /^[a-zA-Z]:[\\/]|^\\\\/.test(program) ? windowsToWsl(program) : program.replace(/\\/g, '/');
}

export function buildSpec(s: ValgrindSettings, useWsl: boolean): ProcessSpec | undefined {
  if (!s.buildCommand.trim()) return undefined;
  if (useWsl) return { command: 'wsl.exe', args: [...wslPrefix(s), 'sh', '-c', s.buildCommand], shell: false };
  return { command: s.buildCommand, args: [], cwd: s.cwd, shell: true };
}

/**
 * `xmlHostDir` is an empty directory on the host. Each process Valgrind
 * follows (with --trace-children=yes) writes its own `vg.<pid>.xml` there, so
 * reports from forked/exec'd children never overwrite each other.
 */
export function valgrindSpec(s: ValgrindSettings, xmlHostDir: string, useWsl: boolean): ProcessSpec {
  const dir = (useWsl ? windowsToWsl(xmlHostDir) : xmlHostDir).replace(/[\\/]+$/, '');
  const sep = useWsl || !/\\/.test(dir) ? '/' : '\\';
  const vgArgs = [
    '--leak-check=full',
    '--xml=yes',
    `--xml-file=${dir}${sep}vg.%p.xml`,
    ...s.extraArgs.filter(a => !/^--xml(-file|-fd|-socket)?=/.test(a) && !/^--leak-check=/.test(a)),
    programPath(s.program, useWsl),
    ...s.args,
  ];
  if (useWsl) return { command: 'wsl.exe', args: [...wslPrefix(s), s.valgrindPath, ...vgArgs], shell: false };
  return { command: s.valgrindPath, args: vgArgs, cwd: s.cwd, shell: false };
}

/**
 * The same Valgrind run, wrapped so it can be started in an integrated
 * terminal (a real TTY the user can type into). When Valgrind exits, its exit
 * code is written to `markerHostPath`, which tells the extension the run is
 * over even though the terminal itself stays open.
 */
export function interactiveValgrindSpec(s: ValgrindSettings, xmlHostDir: string, markerHostPath: string,
  useWsl: boolean): ProcessSpec {
  const vg = valgrindSpec(s, xmlHostDir, useWsl);
  const marker = useWsl ? windowsToWsl(markerHostPath) : markerHostPath;
  // $0 is the marker path and "$@" is the Valgrind command, so no argument needs shell quoting.
  const wrap = ['-c', '"$@"; echo $? > "$0"', marker];
  if (useWsl) {
    const prefix = vg.args.slice(0, vg.args.indexOf('--exec') + 1);
    return { command: 'wsl.exe', args: [...prefix, 'sh', ...wrap, ...vg.args.slice(prefix.length)], shell: false };
  }
  return { command: 'sh', args: [...wrap, vg.command, ...vg.args], cwd: s.cwd, shell: false };
}
