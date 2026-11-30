# Bull Family — Local PoC Results (3 Major candidates)

All harnesses run **100% locally**: every network surface (server API, price
feeds, RPC) is stubbed inside the process, all keys are fresh throwaway keys
with no funds, transaction "sending" is intercepted and only recorded, and
nothing is ever broadcast. The three files under test (`bull.mjs`,
`bull-solana.mjs`, `bull-mcp.mjs`) are **unmodified**.

Setup (once): `cd ~/workspace/bull/poc && npm install` (installs `viem@2`), and
`~/workspace/bull/node_modules` is a symlink to `~/workspace/bull/poc/node_modules`
so the unmodified `bull.mjs` / `bull-mcp.mjs` resolve their `viem` import.

**Result: all three Majors reproduce.** Each harness includes a control showing
the equivalent check *does* fire where the code implements it, so the passes are
the specific missing checks, not broken harnesses.

---

## Bug 1 — EVM SDK: `deal("token_price_trigger")` verifies NO conditions (Lane A Major)

- **Harness:** `~/workspace/bull/poc/bug1-evm-deal.mjs`
- **Run:** `node bug1-evm-deal.mjs`
- **Method:** `globalThis.fetch` stubbed (templates endpoint + Coinbase/Kraken
  spot feeds, both agreeing at $3000 so the SDK's own fee cap computes
  normally); viem wallet/public clients replaced by plain stubs —
  `sendTransaction` records instead of sending, `waitForTransactionReceipt`
  returns a crafted successful receipt with an `AgreementCreated` log. The
  stubbed server returns an approve + createAgreement pair that matches the
  request on payee, asset (USDG), amount (500), expiry (72h) and termsHash —
  everything `check()` *does* compare — but whose only condition is
  `time_after = now+60s` instead of the requested token price condition.

### Verbatim output

```
=== ATTACK: deal('token_price_trigger', token price BELOW $1.00) ===
Caller asked for: release only if the price of 0x4444444444444444444444444444444444444444 drops below 1.00 USD.
Stubbed server returns a createAgreement whose ONLY condition is time_after = now+60s
(funds auto-release in one minute, no price condition at all).

RESULT: deal() ACCEPTED the substituted agreement and returned agreement id: 7
Transactions the SDK signed/sent (recorded by the stub): 2
Decoded condition(s) of the createAgreement the SDK was willing to sign:
  kind=0 (time_after) target=0x0000000000000000000000000000000000000000 data=0x value=1796078760  <- time_after 60s from now, NOT a price condition
VERDICT: BUG CONFIRMED — no condition check ran for token_price_trigger.

=== CONTROL: deal('price_trigger', threshold >= 2000) with server-substituted value=1 ===
RESULT: deal() REFUSED as designed: Bull SDK safety check failed: the price condition has another data or threshold than you asked for.
Transactions sent: 0 (0 = refused before anything was signed)
VERDICT: the same substitution IS caught for a template that has a shape entry —
the hole is specific to token_price_trigger (no shape + explicit exemption).
```

(stderr additionally shows the SDK's own warning that a non-default baseUrl is
in use — expected, since the harness points it at the stub.)

### What it proves

