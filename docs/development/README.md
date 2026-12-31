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

The version lives in `package.json`. A site-only fix needs a patch release.
Pushing the annotated `vX.Y.Z` tag tests and deploys the site with the program,
then publishes the matching `CHANGELOG.md` section on GitHub Releases.
Check that [the served file](https://repo-standards.com/repo-standards.mjs)
matches `repo-standards.mjs` at the tag.

Keep the package private. Never publish to npm because repositories on version
13 would try to update to 14.
