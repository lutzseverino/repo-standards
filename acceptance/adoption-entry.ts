// The approved body of `adopt-repository-standards` from #307: one sentence pointing to
// `adopt`, with the user-named source and Repo Canon as the fallback.
export const adoptionEntry = `Run \`npx --yes @lutzseverino/repo-standards adopt <source> --json\` in this repository and follow what it prints, using the standards source the user names as \`<source>\`, otherwise Repo Canon \`https://github.com/lutzseverino/repo-canon\`.`;
export const normalizeText = (text: string) => text.replace(/\s+/g, " ").trim();
