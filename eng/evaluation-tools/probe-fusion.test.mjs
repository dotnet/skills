import { test } from "node:test";
import assert from "node:assert/strict";
import { probeFusion } from "./probe-fusion.mjs";

function clientFor(current, reply = "OK") {
  return {
    start: async () => {},
    createSession: async (config) => {
      assert.equal(config.model, "auto");
      assert.deepEqual(config.capi, { autoTier: "hydrafusion" });
      assert.equal(config.reasoningEffort, undefined);
      assert.deepEqual(config.availableTools, []);
      assert.equal(config.featureFlags.HYDRAFUSION_PLAN_V2, true);
      return {
        sendAndWait: async () => ({ data: { content: reply } }),
        rpc: { model: { getCurrent: async () => current } },
      };
    },
  };
}

test("Fusion probe requires the confirmed High route and a completed reply", async () => {
  await probeFusion(clientFor({ modelId: "auto", autoTier: "hydrafusion" }));
  await assert.rejects(probeFusion(clientFor({ modelId: "auto" })), /did not retain/);
  await assert.rejects(probeFusion(clientFor({ modelId: "auto", autoTier: "hydrafusion" }, "")), /did not return OK/);
});
