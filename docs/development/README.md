# Development

This explains how to change, test and release Repo Standards.

`repo-standards.mjs` is the whole program. It has no dependencies and no build,
because it's run straight from the website. `site/` is the website as it's
served, except that publishing adds the program to it.

## Setup and validation

You need Git and Node.js 24 or later.

```sh
npm test
npx prettier@3.9.9 --check .
```

The tests run the program against real Git repositories in temporary folders.
To see the website, run `python3 -m http.server --directory site`.

## Keep it small

Up to version 13 this was 38,000 lines that guided an agent through each
adoption, with a package, an action and a website that needed a build. Sets
turned out to be plain files, so Git does nearly everything now: it fetches the
set, merges edits, shows the changes and undoes them. Before adding something,
check whether Git or the set's own files can do it.

- Never lose an edit silently. Refuse before the first write, or keep the file
  and say so.
- Work with any Git address. Nothing may depend on GitHub or npm.
- The part that moves a repository from version 13 can go once nobody needs it.

## Release

A release makes the program at `https://repo-standards.com/repo-standards.mjs`
the one everybody runs.

1. Tag the commit on `main`, such as `v14.0.0`, and create its GitHub release.
2. Run the Deploy site workflow on `main`.

Merging alone changes nothing for users. Don't publish to npm: the versions
there are the older program, and repositories still on it would take a new one
as their update.
