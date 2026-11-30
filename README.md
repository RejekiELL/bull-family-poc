# Bull Family — local PoC harnesses (bug bounty reports)

Proof-of-concept harnesses for three security findings in Bull Family's
published client code (the EVM SDK `bull.mjs`, the Solana SDK
`bull-solana.mjs`, and the local MCP server `bull-mcp.mjs`), submitted
through the Bull Family bug bounty program.

**These PoCs run 100% locally.** Every network surface (the Bull server
API, price feeds, chain RPC) is stubbed inside the harness process, all
keys are fresh throwaway keys with no funds, transaction "sending" is
intercepted and only recorded, and **nothing is ever broadcast**. The
official client files under test are used **unmodified**. Each harness
also includes a control case showing that the equivalent check *does*
fire where the code implements it, so a pass demonstrates the specific
missing check — not a broken harness.

Full captured output for all three harnesses: see
[POC_RESULT.md](POC_RESULT.md).

## The three findings

| Harness | Target | Finding |
| --- | --- | --- |
| `poc/bug1-evm-deal.mjs` | `bull.mjs` (EVM SDK) | `deal("token_price_trigger")` verifies **no conditions at all** — the template has no entry in the shape table and is explicitly exempted from the unknown-template refusal, so a hostile server can substitute the release condition wholesale (e.g. a 60-second timer instead of the agreed token-price trigger) and the SDK signs it. |
| `poc/bug2-mcp-pincreate.mjs` | `bull-mcp.mjs` (local MCP) | `pinCreate()` never compares the decisive condition fields — for `call_gte`/`call_lte` the condition's `data` (calldata) and `value` (threshold) are unchecked — so a hostile server answer that zeroes the threshold and swaps the calldata passes as a sendable transaction. The harness drives the **real, unmodified** `bull-mcp.mjs` over stdio JSON-RPC with `BULL_URL` pointed at a local stub. |
| `poc/bug3-solana-settle.mjs` | `bull-solana.mjs` (Solana SDK) | Settle `approvedPlan` is **not one-shot** — there is no equivalent of the EVM SDK's `APPROVED_USED` guard, so one approved dry-run plan digest can be executed repeatedly (and a dry-run state resumed from multiple copies), opening duplicate funded agreements. |

## Layout

The official client files are **not** included in this repo. Download
them from [bull.family](https://www.bull.family) and place them at the
repo root, next to `poc/`:

```
bull-family-poc/
├── bull.mjs            ← you add this (official EVM SDK)
├── bull-solana.mjs     ← you add this (official Solana SDK)
├── bull-mcp.mjs        ← you add this (official local MCP server)
├── POC_RESULT.md
└── poc/
    ├── bug1-evm-deal.mjs
    ├── bug2-mcp-pincreate.mjs
    ├── bug3-solana-settle.mjs
    └── package.json
```

The harnesses reference the client files by relative path
(`../bull.mjs`, `../bull-solana.mjs`, `../bull-mcp.mjs`), so this layout
must be preserved.

## Setup

Requires Node.js (developed against Node 20+).

```sh
cd poc
npm install            # installs viem@2 into poc/node_modules
cd ..
ln -s poc/node_modules node_modules
```

The symlink matters: `bull.mjs` and `bull-mcp.mjs` at the repo root
import `viem`, and Node resolves it from the repo-root `node_modules`.

## Run

Run each harness from inside the `poc/` directory:

```sh
cd poc
node bug1-evm-deal.mjs
node bug2-mcp-pincreate.mjs
node bug3-solana-settle.mjs
```

Each prints an ATTACK result and a CONTROL result with an explicit
verdict line. Expected outcomes (see `POC_RESULT.md` for verbatim
output):

1. **Bug 1** — `deal()` accepts and proceeds to sign/send a
   `createAgreement` whose only condition is `time_after = now+60s`
   instead of the requested token-price condition; the same
   substitution against `price_trigger` is refused before signing.
2. **Bug 2** — a server answer matching everything `pinCreate()`
   compares (payee, amount, expiry, termsHash, condition kind, target)
   but with the `call_gte` threshold set to 0 and the calldata swapped
   passes unrefused; the same answer with a wrong payee is refused.
3. **Bug 3** — one dry-run `planDigest` executed twice opens two
   distinct funded agreements, and `settle.resume()` on two JSON copies
   of one dry-run state replays as well.
