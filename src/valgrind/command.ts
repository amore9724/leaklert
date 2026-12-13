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

export function valgrindSpec(s: ValgrindSettings, xmlHostPath: string, useWsl: boolean): ProcessSpec {
  const xml = useWsl ? windowsToWsl(xmlHostPath) : xmlHostPath;
  const vgArgs = [
    '--leak-check=full',
    '--xml=yes',
    `--xml-file=${xml}`,
    ...s.extraArgs.filter(a => !/^--xml(-file|-fd|-socket)?=/.test(a) && !/^--leak-check=/.test(a)),
    programPath(s.program, useWsl),
    ...s.args,
  ];
  if (useWsl) return { command: 'wsl.exe', args: [...wslPrefix(s), s.valgrindPath, ...vgArgs], shell: false };
  return { command: s.valgrindPath, args: vgArgs, cwd: s.cwd, shell: false };
}
