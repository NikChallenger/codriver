# CoDriver

Chat with your Obsidian vault without leaving Obsidian.

CoDriver puts your preferred language models in the right sidebar. Create, improve, and organize notes without giving up control over changes.

## What you can do

- Create notes, append content, update text and properties, move files, and send notes to trash.
- Review note patches as a unified diff or side-by-side comparison, then accept, reject, or roll back an applied patch.
- Create and edit Canvas diagrams through reviewed text changes with mandatory JSON Canvas validation.
- Use your ChatGPT subscription, or connect an OpenAI-compatible provider, Gemini, or Anthropic. Switch models from the chat composer.
- Connect external MCP tools and add skills to extend the assistant with reusable instructions and access to your workflows.
- See every vault tool call and control automatic execution per tool.
- Works on desktop and mobile; desktop-only features are marked below.

## Add your first provider

Open **Settings > CoDriver Settings > Providers** and click **Add model** under **LLM providers**.

### Use your ChatGPT subscription

Choose **ChatGPT Subscription** and click **Sign in with ChatGPT**. Finish signing in in your browser and allow CoDriver to use your plan. Then choose a model, start a new chat, and select that model in the sidebar.

This option requires an eligible plan, Obsidian Desktop 1.11.5 or later, and protected secret storage. Requests count toward your ChatGPT plan's usage limits. To switch between a subscription and an API-key provider, start a new chat.

Want to ask about a recent release or check current documentation? Turn on **Internet access** in the ChatGPT account settings. It starts off for each account. If an answer cites web pages, open **Sources** to see them.

### Connect with an API key

1. Pick **Gemini**, **Anthropic**, or an OpenAI-compatible preset. Choose **Custom OpenAI** to use an OpenAI API key or enter your own endpoint. For Alibaba Cloud, enter the regional workspace URL from its console.
2. Enter the API key if the provider requires one. CoDriver saves keys in Obsidian secret storage.
3. Click **Load models** for an OpenAI-compatible provider or **Test connection** for Gemini or Anthropic. Choose a default model and save.

Presets fill in the endpoint for you. If your model is missing and **Model ID** is available, enter it yourself and send a test message to check that it works. Saved OpenAI-compatible profiles reopen with an editable endpoint.

For Gemini, choose Google Search or Custom tools mode. Google Search mode does not expose MCP tools to the model.

## Features

### Review and edit notes

Search, read, create, and organize notes with built-in vault tools. Review text and property patches in a unified diff or side-by-side comparison. Writes require your approval unless you enable **Auto** for that exact tool.

