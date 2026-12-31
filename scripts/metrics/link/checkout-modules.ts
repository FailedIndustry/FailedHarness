// Preloaded for a run against another checkout: the benchmark stays this one, while the client, the
// contracts and Effect come from the measured checkout, as in the app built from it.
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

const checkout = process.env.T3_LINK_METRICS_CHECKOUT;
const ownScripts = new URL("../../", import.meta.url).href;

if (checkout !== undefined) {
  const theirScripts = NodeURL.pathToFileURL(`${checkout}/scripts/`).href;
  NodeModule.registerHooks({
    resolve: (specifier, context, next) => {
      const isPackage = !specifier.startsWith(".") && !specifier.includes(":");
      return next(
        specifier,
        isPackage && context.parentURL?.startsWith(ownScripts)
          ? { ...context, parentURL: context.parentURL.replace(ownScripts, theirScripts) }
          : context,
      );
    },
  });
}
