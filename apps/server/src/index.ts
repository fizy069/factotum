/**
 * Process entrypoint. Listens on all interfaces and closes on SIGINT or SIGTERM.
 */
import { createAppServer } from "./server.js";

async function main(): Promise<void> {
  const { fastify, config, googleOAuth } = await createAppServer();
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= fastify.close().then(() => undefined);
    return closing;
  };

  const shutdown = (signal: NodeJS.Signals): void => {
    console.log(`Received ${signal}, shutting down.`);
    close().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error(error);
        process.exit(1);
      },
    );
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  try {
    await fastify.listen({ host: "0.0.0.0", port: config.port });
  } catch (error) {
    console.error(error);
    await close().catch((closeError: unknown) => console.error(closeError));
    process.exit(1);
  }

  const googleStatus = googleOAuth.isConfigured() ? "configured" : "not configured";
  console.log(`Personal assistant API listening on http://0.0.0.0:${config.port}`);
  const modelLine =
    config.piProvider === "ollama"
      ? `Pi provider ollama, model ${config.piModel}, endpoint ${config.ollamaBaseUrl}`
      : `Pi provider ${config.piProvider}, model ${config.piModel}`;
  console.log(modelLine);
  console.log(`Google OAuth ${googleStatus}`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
