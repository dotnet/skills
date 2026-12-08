export function installFusionAuthentication(Client, readToken = () => process.env.GITHUB_TOKEN) {
  const createSession = Client.prototype.createSession;
  Client.prototype.createSession = function (config, ...args) {
    if (config?.model === "auto" && config.capi?.autoTier === "hydrafusion") {
      if (config.gitHubToken === undefined && config.gitHubTokenProvider === undefined) {
        const token = readToken();
        if (!token) {
          throw new Error("Fusion evaluation requires the selected GITHUB_TOKEN for session authentication");
        }
        config = { ...config, gitHubToken: token };
      }
    }
    return createSession.call(this, config, ...args);
  };
}
