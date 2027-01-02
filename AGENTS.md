# Information and mandatory guidelines for project Verity
Including for client applications using Verity as a library.

## Overview

Verity is a decentralized, serverless data storage and application framework
based on eventually-consistent synchronisation of data between independent nodes.

It has four layers:
1) The core layer in `src/core`.
   Contains basic functionality (networking, storage, etc).
   On the core layer, data is handles in terms of *Cubes*, Verity's signature
   fixed size 1024 byte data blocks (see `doc/cube.md`)
   The core is rarely touched, only perform changes in `src/core` when you're
   certain that a core change was requested. If in doubt, ask for confirmation.
2) The **Common Cube Interface (CCI)** is Verity's API layer.
   It provides everything an application developer needs to leverage Verity's
   technology without having to handle low level core primitives.
3) The Web UI framework in `src/webui` provides primitives to build web applications
   on top of Verity. While it is optional, assume this is used for web applications
   unless instructed otherwise.
4) The actual client application

Before you start coding on Verity, read and familiarise yourself with the [Client Application Guide](doc/clientApplicationGuide.md), which describes how Verity as a library should be used from a client application's point of view. In case your task is to effect changes to Verity itself, still familiarise yourself with the Client Application Guide to ensure your changes follow the same spirit.

### Key Technologies
This is a TypeScript web application project and the production build is done
with webpack.

Testing is done with Vitests using the standard NodeJS environment for non-UI
unit tests and the JSDOM environment for Web UI and end-to-end tests.

The WebUI framework is styled with Bootstrap.

Under the hood, Verity uses libsodium for cryptography.

## Guidelines

### Before you code
- Understand the Project: In addition to the essential [Client Application Guide](doc/clientApplicationGuide.md), read any additional files as required to understand
and complete the task at hand. If appropriate, consider reading documentation, source or maybe even tests from as needed to fully understand how to best use the library.

- Plan Your Approach: Before coding, outline your strategy to tackle the task.
Outline which Verity components you plan to use (or, if that happens to be the task at hand, which ones to change).

### After you code
- Run `npm run typecheck` to check for any syntax errors
- Run any tests you wrote
- At the end, always also run the full test suite (`npm test`)
  - Redirect stdout and stderr to a temporary log and preserve the test command's
    exit status. Read the summary and any failures first. Inspect relevant parts
    of the log as needed to diagnose failures or an incomplete run.
- Run `npm run webpack` to ensure the web application builds successfully.
- If your task included UI changes, run the webpack build and make multiple screenshots
  showcasing your feature in different situations and as it reacts to different
  user interactions. When you are tasked with creating a pull request, always include
  your screenshots in the PR, but *never* commit screenshots into the repository itself.

### Coding Guidelines
#### General
Write proper TypeScript including type annotations; that includes local variables,
function declarations etc and also applies in tests.
In tests, common vitest blocks like describe(), it, beforeEach(), afterEach(),
beforeAll(), afterAll() etc are exempt from the type annotation requirement.

#### Comments
Always provide JSDoc for classes, functions, properties etc.

Make sure code is easy to read and include inline comments as appropriate.
For example, when appropriate, implementation lines should be grouped into
semantic paragraphs and the paragraph should start with an introductory comment
explaining what this paragraph will do.

#### Documenting tests
Write a JSDoc block immediately above each test. A reader should understand
the behaviour under test without tracing the implementation or reading a
discussion elsewhere.

- Describe the scenario concretely. Identify the actors, what each knows or
  stores, and the event or ordering that matters. For parameterised tests,
  explain what varies and why the expected outcome changes or stays the same.
- State the observable result precisely. Include important negative guarantees
  such as no network request or no transient display of an obsolete form.
- Explain the hazard. Describe how a plausible regression would affect a user,
  the stored data or the work performed. Avoid repeating the test name.
