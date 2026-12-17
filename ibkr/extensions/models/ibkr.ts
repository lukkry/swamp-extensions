import { fetchReport, globalArguments, methodArguments } from "./_lib/flex.ts";
import type { z } from "npm:zod@4.6.7";

interface FetchContext {
  globalArgs: Record<string, unknown>;
  signal: AbortSignal;
  logger: { info: (message: string) => void };
  createFileWriter: (specName: string, name: string) => {
    writeAll: (bytes: Uint8Array) => Promise<unknown>;
  };
}

/** Fetch a saved Interactive Brokers XML Flex Query as a native Swamp file. */
export const model = {
  type: "@lukkry/ibkr",
  version: "2026.12.17.1",
  globalArguments,
  upgrades: [
    {
      toVersion: "2026.12.17.1",
      description: "Carry existing Flex Query settings forward",
      upgradeAttributes: (attributes: Record<string, unknown>) => attributes,
    },
  ],
  files: {
    report: {
      description: "Original XML bytes of the fetched Flex Query report",
      contentType: "application/xml",
      lifetime: "infinite" as const,
      garbageCollection: 7,
    },
  },
  methods: {
    fetch_report: {
      description:
        "Submit the saved Flex Query, poll IBKR, and store the XML report",
      arguments: methodArguments,
      execute: async (
        args: z.infer<typeof methodArguments>,
        context: FetchContext,
      ) => {
        const started = performance.now();
        context.logger.info("Submitting IBKR Flex Query");
        const { bytes, checkActive } = await fetchReport(
          context.globalArgs,
          args,
          context.signal,
          started,
          () => context.logger.info("Waiting for IBKR to generate the report"),
        );
        const name = args.artifactName ?? "flex-report";
        checkActive();
        const handle = await context.createFileWriter("report", name).writeAll(
          bytes,
        );
        context.logger.info("Stored the IBKR Flex Query report");
        return { dataHandles: [handle] };
      },
    },
  },
};
