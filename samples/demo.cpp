// Open this file in the Extension Development Host (F5) to see Leaklert's
// static "possible leak" warnings. Build it with -g and run
// "Leaklert: Run Valgrind" to see Valgrind's confirmed results too:
//
//   g++ -g -O0 samples/demo.cpp -o samples/demo
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>

struct Node { int value; Node *next; };

char *make_name(const char *s) {
  char *copy = strdup(s);              // OK: returned to the caller
  return copy;
}

Node *push(Node *head, int v) {
  Node *n = (Node *)malloc(sizeof *n); // OK: stored into the list
  n->value = v;
  n->next = head;
  head = n;
  return head;
}

int main() {
  char *name = make_name("leaklert"); // not flagged statically (make_name isn't a known allocator); Valgrind will catch it
  printf("%s\n", name);

  char *tmp = strdup("temporary");    // possible leak: printf only borrows it
  printf("%s\n", tmp);

  int *numbers = new int[8];          // possible leak: never deleted
  numbers[0] = 1;

  auto owned = std::unique_ptr<int>(new int(3)); // OK: RAII owner

  char *buf = (char *)malloc(64);     // OK: freed below
  snprintf(buf, 64, "%d", *owned);
  free(buf);

  strdup("discarded");                // possible leak: result discarded
  return 0;
}
