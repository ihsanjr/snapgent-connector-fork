# My files: the AI works on your files with no editor open

The target **My files** lets the AI in the chat find, read and change files anywhere on this
computer. No editor, no workspace and no open folder is needed. Only the bridge has to run.

Next to the file tools it has `run_command` for running a shell command in a folder. A command
always waits for your approval in the popup, has a time limit (30 seconds unless the AI asks for
less or more, up to 120) and its output is cut after 40,000 characters. There is no separate Git
tool. A command may work in the Sub-In Connect folder (for example `git status` there), but the
file tools still never change that folder, and system or protected folders cannot be its working
folder.

## Switch it on

1. Run the launcher again (`start.bat`, `MacOS_Start.command` or `Linux_Start.sh`). It adds the
   target to `config.json`. Reload the extension once after an update.
2. Open the popup. If it asks for pairing, press **Auto pair**. Without it nothing can ask you for
   an approval, and every command that needs one is refused.
3. Choose **My files** in the target menu of the bar, press **Start** and say what you want.

## What happens at once, what asks, what never happens

| | What |
|---|---|
| **At once** | List folders, search names and text, read files, create files and folders, edit a part of a file, move, rename, copy, undo |
| **Asks you first** | Run a shell command with `run_command`. Delete anything. Replace everything in an existing file, also with an edit that leaves less than a tenth of it. Read, copy, move or change a file that holds secrets: `.env`, SSH and other keys, password stores, browser logins, wallets, names like `password.txt`. Anything in the data folders of programs: `AppData`, `~/Library`, and folders in your home folder whose name starts with a dot, like `~/.config` or `~/.codex`. Change a file that runs by itself: inside of `.git` and `.vscode`, `package.json`, shell and PowerShell start files, settings of AI agents, folders on `PATH` |
| **Never** | Change Windows, `Program Files`, `ProgramData` or the system folders of macOS and Linux; they can be read. Change a file that Windows marks as a system file. Touch `~/.snapgent`, which holds the keys and the undo copies. Change the folder of Sub-In Connect or read its `config.json`. Open a network path (`\\server\share`). Delete or move a whole drive, your home folder, or a folder that holds one of these places |

Approvals wait in the popup, in the side panel or in the VS Code companion, never in the web page.
A link or a junction counts as the place it leads to, and the stricter of the two answers counts.
Deleting a link removes the link and leaves what it leads to.

The names of files are not secret: a list or a search by name can show a name that stands in `AppData`
or a file called `.env`. The content of such a file still asks. A search for text goes past files with
secrets and says how many it skipped.

A search does not go through links and junctions to other places. When it meets one, like a `Videos` folder
that was moved to another drive, the answer names it, so the AI can search there next.

**What the AI reads goes to the company behind the chat.** That holds for every target. Keep it in
mind before you point it at private folders.

**Turbo approves everything,** files with secrets and deletions included. **Auto-accept edits**
replaces whole files without asking; deletions and secrets still ask.

### Places nobody may touch

Write full paths into `~/.snapgent/protected-paths.txt`, one on each line. `#` starts a comment.

```
# never for the AI
C:\Users\name\Documents\Taxes
D:\Backup
```

Nothing can list, read or change what stands there, also not after an approval. A change of the list
counts within ten seconds.

## Undo

Every change is written down before it happens, and what it replaces is kept for 30 days:

- **In the popup:** the card **File changes** on the Home tab shows what happened, newest first, each
  with **Undo**. **Empty** removes all undo copies after a second question.
- **In the chat:** ask the AI to undo it. It has `list_changes` and `undo_change`.

Undo gives the file back byte for byte. It refuses when the file was changed again
after that, so it never throws away newer work. An undo can be undone too.

The copies stand in `~/.snapgent/file-history`. What is deleted on another drive is kept on that
drive, in `.snapgent-history`, so that a large folder does not have to be copied.

**Deleting frees no space at once.** The space comes back after 30 days, or when you press **Empty**.

## How a file stays whole

- A change keeps line endings, the encoding, a byte order mark and the last line of the file.
  A file in an old Windows encoding stays in it. When the new text does not fit into that encoding,
  the change is refused instead of losing letters.
- The new content is written beside the file and takes its place in one step. A crash or a full disk
  leaves the old file.
- `write_file` on an existing file needs the version that `read_file` showed. When the file was
  changed in between, nothing is written.
- Part of a file, or a file whose secrets were masked on the way out, can never be written back over
  the whole file by accident.

## Limits

| | |
|---|---|
| One answer | 500 lines or 100,000 characters of a file, 300 entries of a folder; the AI asks for the next part |
| Text files | up to 20 MB; other files can be moved, copied and deleted, not read as text |
| Text search | 30 seconds and 200 hits at a time, files over 5 MB are skipped; the answer says what it did not reach |
| Copy, or move to another drive | stops after about 45 seconds and removes what it had copied |

## Tools

`list_places`, `list_dir`, `list_tree`, `find_files`, `search_files`, `read_file`, `read_files`,
`get_file_info`, `create_file`, `edit_file`, `apply_patch`, `write_file`, `create_directory`,
`move_file`, `copy_file`, `delete_file`, `list_changes`, `undo_change`.

## For maintainers

| File | What it does |
|---|---|
| `files_mcp.py` | the MCP server (stdio, no dependencies) |
| `files_policy.py` | the only judge of a path: yes, ask, never |
| `files_history.py` | the undo journal |
| `files_walk.py` | walks folders without going through links |
| `text_files.py` | reads and writes text byte-exact; the editor targets use it too |

The bridge asks the server first (`snapgent/judge`), gets the user's OK for the paths it names, and
passes that OK along with the call (`_meta["snapgent/approved"]`). The server judges again when the
call runs, so a path that changed in between is refused. Arguments from the chat can never reach
`_meta`. A server of your own that is called `files` keeps its place and gets the usual approval
rules.
