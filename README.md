# Leaklert

Inline memory-leak warnings for C and C++ in VS Code, from two sources:

| | Valgrind | Static check |
|---|---|---|
| When | On demand: **Leaklert: Run Valgrind** | As you type (debounced) |
| What | Leaks Valgrind actually saw at runtime, plus invalid reads/writes, invalid/mismatched frees, uninitialised values | Allocations that nothing takes responsibility for |
| Label | `Valgrind: 6 bytes in 1 blocks are definitely lost (allocated by malloc)` | `Possible leak: …` |
| Needs | Valgrind (through WSL on Windows) and a program built with `-g` | Nothing |

Both appear as squiggles and in the Problems panel, in separate diagnostic collections.

## Valgrind

1. Build your program with debug info (`-g`, ideally `-O0`).
2. Run **Leaklert: Run Valgrind**. The first time, it asks for the executable and saves it as `leaklert.valgrind.program`.
3. Each report is attached to the **first stack frame inside your workspace**, which is the line in your code that called `malloc`/`strdup`/`new`, not the allocator inside libc. The rest of the call stack (and, for memory errors, where the block was allocated or freed) is shown as related information.

### Programs that fork, exec or read input

- **Child processes:** add `--trace-children=yes` to `leaklert.valgrind.extraArgs`. Each process writes its own report, and all of them are combined, so a shell that forks and execs workers gets every worker checked.
- **Interactive programs:** by default the program runs in a **Leaklert: Valgrind** terminal, where you can type into it. The report is collected when it exits. No timeout applies here: cancel the progress notification or close the terminal to stop.
- **Scripted input:** or put the input in `leaklert.valgrind.stdin`. The program then runs in the background, its stdin is closed after the text, and its output goes to the Leaklert output channel.

```json
"leaklert.valgrind.program": "./shell1",
"leaklert.valgrind.buildCommand": "cc -g -O0 countnames.c -o countnames && cc -g -O0 shell1.c -o shell1",
"leaklert.valgrind.extraArgs": ["--show-leak-kinds=definite,indirect,possible", "--trace-children=yes"],
"leaklert.valgrind.stdin": "./countnames test/names.txt test/names_long.txt\n"
```

Run **Leaklert: Clear Valgrind Results** to remove the results. They are not moved when you edit the file, so re-run after changes.

### Windows (WSL)

Valgrind only runs on Linux, so on Windows Leaklert runs it through WSL:

```powershell
wsl --install                     # once, then reboot
wsl sudo apt install valgrind g++ make
```

Build the program inside WSL, for example with `"leaklert.valgrind.buildCommand": "g++ -g -O0 main.cpp -o main"`. That command runs inside WSL before each Valgrind run. Paths are translated between `C:\…` and `/mnt/c/…`, and workspaces opened from `\\wsl$\<distro>\…` are handled too. If you use VS Code Remote-WSL, the extension already runs in Linux and calls Valgrind directly.

### Settings

| Setting | Default | |
|---|---|---|
| `leaklert.valgrind.program` | | Executable to run. Supports `${workspaceFolder}`. |
| `leaklert.valgrind.args` | `[]` | Program arguments. |
| `leaklert.valgrind.cwd` | `${workspaceFolder}` | Working directory. |
| `leaklert.valgrind.stdin` | | Text fed to the program's stdin, which is then closed (turns off interactive mode). |
| `leaklert.valgrind.interactive` | `true` | Run in an integrated terminal you can type into. |
| `leaklert.valgrind.buildCommand` | | Shell command run first (inside WSL when WSL is used). |
| `leaklert.valgrind.useWsl` | `auto` | `auto` (WSL on Windows only), `always`, `never`. |
| `leaklert.valgrind.wslDistro` | | WSL distribution; empty uses the default distribution. |
| `leaklert.valgrind.path` | `valgrind` | Valgrind executable. |
| `leaklert.valgrind.extraArgs` | `--show-leak-kinds=definite,indirect,possible` | Extra Valgrind flags. `--leak-check=full` and the XML flags are always set. |
| `leaklert.valgrind.showStillReachable` | `false` | Also show "still reachable" blocks. |
| `leaklert.valgrind.showMemoryErrors` | `true` | Also show invalid reads/writes, bad frees and uninitialised values. |
| `leaklert.valgrind.timeoutSeconds` | `300` | Stop the build or the run after this long. |
| `leaklert.valgrind.maxErrors` | `1000` | Stop reading the report after this many errors. |