- Group the implementation into short paragraphs. Start each non-obvious step
  with an inline comment explaining its purpose and how it establishes the
  result. Explain why a fixture, timing barrier or independent observation is
  needed. Avoid narrating obvious syntax or referring to the coding session.

For example, a test of local replacement discovery could start like this.

```ts
/**
 * V3 names only V2. The reader has V2 locally, but V1 has been evicted.
 * Reading V2 should reveal V1's key without requesting either object from peers.
 *
 * Stopping at direct claims would leave V1 visible. Fetching V1 would generate
 * network traffic for content already known to be obsolete.
 */
```

Inside that test, explain why the network scheduler is observed. A failed
network request can produce the same result as a local miss. Checking the
returned keys alone cannot distinguish the two.

When testing a configurable boundary, set it explicitly in the fixture.
For example, pass `{ maxReplacements: 10 }` when asserting ten fields.
Reserve reliance on a default for tests specifically checking that default.

#### Performance

Make sure to write well-performing code. Do not assume data structures will remain
small, generally aim for O(log n) performance or better in production code.
The deeper you get to Verity's core, the more important that gets.
In the actual Verity core layer, we generally don't accept anything worse than O(log n)
unless you can show that data structures will actually remain small.

On higher layers, particular in client application code, these requirements can
be relaxed if it is certain that data structures involved will remain small.

### Testing

#### General Testing Principles
**Thorough Testing is Mandatory:**
All changes MUST be covered by comprehensive tests, including unit tests
and end-to-end tests that cover complete workflows.
Partial testing is insufficient and will lead to rejection of changes.

#### Using testOptions in vitest tests
When creating tests involving Verity-level components which accept Verity-standard
options objects (e.g. Identity, or when spawning full VerityNodes), always
supply the provided testOptions. This ensures tests don't pollute any
prod environments and provided significant performance benefits.
- Import `testOptions` from `test/generalTestSetup`

#### Model Unit Testing
- Model unit tests must be located in the `test/model/` folder.
- Model unit tests do not involve the UI and thus do not use JSDOM.

#### Controller Unit Testing
- Controller unit tests must be located in the `test/controller/` folder.
- Controller unit tests test the business logic and event handlers of the UI
  controllers, but do not involve the views and do not use the JSDOM environment.

#### UI Unit Testing
- UI unit tests must be located in the `test/ui/` folder.
- UI unit tests must use the JSDOM environment to simulate browser behavior.
- UI unit tests must focus on individual components, ensuring they render
  correctly and handle user interactions as expected.
- Unit tests are not end-to-end tests; in unit tests, you should prepare a
  specific scenario by using model APIs directly to set up the state you want to test.
  Then, you test that the UI component behaves correctly in that scenario, and
  if appropriate simulate user input in that scenario. You then verify that the UI
  reacts correctly to the user input and that any user changes are correctly reflected
  in the underlying model state.

#### End-to-End Testing
Whenever applicable, all features must be covered at the very least be one
end-to-end test scenario in addition to the unit tests you already wrote.

- End-to-end testing must be done through the Web UI using the JSDOM environment.
- End-to-end tests in the Verity repo itself must be located in the
  `test/<layer>/e2e/` directories, e.g. `test/core/e2e/` or `/test/cci/e2e/`;
  in application repositories, it will usually be just `test/e2e`.
- End-to-end tests must involve multiple independent nodes communicating through
  actual network usage (though constrained to local loopback).
- End-to-end tests are feature tests, not unit tests:
  they cover a particular *feature* rather than a unit of code,
  and they should be named as such.
- End-to-end tests must simulate real user interactions as closely as possible.
  If the tested feature has a UI, this includes actions like clicking buttons,
  filling out forms, and navigating through the application.

##### Scenario tests
- Whenever applicable, create what we call a *scenario test*, which is a special
  kind of end-to-end test:
  A scenario test covers multiple actors performing different (UI) user interactions
  in a particular (typical and testworthy) sequence.
