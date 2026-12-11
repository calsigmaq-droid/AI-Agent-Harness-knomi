# AI Agent Harness-knomi

[简体中文](README.md) · English

**Know me. Know my work.** Forked from [knomi](https://github.com/calsigmaq-droid/knomi), this repository preserves the original desktop coding agent, project knowledge graph, and local memory workbench while adding an extensible local plugin harness (`knomi.plugin/v1`) across both the Desktop UI and CLI.

| Developer | Contact email |
| --- | --- |
| **caishiqian** | **[2509600157@qq.com](mailto:2509600157@qq.com)** |

On your first day in a repository, you ask, “Where does this program start?” A month later, the question is, “Why do we still support that old archive format?” You can trace the first answer through the code. The second often lives in the head of the person who made the decision. knomi gives both answers a place on the same workbench.

The name comes from *know me*. Our ambition is an agent that can build on the relationships you have verified, the investigations you have done, and the preferences you choose to keep. Pair with it to read code, delegate a scoped change under your team's rules, or ask it to teach you an unfamiliar module. Your notes, selected Skills and permissions shape the role.

![knomi inspecting its own TypeScript project, with the entry point and dependencies in the right pane](docs/images/readme-project-en.png)

*Desktop capture. Project conversations are on the left, the analysis is in the middle, and the graph is focused on knomi's main.ts entry point. Selecting a node reveals its description and evidence paths.*

## Get started

Install **Node.js 22.16 or later** and npm. From the source checkout, run the following commands in a graphical desktop session.

```sh
npm ci
npm run build
npm start
```

You can also manage and run plugins directly from the local CLI without a graphical session:

```sh
npm run cli -- --help
```

### Start your first conversation

When you first open knomi, you can start chatting with the local **me** profile without signing up. Click **Choose workspace** in the message box and select the project folder you want to explore. For a first run, select **Local demo**, click **Map project**, then send the message. When the scan finishes, open **Project graph** to see where the program starts and how its components connect.

![The knomi chat screen with workspace and model selectors in the message box and the Project graph button below](docs/images/start-using.png)

### Connect a model API

To ask open-ended questions about the code, connect your own model API.

1. Open **Settings → Model configuration**. Choose a DeepSeek preset or add an OpenAI-compatible Chat Completions endpoint.
2. Enter the API base URL, model ID and your own API key. For DeepSeek, use `https://api.deepseek.com` with a model such as `deepseek-flash`. Include a `/v1` prefix if your gateway requires it.
3. Choose **Save and use** and check the model selector in the composer. The official DeepSeek endpoint can also use `DEEPSEEK_API_KEY` from the environment that starts knomi. [Example configuration](config.example.json) · [DeepSeek documentation](https://api-docs.deepseek.com/)

knomi currently runs locally. SQLite holds conversations and profiles, and model credentials are stored in your local user-data directory. A remote model receives the context, attachments and tool results needed for the request you send. The online sign-in, cloud sync and Skill marketplace services are pending.

## Plugin system tutorial and use cases

`AI Agent Harness-knomi` extends the host through an isolated child-process protocol (`knomi.plugin/v1`, JSON-RPC 2.0 over stdio). Plugin logic lives outside the core host. Installed plugins are stored under `$KNOMI_HOME/plugins/`, declare explicit minimal permissions, and fail in isolation without crashing the host.

Once installed, a plugin is available across three surfaces:

- **Desktop Plugins view**: Open **Plugins** from the sidebar to install local directories or bundled examples, inspect permissions/tools/commands/hooks/logs, edit schema-generated config forms, toggle plugins on/off, and run commands or tools interactively.
- **Local CLI (`npm run cli` / `knomi`)**: Manage plugins, test lifecycle hooks, and execute commands or agent turns from scripts or headless terminals.
- **Live Agent loop**: Enabled plugins automatically contribute qualified tools (`plugin__<id>__<tool>`), dynamic system prompt fragments, and lifecycle hooks (`beforeTurn`, `beforeToolCall`, `afterToolCall`, `afterTurn`). You can also trigger commands directly in chat with `/plugin <id> <command>` even in Local demo mode.

### Two substantively distinct bundled plugins

To prove that the plugin protocol genuinely extends the host instead of hardcoding features into `src/`, the repository ships two plugins under `plugins/` with contrasting architectures:

| Aspect | `git-inspector` (read-only external tool wrapper) | `code-guard` (active policy hook & host-RPC plugin) |
| --- | --- | --- |
| Capability gap solved | Knomi's built-in workspace excludes `.git` by design; `git-inspector` adds VCS visibility without changing host code | Enforces secret/policy guardrails before model file writes and writes audit notes through host approval |
| Architecture | Runs allowlisted read-only `git` subcommands; exposes 4 tools, 1 command, and a dynamic branch prompt fragment | Spawns no external commands; performs all file reads and note writes through reverse Host RPCs and registers `beforeToolCall` / `afterToolCall` hooks |
| Declared permissions | `workspace:read`, `exec:git` | `workspace:read`, `library:write`, `hooks:beforeToolCall`, `hooks:afterToolCall` |
| Typical output | Branch status, diffs, commit history, line-range blame, Markdown change brief | Blocked unsafe writes, workspace audit scan, approval-backed Markdown report |

See [docs/plugin-protocol.md](docs/plugin-protocol.md), [docs/plugin-technical-design.md](docs/plugin-technical-design.md), [plugins/git-inspector/README.md](plugins/git-inspector/README.md), and [plugins/code-guard/README.md](plugins/code-guard/README.md) for protocol and plugin details.

### Tutorial 1: Manage and run plugins in the Desktop UI

1. Run `npm start` and click **Plugins** in the left navigation bar.
2. Click **Install** next to `git-inspector` and `code-guard` under the bundled examples section, or click **Install local plugin** to pick any folder containing `knomi-plugin.json`.
3. Click **Inspect details** on a plugin card to verify its permissions, registered tools, commands, hooks, and recent stderr/host logs.
4. Click **Configure** to edit plugin settings rendered directly from `configSchema` (for example, set `maxCommits` in `git-inspector` or add custom regexes to `forbiddenPatterns` in `code-guard`).
5. Click **Run** to execute a command or tool immediately. Running `code-guard` `audit-report` with `{"saveToLibrary": true}` routes the write through Knomi's native Diff approval dialog before writing `files/code-guard-report.md`.
6. Click **Disable** at any time to terminate the plugin child process and remove its tools and hooks from subsequent turns.

### Tutorial 2: Manage and run plugins from the CLI

```sh
npm run build

# 1. Install both plugins (--link symlinks a local plugin during development)
npm run cli -- plugin install ./plugins/git-inspector
npm run cli -- plugin install ./plugins/code-guard --link

# 2. List and inspect installed plugins
npm run cli -- plugin list
npm run cli -- plugin inspect git-inspector

# 3. Configure and verify schema-validated settings
npm run cli -- plugin config set git-inspector maxCommits 10
npm run cli -- plugin config show git-inspector

# 4. Run plugin commands and tools
npm run cli -- plugin run git-inspector change-brief --workspace .
npm run cli -- plugin run code-guard audit-report --workspace .
npm run cli -- plugin run git-inspector git_status --tool --workspace .

# 5. Toggle and uninstall
npm run cli -- plugin disable code-guard
npm run cli -- plugin enable code-guard
npm run cli -- plugin uninstall code-guard
```

### Concrete use cases

1. **Pre-review change brief (`git-inspector`)**: Run `/plugin git-inspector change-brief` in chat or `npm run cli -- plugin run git-inspector change-brief --workspace .` to generate a Markdown summary of the current branch, staged/unstaged diff stats, and recent commits. With a remote model connected, ask it to review your uncommitted changes and it will call `plugin__git_inspector__git_status`, `git_diff`, and `git_blame_range` automatically.
2. **Blocking leaked secrets before `write_file` (`code-guard`)**: Test the `beforeToolCall` hook directly from the CLI:
   ```sh
   npm run cli -- plugin test-hook beforeToolCall --workspace . \
     --payload '{"tool":"write_file","args":{"path":"demo.ts","content":"const key = \"sk-1234567890abcdefghijklmno\""}}'
   ```
   The hook returns a `blocked` decision naming the matched rule and line number. During an Agent turn, the write is aborted before touching disk and the reason is fed back to the model so it can rewrite the file safely.
3. **Approval-gated workspace audit report (`code-guard`)**: Run `npm run cli -- plugin run code-guard audit-report --workspace . --args '{"saveToLibrary": true}' --approve-writes` (or approve the Diff card in Desktop) to scan source files via `host/workspace.*` and archive the Markdown report under `files/code-guard-report.md`.

### Author a custom plugin

Create a folder with `knomi-plugin.json` and `index.mjs`, import the zero-dependency SDK via `process.env.KNOMI_PLUGIN_SDK` (or `knomi/plugin-sdk`), call `servePlugin(definePlugin({ tools, commands, hooks, promptContributor }))`, and install it with `npm run cli -- plugin install ./my-plugin --link`. Full protocol details are documented in [docs/plugin-protocol.md](docs/plugin-protocol.md).

## A project graph for people and agents

**Map project** reads manifests, declared entry points and module references. It distinguishes containment, entry points, imports and external dependencies. A developer can pan, zoom and follow neighbors in the canvas. The agent can consult the same graph during an ordinary conversation. Ask “What uses this component?” and then “Add the migration decision to its notes.”

The graph gives a new teammate a starting point with evidence they can check. Follow a relationship back to source. Take the component Markdown into a handoff or an architecture archive.

| Design | How it works |
| --- | --- |
| One graph per checkout | The canonical workspace path determines a stable project ID. All conversations for that checkout share one `graph.json` in knomi's project library |
| Evidence-backed edits | Nodes and directed edges have stable identities. Updates carry a `baseRevision`; stale writes require a fresh read. Rescans preserve manually maintained nodes and recorded removals |
| Two ways to read | The canvas, the agent's lookup tools and `components.md` share one graph. The Markdown carries a revision marker and can be rebuilt from the committed graph after interruption |
| Companion files | **Project files** opens a file tree above the toolbar and a reader on the right. Imported files and project notes live under the library's `files/` directory outside the source checkout |

Explore the shipped example: 19 nodes and 43 relationships from an actual local analysis of the Claude Code reference repository, with original descriptions and relative evidence paths. The extensions directory also contains the Skill that knomi loads at runtime. [Extensions and installation](extensions/README.md) · [Example graph](extensions/graphs/claude-code/graph.json) · [Component notes](extensions/graphs/claude-code/components.md)

![The diff component, its registration entry and evidence in the shipped graph](docs/images/readme-graph-detail-en.png)

### Graph roadmap

The baseline scanner bounds the number of files and sampled modules. It labels filename-based entry points as candidates. Manifests and selected JS/TS module relationships are covered; cross-language calls can require source inspection and additional evidence.

- [ ] Expand language and resolver support, starting with TypeScript path aliases, dynamic imports and common monorepo layouts.
- [ ] Refresh affected nodes from file changes and relocate evidence when files move.
- [ ] Add revision comparison, edit history and reviewable merges for human annotations.

## What knomi remembers

| Layer | Who supplies it | When it is used |
| --- | --- | --- |
| Personal project memory | You edit conventions, preferences and lessons in **Memory**. They are stored by profile and workspace | Reloaded when the same profile returns to the same project, across chats and restarts |
| Team instructions | A version-controlled `KNOMI.md` at the project root | Read on each turn for shared commands, directory boundaries and team practices |
| Project knowledge | The graph, generated component notes and companion files | The model sees a short index and can retrieve relevant nodes, notes and source files when helpful |
| Conversation history | Original messages, tool outcomes and completed steps | Stored by turn. Older complete turns can be summarized as the input approaches its budget. The original transcript remains readable and exportable |

For instance, save “When adding an archive field, verify that older conversations still import.” The next time you ask for an archive change in this project, knomi can use that convention alongside the code. Today you explicitly maintain long-term preferences. Proposing lessons from past work for your approval is a direction for future development.

![A project convention stored for a local profile](docs/images/readme-memory-en.png)

## Conversations you can hand off

Hover over a chat in **Projects**, **Pinned** or **Recent chats** to reveal its pin and **…** buttons. Hover over or click **…** and choose **Share chat → Save Markdown** to share that conversation as a file that knomi can import again. The same menu lets you rename or delete the chat. The deletion dialog names the chat and requires a separate **Confirm deletion** action.

Export one message below its bubble, one conversation from the top bar, or a profile or entire device from **Chat history**. The Markdown contains a human-readable transcript and a plaintext data section for re-import. JSON works well for programmatic migration. Native knomi archives preserve message IDs, attachments and activity. Merges deduplicate messages; importing a separate copy preserves conflicting versions.

The same import dialog accepts **text conversations** from other applications. Unzip the downloaded export and select the JSON file.

| Input | What is imported |
| --- | --- |
| ChatGPT `conversations.json` | The branch ending at `current_node`, followed through parent links. Alternative branches stay separate from the imported transcript |
| Claude export JSON | Human and assistant text in `chat_messages`, including text content blocks |
| Portable message JSON | A `{ "messages": [...] }` object or an array of `role/content` messages. Foreign media and credentials are not fetched. System prompts do not become executable instructions |

A teammate can merge a knomi archive into their own local profile, select their checkout and continue. Conversations and project files travel separately, so you can choose which chat, graph or notes to share. Archives are plaintext and contain the selected transcript and any included native attachments.

![Markdown export and history import options in knomi](docs/images/readme-history-en.png)

## Desktop features

- **Optional project binding.** A global **New chat** starts without a project and appears in **Recent chats** after sending. A chat started from a project row preselects its directory. Before sending, hover over the workspace picker and use **×** to detach it. Choosing a different folder from a bound conversation opens a new chat with your unsent draft; the previous conversation stays with its original project.
- **Sidebar project management.** Use **…** on a project row to change its display name for this profile. The composer continues to show the actual directory name. The deletion dialog shows the directory and number of linked chats. Confirmation removes the project and its chats from this profile while keeping source files, project knowledge and memory.
- **Context at a glance.** The default window is **300,000 tokens**. In **Settings → General**, set model steps per turn (default **2,000**) and output tokens per ordinary call (default **20,000**). The ring next to the model selector distinguishes API-reported usage from estimates. The provider determines the actual window and output capabilities.
- **Tool results in long tasks.** The newest tool batch is sent in full when it fits. Earlier batches use bounded receipts, and the agent can retrieve exact ranges from the local conversation. Oversized fresh results can also be paged. [Design and references](docs/tool-context.md)
- **A readable transcript.** Tool calls, intermediate step notes and displayable reasoning supplied by the provider share a bounded, scrollable activity area. It collapses when the final answer is ready and can be reopened.
- **Resizable workbench.** Drag the dividers on either side of the conversation. Use `⌘ +`, `⌘ −` and `⌘ 0` to zoom in, zoom out and reset on macOS. Use `Ctrl` on Windows and Linux. These shortcuts also work while the embedded webpage has focus.
- **Scoped work.** Preview file changes, choose one of three permission modes, attach a Markdown Skill, and select, drop or paste files and images. File tools operate inside the selected workspace and its project library.
- **Web and scheduled work.** Search public sources and read them in a right-hand pane. Scheduled tasks use their saved model and permissions and write to separate result conversations. The desktop process runs the schedule and can catch up once per overdue task on restart.

## Source map

```text
src/main.ts, preload.cts    Electron windows, IPC and native dialogs
src/ui/                    React chat, plugin manager, project graph, browser and settings
src/agent.ts, provider.ts  Agent loop, streaming responses, plugin hooks and tool calls
src/plugin-*.ts            Plugin protocol types, SDK, stdio process client and manager
src/cli.ts                 Headless local CLI for plugin management and turns
src/context.ts, store.ts   Context budgeting, compaction and local history
src/project-scan.ts        Evidence from manifests and module references
src/library.ts             Project files, graph revisions and Markdown notes
plugins/                   Two bundled example plugins (git-inspector, code-guard)
extensions/                The built-in Skill and portable graph example
tests/                     Core regression, plugin isolation and CLI/Agent tests
scripts/, docs/            Build, distribution, design notes and screenshots
```

| Command | Purpose |
| --- | --- |
| `npm test` | Type-check, build (desktop, CLI, SDK, renderer) and run all regression & plugin tests |
| `npm run cli -- <args>` | Run the local plugin & turn CLI |
| `npm run test:desktop` | Run Electron end-to-end checks in temporary profiles on a graphical desktop |
| `npm run package` | Package the current OS and architecture. Targets also accept `win32 x64`, `linux x64` or `darwin arm64` |

The main process owns SQLite, model connections, file tools and scheduling. The renderer accesses them through an isolated preload bridge. Set `KNOMI_HOME` to use a separate data directory for study or testing. The repository includes design notes in Chinese on [architecture and storage](docs/knomi-v1.md), [the project workbench](docs/knomi-v0.2-design.md) and [settings and web tools](docs/knomi-v0.3.md).

Original knomi work is available under the [MIT License](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) for dependencies and reference material.
