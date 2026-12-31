<div align="center">
  <img src="site/favicon.svg" width="96" height="96" alt="">
  <h1>Repo Standards</h1>
  <p>Write your setup down once. Keep every repository on it.</p>
</div>

The files you want the same in every repository, such as agent instructions,
skills, templates and workflows, live in one Git repository called a set. One
command puts them into a project, and the same command updates them without
losing your edits.
[Repo Canon](https://github.com/lutzseverino/repo-canon) is a ready-made set.

## Installation

There is nothing to install. You need Git and Node.js 24 or later, on macOS or
Linux. In your repository, with everything committed:

```sh
curl -fsSL https://repo-standards.com/repo-standards.mjs | node - update https://github.com/lutzseverino/repo-canon
```

The address can be any Git repository you can fetch, private ones included, or
a local folder that is one. The program is
[one file](repo-standards.mjs), so you can also read it first and run your own
copy: `node repo-standards.mjs update <address>`.

## Usage

```sh
curl -fsSL https://repo-standards.com/repo-standards.mjs | node - update
curl -fsSL https://repo-standards.com/repo-standards.mjs | node - status
```

`update` brings in the newest release. It commits nothing, so review it with
`git status` and `git diff`. `status` shows the installed version, the files
you changed and the newest release.

- `--version v1.2.0` takes that tag, branch or full commit instead.
- `--profile library` takes another of the set's profiles. Updates remember it.

What an update does with a file you changed:

| Here             | In the set     | Result                                                            |
| ---------------- | -------------- | ----------------------------------------------------------------- |
| Edited           | Unchanged      | Your file stays.                                                  |
| Edited           | Changed        | Merged. If both changed the same lines, you get conflict markers. |
| Edited           | Removed        | Your file stays.                                                  |
| Deleted          | Changed or not | It stays deleted.                                                 |
| Not from the set | Added          | Both texts, with conflict markers where they differ.              |

It lists every file that needs a look and then exits with 2. Images, links and
other things Git can't merge stay as you have them. Commit
`.repo-standards.json`, which records what is installed.

### Moving from version 13 or earlier

Run the same `update`. It reads the old records, updates your files, removes
the old directory and lists any files that still mention it. The set needs a
release with a `standards.json`.
[Version 13](https://github.com/lutzseverino/repo-standards/tree/v13.0.0) keeps
working for repositories that stay on it.

## Publish a set

Put a `standards.json` at the root of a Git repository, next to the files:

```json
{
  "profiles": {
    "standard": {
      "files": [
        "AGENTS.md",
        ".github/workflows",
        "templates/ci.yml -> .gitlab-ci.yml"
      ]
    },
    "library": {
      "extends": "standard",
      "files": ["docs/releasing.md"]
    }
  },
  "notes": "Run npm run format after updating."
}
```

- `files` lists files and whole folders. `a -> b` installs `a` under the path
  `b`. Links and executable files stay what they are.
- The first profile is the one people get unless they name another. A profile
  that `extends` another adds to it, and its file wins when both have one.
- `notes` is optional and printed after every update.

A release is a tag such as `v1.2.0`. To try a set before releasing it, run
`update` with its folder and `--version` with a branch.

## Documentation

[Documentation](docs/README.md)

## Contributing

[Contribution guidelines](CONTRIBUTING.md)

## License

[MIT License](LICENSE)