## Static "possible leak" check

For every allocation (`malloc`, `calloc`, `realloc`, `reallocarray`, `strdup`, `strndup`, `wcsdup`, `aligned_alloc`, and `new`/`new[]` in C++), the check looks for something that takes responsibility for the memory:

- **A release:** `free(p)`, `delete p`, `delete[] p`.
- **An RAII owner:** `std::unique_ptr<T> u(new T)`, `u.reset(p)`, `std::unique_ptr<T> u{p}`, or any C++ object constructed from the pointer.
- **A handoff of ownership:**
  - returned: `return p;`
  - stored: `s->field = p`, `*out = p`, `arr[i] = p`, `global = p`, `q = p`
  - passed on: `list_append(l, p)`, `vec.push_back(p)`, a lambda capture
- **A custom cleanup function:** anything in `leaklert.static.cleanupFunctions`, or a declaration using `__attribute__((cleanup(...)))`, `g_autofree`, `g_autoptr` or `_cleanup_free_`.

It warns only when none of these applies. Typical cases:

```c
char *copy = strdup(s);   // Possible leak: never freed, returned, stored or passed on
return strlen(copy);

strdup(s);                // Possible leak: the result is discarded
printf("%s", strdup(s));  // Possible leak: printf() only borrows the pointer
```

Functions in `leaklert.static.nonOwningFunctions` (`strlen`, `printf`, `memcpy`, `fgets`, …) only borrow a pointer, so passing an allocation to them doesn't count as a handoff. Clear that list to treat every call as a handoff.

The check is lenient on purpose. A release on *any* path counts, so it won't flag a leak that occurs only on an early-return path. Valgrind is the tool for path-specific leaks.

To silence a warning, use the quick fix, or add `// leaklert-ignore` to the line or `// leaklert-ignore-next-line` above it.

| Setting | Default | |
|---|---|---|
| `leaklert.static.enable` | `true` | |
| `leaklert.static.allocators` | see above | Your own allocator functions. |
| `leaklert.static.cleanupFunctions` | `[]` | Your own cleanup functions or macros. |
| `leaklert.static.cleanupAttributes` | `g_autofree`, `_cleanup_free_`, `cleanup`, … | Attributes or macros that free a variable automatically. |
| `leaklert.static.nonOwningFunctions` | `strlen`, `printf`, … | Functions that only borrow a pointer. |
| `leaklert.static.debounceMs` | `400` | Delay after the last edit before re-checking. |
| `leaklert.static.maxFileSizeKB` | `1024` | Larger files are skipped. |

### Limitations

The static check uses no compiler, so it is a heuristic:

- It only looks within each function.
- It doesn't recognize allocations hidden in macros or in your own wrapper functions unless you add them to `allocators`.
- It doesn't track reassigning a variable that still holds memory (`p = malloc(1); p = malloc(2);`).

Valgrind covers all of these at runtime, but only for code paths that actually run.

## Resource use

- **Static check:** runs only on open C/C++ documents, after edits pause, and drops all state when a document closes. Tokens are stored as offsets in typed arrays, and nothing but the diagnostics outlives a run. A 1 MB source file takes about 0.3 s and about 7 MB of temporary heap.
- **Valgrind:** runs in a separate process. Its output goes straight to the Leaklert output channel without being held in memory. The XML reports (one per process) are read in 64 KiB chunks, one `<error>` element at a time, and the temporary folder is deleted afterwards.

## Development

```sh
npm install
npm test        # compile + unit tests (analyzer, XML parser, path mapping, command lines)
npm run test:integration   # loads the extension in an isolated VS Code, like F5, and checks squiggles,
                           # live updates, the quick fix, and a real Valgrind run (set LEAKLERT_SKIP_VALGRIND=1 to skip it)
```

Press F5 to open the Extension Development Host on `samples/`.
