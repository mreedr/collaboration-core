# Working in collaboration-core

collaboration-core is the rules of a collaboration room as a pure library: no I/O, no dependencies, time passed in.
Read README.md for the API. The maintainer decides what gets built. Several agents may work here at once, so own separate files and commit only your own changes.
If `AGENTS.local.md` exists, read it too: it holds notes for this machine and is not committed.

- `src/` is the core. It stays pure: nothing in it does I/O or imports outside `src/` (a test checks).
- `app/` is one server and page built on the core: storage, identity, timers, HTTP, and the web page. It may use Node's own modules and nothing else.
  It reaches the core only through `src/index.mjs`, and the page reaches the room only through `read()` and the actions it offers.
  A new UI for another purpose is another page or renderer on the same read, not a change to the core.
- Scratch servers go on another port than 4450 (`npm start`'s default), or any port `AGENTS.local.md` lists as live.

## Testing rules

1. Don't add tests by default. Before writing any test, state in one line what behavior it protects. If you can't, don't write it.
2. Test observable behavior through the public interface: inputs, outputs, errors, and what a user or caller can see. Don't test private functions, internal call order, or that a mock was called.
3. Don't write tests that only check copy, CSS classes, constants, snapshots of implementation details, or that mirror the code line by line.
4. For a bug fix, write one regression test that fails before the fix and passes after it. Confirm it fails on the old code.
5. Prefer a few integration or end-to-end checks over many unit tests. Use real components and services where practical instead of mocks.
6. Never edit, weaken, skip, or delete an existing test to make the suite pass. If an existing test fails, fix the code. If you believe the test itself is wrong, stop and tell the maintainer which test and why.
7. If you change any test file, list every change in your summary and say why.
8. Don't claim "all tests pass" without the actual command and its output, including how many tests ran and how many were skipped.
9. Don't chase coverage. A smaller suite that fails when behavior breaks is better than a large one that restates the code.

In this repository the public interface is what `src/index.mjs` exports, and for `app/` its HTTP routes. A test that imports any other module under `src/` tests internals.
