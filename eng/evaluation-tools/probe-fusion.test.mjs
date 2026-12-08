import { test } from "node:test";
import assert from "node:assert/strict";
import { fusionClientOptions, probeFusion } from "./probe-fusion.mjs";

test("Fusion probe passes only the selected token and disables stored-account fallback", () => {
  assert.deepEqual(fusionClientOptions("fixture-token"), {
    logLevel: "error", gitHubToken: "fixture-token", useLoggedInUser: false,
  });
  assert.throws(() => fusionClientOptions(""), /requires the selected/);
});

function clientFor(current, reply = "OK") {
  return {
    start: async () => {},
    createSession: async (config) => {
      assert.equal(config.gitHubToken, "fixture-token");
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
  await probeFusion(clientFor({ modelId: "auto", autoTier: "hydrafusion" }), "fixture-token");
  await assert.rejects(probeFusion(clientFor({ modelId: "auto" }), "fixture-token"), /did not retain/);
  await assert.rejects(probeFusion(clientFor({ modelId: "auto", autoTier: "hydrafusion" }, ""), "fixture-token"), /did not return OK/);
});
