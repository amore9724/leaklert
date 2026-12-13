/**
 * Path translation between Windows and WSL (default /mnt/<drive> automount).
 */

/** `C:\src\a.c` -> `/mnt/c/src/a.c`;  `\\wsl$\Ubuntu\home\me` -> `/home/me`. */
export function windowsToWsl(p: string): string {
  const unc = /^\\\\(?:wsl\$|wsl\.localhost)\\[^\\]+(\\.*)?$/i.exec(p);
  if (unc) return (unc[1] ?? '\\').replace(/\\/g, '/');
  const drive = /^([a-zA-Z]):[\\/]?(.*)$/.exec(p);
  if (drive) return `/mnt/${drive[1].toLowerCase()}/${drive[2].replace(/\\/g, '/')}`.replace(/\/+$/, '') || '/';
  return p.replace(/\\/g, '/');
}

/**
 * `/mnt/c/src/a.c` -> `C:\src\a.c`.  Other Linux paths map to the distro's
 * `\\wsl.localhost\<distro>\...` share when the distro is known.
 */
export function wslToWindows(p: string, distro?: string): string | undefined {
  const m = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(p);
  if (m) return `${m[1].toUpperCase()}:\\${(m[2] ?? '').replace(/\//g, '\\')}`;
  if (p.startsWith('/') && distro) return `\\\\wsl.localhost\\${distro}${p.replace(/\//g, '\\')}`;
  return undefined;
}

/** Distro name from a `\\wsl$\<distro>\...` or `\\wsl.localhost\<distro>\...` path. */
export function distroFromUnc(p: string): string | undefined {
  return /^\\\\(?:wsl\$|wsl\.localhost)\\([^\\]+)/i.exec(p)?.[1];
}

/** Is `child` inside `parent`? Case-insensitive on Windows. */
export function isInside(child: string, parent: string, windows: boolean): boolean {
  const norm = (s: string) => {
    let r = windows ? s.replace(/\//g, '\\') : s;
    if (windows) r = r.toLowerCase();
    const sep = windows ? '\\' : '/';
    return r.endsWith(sep) ? r : r + sep;
  };
  return norm(child).startsWith(norm(parent));
}
