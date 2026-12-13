import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { findPossibleLeaks, StaticOptions } from '../src/static/analyzer';

/** Lines containing the marker LEAK in a comment must be flagged; no others. */
function expectLeaks(name: string, src: string, opts: Partial<StaticOptions> = {}): void {
  test(name, () => {
    const lines = src.split('\n');
    const expected = lines.flatMap((l, i) => (/\/\*\s*LEAK\s*\*\//.test(l) ? [i] : []));
    const got = findPossibleLeaks(src, opts).map(f => f.line);
    assert.deepEqual(got, expected, `\nexpected leaks on lines ${expected.map(i => i + 1)}\n` +
      `got ${got.map(i => i + 1)}:\n` + got.map(i => `  ${i + 1}: ${lines[i].trim()}`).join('\n'));
  });
}
const C = { cpp: false };

// ------------------------------------------------------------------ positives

expectLeaks('malloc never freed', `
void f(int n) {
  char *buf = malloc(n); /*LEAK*/
  buf[0] = 'a';
  printf("%s", buf);
}`, C);

expectLeaks('strdup never freed (hidden allocator)', `
int count(const char *s) {
  char *copy = strdup(s); /*LEAK*/
  return strlen(copy);
}`, C);

expectLeaks('discarded results', `
void f(const char *s) {
  malloc(10); /*LEAK*/
  strdup(s); /*LEAK*/
  (void)calloc(1, 4); /*LEAK*/
  if (strdup(s) == NULL) return; /*LEAK*/
}`, C);

expectLeaks('result passed only to non-owning function', `
size_t f(const char *s) {
  printf("%s\\n", strdup(s)); /*LEAK*/
  return strlen(strndup(s, 3)); /*LEAK*/
}`, C);

expectLeaks('C++ new / new[] never deleted', `
void f() {
  Foo *a = new Foo(1, 2); /*LEAK*/
  int *arr = new int[10]; /*LEAK*/
  auto b = new Bar; /*LEAK*/
  a->run(); arr[0] = 1; b->go();
}`);

expectLeaks('assignment to an existing local', `
void f(size_t n) {
  char *p;
  p = (char *)malloc(n); /*LEAK*/
  p[0] = 0;
}`, C);

expectLeaks('realloc result kept but never freed', `
void f(char *p, size_t n) {
  char *q = realloc(p, n); /*LEAK*/
  q[0] = 1;
}`, C);

expectLeaks('parameter reassigned locally', `
void f(char *p) {
  p = strdup("x"); /*LEAK*/
  puts(p);
}`, C);

expectLeaks('static_cast and C cast', `
void f(size_t n) {
  char *a = static_cast<char *>(malloc(n)); /*LEAK*/
  int *b = (int *)calloc(n, sizeof(int)); /*LEAK*/
  use(a[0], b[0]);
}`);

expectLeaks('ternary', `
void f(int c) {
  char *p = c ? strdup("a") : NULL; /*LEAK*/
  puts(p);
}`, C);

expectLeaks('std::nothrow new', `
void f() {
  Foo *f = new (std::nothrow) Foo; /*LEAK*/
  f->x = 1;
}`);

// ------------------------------------------------------------------ negatives

expectLeaks('freed / deleted', `
void f(const char *s) {
  char *a = malloc(4);
  char *b = strdup(s);
  free(a);
  free((void *)b);
  Foo *x = new Foo;
  int *y = new int[3];
  delete x;
  delete[] y;
  int *z = new int[3];
  delete [] z;
}`);

expectLeaks('returned', `
char *dup(const char *s) {
  char *p = strdup(s);
  if (!p) return NULL;
  return p;
}
char *mk(void) { return malloc(16); }
Foo *make() { return new Foo(); }
char *mk2(size_t n) { return (char *)malloc(n); }
`);

expectLeaks('stored: field, global, out-param, array, alias', `
static char *g;
void f(struct S *s, char **out, char **arr, int i) {
  s->name = strdup("x");
  s->buf.data = malloc(4);
  *out = malloc(8);
  arr[i] = strdup("y");
  g = malloc(1);
  char *p = malloc(3);
  s->other = p;
  char *q = malloc(3);
  char *alias = q;
  char *r = malloc(3);
  arr[0] = r;
}`, C);

expectLeaks('passed on to a function that may take ownership', `
void f(struct list *l) {
  char *p = malloc(4);
  list_append(l, p);
  node *n = new node();
  tree.insert(n);
  Foo *x = new Foo;
  vec.push_back(x);
  take_ownership(strdup("x"));
}`);

expectLeaks('RAII owners', `
void f() {
  std::unique_ptr<Foo> a(new Foo);
  std::unique_ptr<Foo> b{new Foo};
  auto c = std::unique_ptr<Foo>(new Foo);
  std::shared_ptr<int> d = std::shared_ptr<int>(new int(3));
  Foo *raw = new Foo;
  std::unique_ptr<Foo> e{raw};
  Foo *raw2 = new Foo;
  holder.reset(raw2);
  QScopedPointer<Bar> q(new Bar);
  std::unique_ptr<char, decltype(&free)> m(strdup("x"), &free);
}`);

expectLeaks('custom cleanup functions and attributes', `
void f() {
  char *a = malloc(4);
  my_free(a);
  g_autofree char *b = g_strdup("x");
  g_autofree char *c = strdup("x");
  char *d __attribute__((cleanup(free_charp))) = malloc(4);
  _cleanup_free_ char *e = strdup("y");
  char *h;
  h = malloc(3);
  SAFE_FREE(h);
}`, C);

expectLeaks('custom cleanup function that is also in nonOwning list', `
void f() {
  char *a = malloc(4);
  release_it(a);
}`, { cpp: false, nonOwningFunctions: ['release_it'], cleanupFunctions: ['release_it'] });

expectLeaks('non-owning list can be cleared', `
void f() {
  char *a = malloc(4);
  printf("%s", a);
}`, { cpp: false, nonOwningFunctions: [] });

expectLeaks('freed via out-param helper and through goto cleanup', `
int f(void) {
  char *a = malloc(4);
  char *b = malloc(4);
  if (!a || !b) goto out;
  work(a, b);
out:
  free(a);
  xfree(&b);
  return 0;
}`, C);

expectLeaks('freed only on some paths still counts (lenient)', `
void f(int c) {
  char *p = malloc(4);
  if (c) { free(p); return; }
  puts("x");
}`, C);

expectLeaks('if ((p = malloc(n)) == NULL) pattern', `
int f(size_t n) {
  char *p;
  if ((p = malloc(n)) == NULL) return -1;
  free(p);
  return 0;
}`, C);

expectLeaks('p = realloc(p, n) then free', `
void f(size_t n) {
  char *p = malloc(n);
  p = realloc(p, n * 2);
  free(p);
}`, C);

expectLeaks('lambda capture hands off', `
void f() {
  Foo *p = new Foo;
  post([p] { p->run(); delete p; });
}`);

expectLeaks('struct / class scope initializers and global allocations are not flagged', `
static char *global_buf = NULL;
Foo *singleton = new Foo;
struct S {
  int *p = new int(3);
};
class C {
  char *name = strdup("x");
public:
  ~C() { free(name); }
};
`);

expectLeaks('placement new, operator new, member malloc', `
void f(void *buf) {
  Foo *a = new (buf) Foo;
  void *b = ::operator new(16);
  pool.malloc(16);
  ns::strdup("x");
  void *operator new(size_t n);
}`);

expectLeaks('allocator names in comments, strings and raw strings are ignored', `
void f() {
  // char *p = malloc(10);
  /* strdup(s); */
  const char *a = "malloc(4);";
  const char *b = R"x( new Foo; strdup("y"); )x";
  char c = 'm';
}`);

expectLeaks('leaklert-ignore suppressions', `
void f() {
  char *p = malloc(4); // leaklert-ignore
  // leaklert-ignore-next-line
  char *q = malloc(4);
  char *r = malloc(4); /*LEAK*/
}`, C);

expectLeaks('new is an identifier in C', `
void f() {
  int new = 3;
  int *x = &new;
}`, C);

expectLeaks('class methods, namespaces, extern "C", constructors', `
extern "C" {
void c_api() { char *p = strdup("x"); free(p); }
}
namespace ns {
class A : public B {
public:
  A() : buf_(nullptr), n_{0} { char *t = new char[4]; delete[] t; }
  void m() const { int *leak = new int; /*LEAK*/ }
  char *buf_;
  int n_;
};
}
`);

// ----------------------------------------------------------------- robustness

test('unbalanced / half-typed code does not throw', () => {
  const samples = [
    'void f() { char *p = malloc(',
    'void f() { char *p = malloc(4); ',
    '}}}} ))) void f() { strdup("x"); ',
    'int main() { char *s = R"(unterminated',
    'void f() { if (x) { new Foo; } else { ',
    '#define X(a) malloc(a) \\\n  more\nvoid g() { X(3); }',
    '',
    '"unterminated string\nvoid f() { malloc(1); }',
  ];
  for (const s of samples) assert.doesNotThrow(() => findPossibleLeaks(s));
});

test('incomplete code still reports obvious leaks', () => {
  const got = findPossibleLeaks('void f() {\n  strdup("x");\n  if (a) {');
  assert.equal(got.length, 1);
  assert.equal(got[0].line, 1);
});

test('finding ranges cover the allocation call', () => {
  const src = 'void f() {\n  char *p = malloc(42);\n}';
  const [f] = findPossibleLeaks(src, C);
  assert.equal(src.slice(f.start, f.end), 'malloc(42)');
  assert.equal(f.variable, 'p');
  assert.match(f.message, /^Possible leak/);
});

test('large file: fast and memory-light', () => {
  const unit = `
static int helper_%(const char *s) {
  char *a = strdup(s);
  char *b = malloc(32);
  if (!a || !b) { free(a); free(b); return -1; }
  for (int i = 0; i < 10; i++) { b[i] = a[i % 2]; }
  printf("%s %s\\n", a, b);
  free(a);
  free(b);
  return 0;
}
`;
  let src = '';
  for (let i = 0; src.length < 1024 * 1024; i++) src += unit.replace('%', String(i));
  if (global.gc) global.gc();
  const before = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  const findings = findPossibleLeaks(src, C);
  const ms = performance.now() - t0;
  const grew = (process.memoryUsage().heapUsed - before) / (1024 * 1024);
  assert.equal(findings.length, 0);
  assert.ok(ms < 1500, `took ${ms.toFixed(0)} ms`);
  assert.ok(grew < 80, `heap grew ${grew.toFixed(1)} MB`);
  console.log(`  1 MB file: ${ms.toFixed(0)} ms, heap +${grew.toFixed(1)} MB`);
});
