# Record adoption accounts in the selection

The owner approved an optional `accounts` map beside check location, with
per-role edits, on 2026-11-26 in [#541](https://github.com/lutzseverino/repo-standards/issues/541).
The adopting repository owns the declarations. Repository Standards owns their
syntax and adoption integrity. Each consumer defines its roles and decides how
to interpret a login. Consumers read `.repo-standards/selection.yaml` at the
repository revision they trust.

Use the existing selection, integrity lock and inspection identity. Apply
repeatable `--account role=login` and the optional `accounts` answers entry
as patches over the recorded map. An empty string deletes an existing role.
Unnamed roles carry forward, including during headless updates. The CLI keeps
login spelling and omits the map when it has no entries. Account changes
require adoption, which verifies the selection and updates its integrity lock.
The terminal does not ask an accounts question.

The lock and affected reports advance under the format compatibility rules.
An earlier CLI refuses the newer lock before it can discard accounts, and the
next compatible major can update the supported previous lock formats. The
optional field in operation and discovery requests follows the additive
input rule. A separate account registry or profile offer would move account
ownership away from the adopting repository's selection.
