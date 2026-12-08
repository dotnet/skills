import { test } from "node:test";
import assert from "node:assert/strict";
import { installFusionAuthentication } from "./fusion-auth.mjs";

test("Fusion gets session authentication without changing fixed models or supplied identities", () => {
  class Client {
    createSession(config) { return config; }
  }
  installFusionAuthentication(Client, () => "selected-token");
  const client = new Client();
  const fusion = { model: "auto", capi: { autoTier: "hydrafusion" } };
  assert.deepEqual(client.createSession(fusion), { ...fusion, gitHubToken: "selected-token" });
  assert.equal(fusion.gitHubToken, undefined);
  for (const config of [
    { model: "gpt-6.1-terra" },
    { model: "auto", capi: { autoTier: "intelligence" } },
    { ...fusion, gitHubToken: "explicit-token" },
    { ...fusion, gitHubTokenProvider: () => "explicit-provider-token" },
  ]) {
    assert.equal(client.createSession(config), config);
  }
});

test("Fusion without session credentials fails instead of using a stored account", () => {
  class Client {
    createSession() { assert.fail("must not start an unauthenticated Fusion session"); }
  }
  installFusionAuthentication(Client, () => undefined);
  assert.throws(() => new Client().createSession({
    model: "auto", capi: { autoTier: "hydrafusion" },
  }), /requires the selected GITHUB_TOKEN/);
});
