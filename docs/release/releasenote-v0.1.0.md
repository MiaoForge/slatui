This first release of **slatui** brings a task board and a conference deadline tracker to
your terminal. The `slt` CLI and interactive views share one local SQLite database. You can
start using both offline, without an account or an AI model.

## Plan a submission

- **Organize your work.** Press `1` for the Board and `g` to group tasks by area or status.
  Press `2` to open the Tree and explore projects, stages and tasks.
- **Track deadlines.** Run `slt sync` to update the conference catalog from CCF-DDL. Open
  Radar with `3` to watch editions, review date changes and lock milestones you want to keep.
- **Review AI suggestions.** With a model configured, use `slt ask` for read-only questions
  or `slt do "Plan my ISSTA 2027 submission" --mode confirm` to preview a plan. When slatui
  finds a deadline, you can check its source and compare local and conference times. Save
  the plan to the Inbox (`4`) to review it later. Private requests require a profile marked
  `trust = "private"` and never fall back to a cloud profile.
- **Edit cards as YAML.** Export a card and its checklist with `slt card export`. After
  editing, run `slt card check` before `slt card apply`. If someone changed the card in
  SQLite in the meantime, both your file and the database stay intact.

## Try it on Linux x64 (glibc)

Download and verify the archive in an empty directory. The binary includes the Bun runtime.

```bash
url=https://github.com/MiaoForge/slatui/releases/download/v0.1.0
curl -fLO "$url/slt-v0.1.0-linux-x64.tar.gz" &&
  curl -fLO "$url/SHA256SUMS.txt" &&
  sha256sum -c SHA256SUMS.txt &&
  tar -xzf slt-v0.1.0-linux-x64.tar.gz
```

Create a task due in three days, then open the Board.

```bash
./slt doctor
./slt add 'Draft the introduction due:3d'
./slt
```

Press `a` to add another task, `F1` for shortcuts or `q` to quit. To install `slt` for your
user account, run `install -Dm755 ./slt "$HOME/.local/bin/slt"` and add `~/.local/bin` to
your `PATH`.

## Windows x64

[Build `slt.exe` from source with Bun 1.4.5](https://github.com/MiaoForge/slatui/blob/v0.1.0/README.md#windows-x64).

[English guide](https://github.com/MiaoForge/slatui/blob/v0.1.0/README.md) ·
[简体中文指南](https://github.com/MiaoForge/slatui/blob/v0.1.0/README-zh.md)
