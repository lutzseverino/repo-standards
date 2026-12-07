import { ProductError } from "./errors.js";
import { dictionary } from "./records.js";

export type Accounts = Record<string, string>;

const roleToken = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const githubLogin = /^[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?(?:\[bot\])?$/;

function loginToken(value: unknown, platform: string): value is string {
  return (
    platform === "github" &&
    typeof value === "string" &&
    githubLogin.test(value) &&
    !/\s/.test(value)
  );
}

function role(value: string) {
  return roleToken.test(value) && !/\s/.test(value);
}

function accountMap(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validAccounts(
  value: unknown,
  platform: string,
): value is Accounts {
  return (
    accountMap(value) &&
    Object.keys(value).length > 0 &&
    Object.entries(value).every(
      ([key, login]) => role(key) && loginToken(login, platform),
    )
  );
}

export function accountFlags(values: string[]): Accounts {
  const patch = dictionary<string>();
  for (const value of values) {
    const equals = value.indexOf("=");
    const key = value.slice(0, equals);
    if (equals < 0 || !role(key))
      throw new ProductError(
        "INVALID_ACCOUNT",
        `Expected --account role=login, got ${JSON.stringify(value)}.`,
      );
    if (Object.hasOwn(patch, key))
      throw new ProductError(
        "INVALID_ACCOUNT",
        `--account repeats role ${key}.`,
      );
    patch[key] = value.slice(equals + 1);
  }
  return patch;
}

export function accountAnswer(value: unknown): Accounts | undefined {
  if (value === undefined || value === null) return undefined;
  if (!accountMap(value))
    throw new ProductError(
      "ANSWERS_FORMAT",
      "Question accounts requires an object mapping roles to strings, or null.",
    );
  for (const [key, login] of Object.entries(value)) {
    if (!role(key) || typeof login !== "string")
      throw new ProductError(
        "ANSWERS_FORMAT",
        `Invalid accounts answer for role ${JSON.stringify(key)}. Use a valid role and a string login or an empty string to delete it.`,
      );
  }
  return value as Accounts;
}

export function mergeAccountPatches(
  flags: Accounts | undefined,
  answer: Accounts | undefined,
): Accounts {
  for (const key of Object.keys(flags ?? {}).sort()) {
    if (answer && Object.hasOwn(answer, key) && flags![key] !== answer[key])
      throw new ProductError(
        "USAGE",
        `--account conflicts with the answers file for role ${key}.`,
      );
  }
  return { ...answer, ...flags };
}

export function applyAccounts(
  recorded: Accounts | undefined,
  patch: Accounts,
  platform: string,
  previous?: Accounts,
): Accounts | undefined {
  const accounts = Object.assign(dictionary<string>(), recorded);
  for (const key of Object.keys(patch).sort()) {
    const login = patch[key];
    if (login === "") {
      // Retrying a preserved adoption can repeat a deletion it already staged.
      if (
        !Object.hasOwn(accounts, key) &&
        accountAt(previous, key) === undefined
      )
        throw new ProductError(
          "UNKNOWN_ACCOUNT_ROLE",
          `Cannot delete undeclared account role ${key}.`,
        );
      delete accounts[key];
    } else {
      if (!loginToken(login, platform))
        throw new ProductError(
          "INVALID_ACCOUNT",
          `Invalid ${platform} login for account role ${key}: ${JSON.stringify(login)}.`,
        );
      accounts[key] = login;
    }
  }
  const keys = Object.keys(accounts).sort();
  return keys.length
    ? Object.fromEntries(keys.map((key) => [key, accounts[key]!]))
    : undefined;
}

export function changedAccountRoles(
  before?: Accounts,
  after?: Accounts,
): string[] {
  const keys = new Set([
    ...Object.keys(before ?? {}),
    ...Object.keys(after ?? {}),
  ]);
  return [...keys]
    .sort()
    .filter((key) => accountAt(before, key) !== accountAt(after, key));
}

export function accountAt(
  accounts: Accounts | undefined,
  key: string,
): string | undefined {
  return accounts && Object.hasOwn(accounts, key) ? accounts[key] : undefined;
}