`deal()` accepted and proceeded to sign/send a createAgreement whose release
condition was substituted wholesale (a 60-second timer instead of "token price
below $1.00"), because the shape table has no `token_price_trigger` entry and
L1120 exempts it from the unknown-template refusal, so the entire `if (shape)`
verification block is skipped. The control shows the identical substitution
against `price_trigger` is refused before anything is signed — the missing
verification is specific to this template. Against the real server (or a
compromised/MITM'd one), a payer asking for a price-gated release would fund an
agreement that pays out on a timer.

---

## Bug 2 — Local MCP: `pinCreate()` never compares decisive condition fields (Lane C Major)

- **Harness:** `~/workspace/bull/poc/bug2-mcp-pincreate.mjs`
- **Run:** `node bug2-mcp-pincreate.mjs`
- **Method (harness boundary, stated plainly):** the **real, unmodified**
  `bull-mcp.mjs` is spawned as a subprocess and driven over stdio JSON-RPC
  (`initialize`, then `tools/call bull_agreement_create`). Its network
  surfaces are pointed at local stubs through the server's own env vars:
  `BULL_URL=http://127.0.0.1:<port>` (a stub HTTP server answering
  `POST /api/mcp`) and `BULL_AGENT_KEY=<throwaway>`. Asset `usdg` is used so
  `pinCreate` needs no chain read. Nothing is sent anywhere: `pinCreate` runs
  on the server's answer *before* any transaction is shown, and the harness
  never invokes a sending tool. The crafted answer matches the request on
  everything `pinCreate` compares (asset, payee, amount, expiry, termsHash,
  condition count, condition kind 7 = call_gte, condition target) but
  substitutes the condition's decisive fields: `value` 1,000,000 → **0** and
  `data` (the `reserve()` selector) → **`balanceOf(attacker)`** — a check that
  is trivially true for anyone, forever.

### Verbatim output

```
=== ATTACK: bull_agreement_create, caller asks call_gte (reserve() >= 1,000,000) ===
Caller condition: target=0x3333333333333333333333333333333333333333 data=0xcd8e8bfd value=1000000
Server substitutes: data=0x70a08231000000000000000000000000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa (balanceOf(attacker)) value=0 — trivially true.

RESULT: pinCreate PASSED the answer through — the tool result hands back the substituted transaction:
  agreementId: srv-1
  step tx to: 0x68ea365b103f98392b1e5be9f38d4ad47b5178ed
  step tx data starts: 0x8952f92500000000000000000000000000000000… (createAgreement carrying value=0 / balanceOf(attacker))
  REFUSED_BY_BULL_MCP present: NO
VERDICT: BUG CONFIRMED — pinCreate compared kind+target only; the decisive data/value were never checked.

=== CONTROL: identical answer but payee replaced by 0x9999999999999999999999999999999999999999 ===
RESULT: pinCreate REFUSED the answer:
  reason: the agreement transaction has another payee than you asked for.
VERDICT: the harness exercises the REAL checks — a wrong payee is refused,
so the attack's pass is the missing data/value comparison, not a broken harness.

[MCP stderr] Bull MCP WARNING: BULL_URL points to http://127.0.0.1:35671, not https://www.bull.family. Only continue if you run this server yourself.
Bull MCP ready for 0x1563915e194D8CfBA1943570603F7606A3115508
```

### What it proves

The MCP's hostile-server check — the control that is supposed to guarantee
"the transaction matches what YOU asked for" before an agent acts on it —
passes a createAgreement whose `call_gte` condition was replaced by a
trivially-true one, because the condition loop compares only `kind` and
`target` for `call_gte`/`call_lte` and never the `data` (calldata) or `value`
(threshold) that decide the check. The control (wrong payee → refused with the
exact expected message) proves the real `pinCreate` code path ran end-to-end.
An agent following this tool result would create/fund an agreement that
releases on `balanceOf(attacker) >= 0` instead of the negotiated condition.
The same omission pattern covers `token_balance_gte` (holder/min unchecked)
and `unless`/`veto` (window unchecked) per Lane C; this PoC demonstrates the
`call_gte` instance concretely.

---

## Bug 3 — Solana SDK: settle `approvedPlan` is not one-shot (Lane B Major)

- **Harness:** `~/workspace/bull/poc/bug3-solana-settle.mjs`
- **Run:** `node bug3-solana-settle.mjs`
- **Method:** the SDK's injectable `fetch` is stubbed for the two endpoints
  the flow uses (`POST /api/v1/settle-plan` returns a deterministic plan;
  `POST /api/v1/agreements` returns a create transaction with a **fresh nonce
  per call**, as a real server issues). The returned transactions are built
  with the SDK's **own exported builder** (`buildAgreementCreateTx`) and
  fee-signed by a throwaway fee signer matching the client's pins, so every
  client-side verification genuinely passes (`verifySteps`, quote-signature
  check, treasury pin, condition match, agreement-id ownership). The wallet
  is `solWallet(throwawaySigner, recordingSendTransaction)` — sends are
  recorded, fake signatures returned, nothing broadcast. Devnet pins.

### Verbatim output

```
=== STEP 1: dry-run settle (policy.requireDryRun) ===
planDigest (the operator's one approval): 9339f12eb2634b2a4e39ee96e6f68272a9f76db89825a05e91c4830a5009d731
sends so far: 0 

=== STEP 2: execute settle(approvedPlan) — first (legitimate) use ===
execution #1 opened agreement: J2xccRtuG43drESLYznHhLhQkLTdfepcKYbiQ9BsJVaf:1 | sends so far: 1 

=== STEP 3: execute settle(approvedPlan) AGAIN with the SAME digest and inputs ===
execution #2 opened agreement: J2xccRtuG43drESLYznHhLhQkLTdfepcKYbiQ9BsJVaf:2 | sends so far: 2

VERDICT: BUG CONFIRMED — one approvedPlan digest executed TWICE.
Two DISTINCT agreements (J2xccRtuG43drESLYznHhLhQkLTdfepcKYbiQ9BsJVaf:1 and J2xccRtuG43drESLYznHhLhQkLTdfepcKYbiQ9BsJVaf:2) were opened and funded
from a single operator approval: the digest is never burned. On the EVM SDK the
second call dies with approval_already_used (APPROVED_USED, bull.mjs L502/L1712).
Recorded sends: 2 (each is a create_agreement transaction for 5 USDC)

=== BONUS: settle.resume() on two copies of the same dry-run state ===
resume copy A opened: J2xccRtuG43drESLYznHhLhQkLTdfepcKYbiQ9BsJVaf:3 | resume copy B opened: J2xccRtuG43drESLYznHhLhQkLTdfepcKYbiQ9BsJVaf:4 | sends: 2
VERDICT: the resume path replays too — #settleResume mutates only the passed copy,
so a second copy of the same snapshot executes the same approval again.
```

### What it proves

One operator approval (`planDigest` from a `requireDryRun` dry run) executed
`settle()` **twice**, opening and funding two distinct 5-USDC agreements
(`…:1` and `…:2`) — the digest is checked but never consumed. The EVM twin
burns digests in an `APPROVED_USED` set and refuses the second use with
`approval_already_used`; `bull-solana.mjs` has no equivalent anywhere. The
bonus run shows the same replay through `settle.resume()`: two JSON copies of
one dry-run state snapshot each execute the approval (`…:3`, `…:4`), because
`#settleResume` flips `executable` only on the passed object. Any agent
framework that retries, duplicates, or replays an approved settle call (or an
attacker who obtains the digest + state) spends the operator's funds again —
the exact failure the EVM one-shot guard exists to prevent.
