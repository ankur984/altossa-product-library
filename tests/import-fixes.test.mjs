import assert from "node:assert/strict";
import test from "node:test";
import { splitDesignerCredit } from "../lib/designerCredit.ts";
import { steadyFetch } from "../lib/client/steadyFetch.ts";

test("a trailing designer credit leaves the product name", () => {
  assert.deepEqual(splitDesignerCredit("Lina, sedia moderna in legno, design Federica Biasi"), { name: "Lina, sedia moderna in legno", designer: "Federica Biasi" });
  assert.deepEqual(splitDesignerCredit("Siviglia, credenza moderna design Calvi Brambilla"), { name: "Siviglia, credenza moderna", designer: "Calvi Brambilla" });
  for (const name of ["Walnut design Sideboard", "Chair, a modern design classic", "Design Letters Cup"]) {
    assert.deepEqual(splitDesignerCredit(name), { name, designer: null });
  }
});

test("a repeatable request tries again, then explains", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  try {
    globalThis.fetch = async () => { if (++calls < 3) throw new TypeError("Failed to fetch"); return new Response("{}"); };
    assert.equal((await steadyFetch("/x", {}, { pauseMs: 1 })).status, 200);
    assert.equal(calls, 3);
    globalThis.fetch = async () => { throw new TypeError("Failed to fetch"); };
    await assert.rejects(steadyFetch("/x", {}, { pauseMs: 1 }), /Could not reach the server/);
  } finally {
    globalThis.fetch = original;
  }
});