- For example, a scenario test could involve a researcher creating or editing
  a Questionnaire on one node, participants responding to it on separate nodes,
  and the researcher viewing the collected responses back on their node.
- Scenario tests contains multiple it() blocks: Each of those it() blocks contains one
  of those steps just described it, and all of those it() blocks are to be executed
  consecutively.
- One scenario test suite contains exactly one such scenario, representing a single multi-user
  interaction few exercising a particular feature or set of features.
- The scenario test suites should have file names ending in `.scenario.test.ts`.


#### Test coding style
- Avoid assuming implementation details of prod classes etc which do not form part
  of the public contract.

- Avoid using mocks!
  We always prefer to set up our actual tested application model and, when
  applicable, an actual test Verity node, in a way that the scenario we want
  to test is actually represented.
  Use mocks only when you deem that is impossible or impractical.
  Whenever you decide to use mocks, provide your customer with a list of all mocks used,
  including a short rationale why the mock was necessary.
  Even when mocking, still avoid using ad-hoc mocks such as vi.mock etc.;
  if you absolutely need a mock, consider implementing a proper mock yourself,
  e.g. by deriving the prod class, or even by having both the prod class and
  your independent mock implement a common interface.

- Tests should be explicit. Avoid relying on helper functions too much, some code
  duplication is okay in tests.
  When using helper functions, this should not impede a reader's ability to follow
  every single semantic step taken in a test.

- When preparing data structures for testing, avoid using prod methods to assemble
  them as their behaviour may change over time. Verity applications run on the principle
  of providing useful data while not assuming their counterparty always does.
  For example, we recommend publishing REPLACES relationships for earlier
  versions up to the configured limit, with the immediate predecessor first.
  A single reference to the immediate predecessor is also supported. Readers
  must handle both formats and must not infer chronology from field order.

### Committing
#### Commit message style
Prefix your commit messages with the
name of the changed component(s). This could be a class name (e.g. "Identity: ..."),
a class and method name (e.g. "Identity.getPosts(): ...", or the name of a collection
of functions and the one you changed (e.g. "IdentityUtil.verifyAuthorship(): ...").

If a commit only changes tests, make sure this is immediately visible, e.g. "Identity tests: ..."

#### Agent attribution
Always end each commit message with a `Co-authored-by: Agent name <email>`
trailer, separated from the message body by a blank line. Identify the agent
that did the work. When available, include the exact model name, version and
relevant settings (such as reasoning effort) alongside the agent name on
the same line. Omit details you cannot verify.

#### Separate commits
Do not mix test code and implementation code in the same commit.

Working on features often involves changes to model code and UI.
You should first commit all model changes, then commit all UI changes separately.

#### Repository File Guidelines
- Only commit source code, configuration files, and documentation that belong to the repository
- Generated test reports and artifacts are excluded by `.gitignore` and should not be committed
- Use `git status` to verify only intended files are staged before committing
- If accidentally committed, use `git rm` to remove them and include the removal in the commit

Files that must never be committed includes:
- **Build artifacts**: `dist/`, `distweb/`, `coverage/`
- **Dependencies**: `node_modules/`
- **IDE files**: `.vscode/`, `.idea/`
- **Temporary files**: `/tmp/` contents, any temporary scripts created during development

## Repository Structure and Key Locations

### Core Source Code (`/src/`)
- `src/model/` - Verity Diary Studies (vds) data model
- `src/webui/` - Web UI controllers and associated views

### Tests (`/test/`)
- `test/model/` - Model layer tests
- `test/controller/` - Controller (business logic and event handlers) tests;
   while these tests test the UI controllers, they are not actual UI tests,
   do not involve the views and do not use the JSDOM environment
- `test/ui/` - Web UI tests using the JSDOM environment

### Key Files
- `package.json` - Dependencies and scripts
- `tsconfig.json` - TypeScript configuration
- `vitest.config.ts` - Test configuration
- `webpack.config.mjs` - Webpack configuration
