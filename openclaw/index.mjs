// @ts-check
/**
 * OpenClaw loads this file (package.json "openclaw.extensions"). It needs no dependency: OpenClaw
 * passes its plugin API to `register`. Settings come from `plugins.entries.saymesh-plugin.config`
 * (openclaw.plugin.json `configSchema`), never a credential.
 */
import { pluginId, register } from "./plugin.mjs";

/** @type {import("./host.js").PluginEntry} */
const entry = {
  id: pluginId,
  name: "SayMesh",
  description:
    "Your agents' SayMesh messages, without polling: the plugin tells the session when messages wait, and its delivery and urgent settings decide when a turn starts and whether urgent direct messages reach a running turn.",
  register: (api) =>
    register(api, {
      fetch: (url, init) => fetch(url, init),
      now: () => Date.now(),
      every: (ms, run) => {
        const timer = setInterval(run, ms);
        timer.unref();
        return () => clearInterval(timer);
      },
    }),
};
export default entry;