![CoDriver's chat sidebar with web searches, vault tool calls, and an applied note patch](docs/assets/chat-sidebar.png)

*Web searches, vault tool calls, and a note patch in the same conversation. You can roll back an applied patch while its review is still active and the note has stayed unchanged.*

### Support for external MCP tools

Connect HTTP servers or stdio servers (desktop only, with Node subprocess support). HTTP supports Bearer tokens, OAuth 2 (desktop only), Custom headers, and no authentication. Authentication secrets are stored in Obsidian Keychain (1.11.4+; OAuth 2 requires 1.11.5+). Each external tool has separate **Enabled** and **Auto** controls for availability and execution without per-call approval.

The experimental **Direct API call** tool (`codriver_api_call`) also supports selected Obsidian and installed-plugin APIs. Enable the desired target and configure access and automatic execution individually for each plugin; plugin Auto consent is tied to its installed version. Plugin methods are trusted execution, not sandboxed, and their effects are outside CoDriver's built-in note-patch review guarantees.

Stdio **Command** and **Environment** values are ordinary plugin settings, not Keychain entries; avoid putting credentials there.

### Skills and commands

Skills provide reusable instructions and local reference material. Their `SKILL.md` frontmatter supports `name` and `description`; `invocation` (`manual`, `model` by default, or `always`); `compatibility` (`mobile` or `desktop`, with both allowed when omitted); `license`; custom `metadata`; and `requires.mcp` for configured server/tool dependencies. Use `{{metadata.<key>}}` to insert one explicitly referenced custom metadata value. Requirements do not grant tool permissions.

Markdown links, wikilinks, and embeds can include supporting text files from the skill's folder and subfolders. References are local and non-recursive; skills do not fetch remote files or execute scripts. Removing a model-invoked skill excludes it from that session until manually re-added; always-on skills stay attached.

Commands are prompt templates: `{}` inserts your input, and `{activeNote}` inserts a reference to the selected active-note path, not its contents. **CoDriver: Run command** opens a command input window; **CoDriver: Run command instantly** starts a selected command that does not require text input. Trigger these Obsidian commands from the command palette or plugins such as QuickAdd, Templater, and Meta Bind to speed up interactions with the assistant.

### Work with attachments and audio

Use **Add context > File** or drop a file into the composer, including when you use ChatGPT Subscription. After you send the message, its filenames appear underneath it. Supported types include text and code files (such as Markdown, TXT, CSV, JSON, and YAML), DOCX, images (PNG, JPEG, GIF, WebP, BMP, and SVG), and PDF. PDF text is extracted using [unpdf](https://github.com/unjs/unpdf). Image support also depends on the selected model.
On desktop, transcribe audio files in `.m4a`, `.mp3`, `.wav`, `.webm`, `.ogg`, and `.flac` formats using the configured audio-transcription provider and model.

**Voice input** is desktop-only and has its own provider/model selection, independent of audio-file transcription. Record, stop, review the transcribed text, and send it when ready.

### Active-note context

Include the current Markdown or Canvas path without automatically sending its contents. Disable automatic selection in Settings or choose a path manually through **Add context -> Active note**.

### Canvas and Bases

Ask `obsidian-canvas` to lay out a diagram or revise an existing board. You can review the proposed patch before applying it. CoDriver checks the Canvas structure and file references before saving.

Use `obsidian-bases` to draft YAML for a Base, write a filter or formula, or review a configuration you paste into chat. Try the draft in Obsidian's Bases plugin and save it there.

Both skills are listed under **Settings > CoDriver Settings > Skills & Commands**. You can edit your local copy or restore the default instructions there.

## Safety and privacy

- Active-note content is never injected automatically.
- Sensitive credentials, including provider API keys and HTTP MCP authentication secrets, are stored in Obsidian Keychain.
- Deleting a provider or MCP server also offers to delete its associated secret.
- Proposed edits are revalidated before application or rollback.
- Configure **Max tools**, **Max calls**, **Output chars**, and **Maximum context size** to review oversized tool catalogs, automatic call chains, large results, and the combined request context before continuing.
- **Request info** shows the sent-context breakdown, estimated context tokens, provider-call count, and input/output token usage, with reasoning and cache figures when reported. Use it alongside context limits to monitor token consumption; estimates and incomplete usage are marked.
- **Session history** stays on your device without saving attachment contents, transcripts, or tool results in it.
- **Errors only** and **Standard** diagnostics exclude note content, prompts, provider responses, tool data, transcripts, and secrets.
- Detailed logs exclude reasoning/thinking, prompts, internal provider context, raw attachments/audio and transcription-tool transcripts. An assistant answer or ordinary tool result may still quote sensitive source material.
- Detailed logging requires confirmation each time it is enabled and stays off after restart. The file is refreshed when logging starts in a new CoDriver launch and rotates without archives at 1024 KiB.

Your selected provider still receives the context required for the current request. Review that provider's privacy and retention terms before sending sensitive material.

## Installation

### From Community plugins

1. Open **Settings -> Community plugins** and turn off **Restricted mode** if prompted.
2. Click **Browse** and search for **CoDriver**.
3. Open **CoDriver**, click **Install**, then **Enable**.

### Manual installation

1. Open the [latest CoDriver release](https://github.com/NikChallenger/codriver/releases/latest).
2. Download [`main.js`](https://github.com/NikChallenger/codriver/releases/latest/download/main.js), [`manifest.json`](https://github.com/NikChallenger/codriver/releases/latest/download/manifest.json), and [`styles.css`](https://github.com/NikChallenger/codriver/releases/latest/download/styles.css).
3. Copy them into `.obsidian/plugins/codriver/` inside your vault.
4. Open **Settings -> Community plugins**, turn off **Restricted mode**, and enable **CoDriver**.

To update CoDriver, download the latest versions of the same three files, replace the installed copies, and reload Obsidian.

## Requirements

- Obsidian `1.5.0` or newer.
- For ChatGPT Subscription, use an eligible plan and Obsidian Desktop `1.11.5` or newer with protected secret storage.
- For other connections, use an OpenAI-compatible provider or local server, Gemini, or Anthropic, with an API key where required.
- Desktop Obsidian with Node subprocess support for stdio MCP servers.

CoDriver works inside Obsidian. It is not a background automation agent or a CLI coding tool.

> [!WARNING]
> CoDriver is still evolving. For peace of mind, try it in a test vault first and keep regular backups of important notes.

## Support
To leave feedback, request a feature, or report a problem, click [here](https://tally.so/r/yXZZBx).

## License

CoDriver is available under the [MIT License](LICENSE). See [Third-Party Notices](THIRD_PARTY_NOTICES.md) for vendored dependencies and their licenses.
