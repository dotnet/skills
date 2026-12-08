import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function fusionClientOptions(token) {
  if (!token) {
    throw new Error("Fusion probe requires the selected COPILOT_GITHUB_TOKEN");
  }
  return { logLevel: "error", gitHubToken: token, useLoggedInUser: false };
}

export async function probeFusion(client, token) {
  const { gitHubToken } = fusionClientOptions(token);
  await client.start();
  const session = await client.createSession({
    gitHubToken,
    model: "auto",
    capi: { autoTier: "hydrafusion" },
    featureFlags: { DYNAMIC_AUTO_TIERS: true, HYDRAFUSION_PLAN_V2: true },
    availableTools: [],
    systemMessage: { mode: "replace", content: "Reply with exactly OK." },
    onPermissionRequest: async () => ({ kind: "denied-no-approval-rule-and-could-not-request-from-user" }),
  });
  const reply = await session.sendAndWait({ prompt: "Reply with exactly OK." }, 45_000);
  const current = await session.rpc.model.getCurrent();
  if (current.modelId !== "auto" || current.autoTier !== "hydrafusion") {
    throw new Error("Fusion probe did not retain model auto with tier hydrafusion");
  }
  if (reply?.data?.content?.trim() !== "OK") {
    throw new Error("Fusion probe did not return OK");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { CopilotClient } = await import("@github/copilot-sdk");
  const client = new CopilotClient(fusionClientOptions(process.env.COPILOT_GITHUB_TOKEN));
  let status = 0;
  try {
    await probeFusion(client, process.env.COPILOT_GITHUB_TOKEN);
    console.log("OK (Fusion High: auto/hydrafusion)");
  } catch (error) {
    console.error(String(error?.message ?? error));
    status = 1;
  } finally {
    await client.stop();
  }
  process.exit(status);
}
