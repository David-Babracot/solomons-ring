<div align="center">

<img src="assets/icon-256.png" width="128" height="128" alt="Logo of Solomon's Ring">

# Solomon's Ring

English | [日本語](README.ja.md)

</div>

---

Read the English replies of Claude Code in your own language, inside [Orca](https://orca.dev), translated by a translator that you choose. Claude keeps working in English, so the translation adds no tokens to your conversation.

An Orca plugin for Windows and macOS. License: MIT.

## How it works

- **The relay** sits between Orca and Claude Code. Orca starts it instead of `claude`. It asks Claude to reply in English, sends each finished reply to the translation service, and shows the translation with the English original folded below it. Question cards (AskUserQuestion) are translated too; your answer goes back to Claude in English.
- **The translation service** (the "core") runs on your PC at `127.0.0.1:8790`. It splits Markdown so that code, paths and commands stay unchanged, asks your translator, checks the result, and keeps a cache.
- **Your translator**: any server with the OpenAI chat API (Ollama, LM Studio, llama.cpp, a cloud service), or a llama-server that the plugin starts (for experienced users; tested with PLaMo 3 Translate into Japanese).
- **The document tool** `translate_document` makes a translated copy of a Markdown file (`name.md` → `name.ja.md`) for every agent in Orca, and translates only changed paragraphs on the next run.

If the translator cannot work, nothing breaks: a chat that starts while the service is missing or not set up runs exactly as without the plugin.

## Requirements

- Windows 10 or 11, x64; or macOS on Apple silicon.
- Orca 1.4.290 or newer.
- Claude Code: the native installer or an npm install.
- A translator. For Japanese, there are two ways to use PLaMo:
  - **On your PC**, with a strong NVIDIA GPU: PLaMo 3 Translate, for example the 31B model. The text stays on your PC, and there is no API fee.
  - **Through the PLaMo API**, on a PC without a strong GPU. See Privacy for the plans and the end of the free trial.

  You can also use another cloud service with an OpenAI-compatible API, or a small local model on the CPU.

Tested so far: a Windows PC with an NVIDIA GPU (PLaMo 3 Translate 31B on the PC into Japanese, and Ollama with small models), and a Mac with Apple silicon (the free trial model of the PLaMo API into Japanese). **A Windows PC without an NVIDIA GPU is not tested yet.** The download of the relay from the panel was tried on a Mac and on a Windows test machine of GitHub, **but not yet on a real Windows PC**. Japanese has its own tested rules; other languages use a generic profile.

## Install

In Orca, install the plugin from GitHub: `David-Babracot/solomons-ring`, for example with the Orca command line:

```
orca plugin install David-Babracot/solomons-ring
```

Orca shows what the plugin may do (it runs its own code on your PC, stores an API key in Orca's encrypted secrets, and adds a panel, commands, a status bar item and an MCP server) and asks for your approval.

## Set up

Open the right sidebar (click the status bar item **Solomon's Ring**) and the tab of Solomon's Ring. The panel follows Orca's language.

1. **Translator settings**: choose your language and the translator. **Find local servers** looks for Ollama, LM Studio, llama.cpp and vLLM on their usual ports. For a cloud service, enter its OpenAI-compatible address (with `/v1`) and the model, and store the API key. **Use the PLaMo API** fills in the address and the translation model of Preferred Networks (see Privacy for its plans). Save.
2. **Test the translation** under check 2.
3. **Download the relay** (tab "Status"): a small program (about 1 MB) that Orca starts in place of Claude Code. The plugin downloads it from this repository's GitHub releases only when you press the button, and installs it only when its checksum is the one that the plugin names. A relay that is already installed stays.
4. **Orca's Command setting**: the panel shows the path of the relay (`%LOCALAPPDATA%\solomons-ring\bin\solomons-ring-relay.exe`, on macOS `~/.local/share/solomons-ring/bin/solomons-ring-relay`) with a copy button and the steps in Orca's own words: Settings › Agents › Claude › Command.
5. Start a new chat. The last check on the tab "Status" shows that a chat ran through the relay.

## Use

- **Pause** (panel or command): new replies stay English. A running chat keeps the English instruction until Orca restarts it. Pause is for chats only: `translate_document` still translates.
- **Show or hide the English original** under each translation.
- **The document tool**: switch on the MCP server `solomons-ring` in Orca's settings for MCP servers; then ask an agent to translate a Markdown file with `translate_document`. Claude can translate every file that you ask it for. Other agents can translate the files in the folders that Orca told the plugin about (a new terminal agent, or a folder where a Claude chat runs); for any other file, the panel asks for your permission (tab "Manage", section "Documents"): the refused file appears there, and you can allow its folder, or once a folder above it for all projects in it. You can also stop a running translation there. After an update of the plugin, chats that are already open keep the older version, and a document in such a chat can need this permission: start a new chat. A switch on the Status tab stops Claude from translating reports on its own.
  In a Claude chat, this then happens without a request: Claude writes a report, summary, research result, comparison, plan or memo that you ask for as a Markdown file in English, and makes the translated copy. A long document can take more than a minute; Claude then calls the tool again until the copy is finished. Project files such as `README.md` get no copy. To change this for one document, say so in your request, for example "write it directly in Japanese, no translation". This is an instruction to Claude, so Claude can sometimes decide differently.
- **Tokens** (panel, Manage): what the translator and the translation check used today and in the last 7 and 30 days, by purpose. Numbers only.
- Commands: open the panel, pause, fold, copy diagnostics, restart the service, clear the stored translations.

## Privacy

On macOS, the folder `%LOCALAPPDATA%\solomons-ring` below is `~/.local/share/solomons-ring`, and `%USERPROFILE%` is `~`.

- **On your PC**: the translation service, its cache of translations with their English text (`%LOCALAPPDATA%\solomons-ring\core.sqlite`) and its logs (events and numbers, never conversation text). **Clear the stored translations** removes the cached text from the disk.
- **Your translator** receives the text of Claude's replies and of each document that `translate_document` translates, also when Claude calls the tool without a request from you. A server outside your PC is used only after you agreed in the panel; the service enforces that consent for each server address, never follows redirects, and sends an API key only over https and only to the server that it was stored for.
- **The PLaMo API** (its pages, read on 2027-01-02): the model `plamo-3.0-translate-trial` is free on every plan until January 31, 2027, and its input is not used for training. The model `plamo-3.0-translate` needs the paid Standard plan; its input is not used for training. The Free plan does not offer this model.
- **API keys** stay in Orca's encrypted secrets, never in a file.
- **GitHub** receives a request when you press the button that downloads or updates the relay; it then sees the IP address of your PC. The plugin sends no account and no other data with it.
- **Project dictionaries** (`.solomons-ring/glossary.txt` in a project) are used only for folders listed in `trustedProjects` in the settings, because their lines go into the translator's prompt.
- **Your own dictionary** (`%LOCALAPPDATA%\solomons-ring\glossary.<language>.txt`, for example `glossary.ja.txt`) is used in every chat; put the names of your own tools and projects there, one per line (`MyTool = MyTool` keeps a name unchanged). Its lines also go into the translator's prompt.
- **Diagnostics** (for a bug report: Manage › If something does not work, then "Report a problem on GitHub") hold versions, the known settings without secrets, and recent events; never conversation text, and your user folder is shown as `%USERPROFILE%`.

## Remove

1. In Orca's Command setting, press **Reset** (the panel names it in Orca's words).
2. Remove the plugin in Orca.
3. Only then delete `%LOCALAPPDATA%\solomons-ring`. While Orca still names the relay in it, Claude cannot start.

## Limits

- Windows (x64) and macOS (Apple silicon) only so far.
- In this version, chat translation works in Claude chats (other agents are a goal for later versions); terminals do not use the relay: for a new Claude terminal, the plugin starts Claude directly (Orca's hook `agent.launch.before`), so it gets Orca's MCP servers; a terminal session that Orca resumes still starts through the relay and gets no MCP servers from Orca. To do this, the plugin sees the command line of every agent that Orca starts in a terminal; it changes only Claude's, and only the relay's path in it. The document tool works for every agent.
- The relay reads Claude Code's output format. When Claude Code changes it, replies stay English and the panel shows a warning; look for an update of the plugin.

## Check the relay program

The relay is built by this repository's GitHub Actions workflow `relay-build`, never on a personal PC, and published as a [GitHub release](https://github.com/David-Babracot/solomons-ring/releases). `relay/release.json` names the size and the SHA-256 of the programs. With the GitHub command line you can check that the installed file (or a downloaded one) came from that workflow:

```
gh attestation verify solomons-ring-relay.exe --repo David-Babracot/solomons-ring
```

## License

MIT (`LICENSE`); the parts that are linked into the relay: `relay/THIRD-PARTY.txt`. The plugin includes no translation model. Each model has its own license; for example, PLaMo 3 Translate uses the PLaMo community license, which limits commercial use above a certain revenue.

For developers: `docs/DEVELOPMENT.md`.
