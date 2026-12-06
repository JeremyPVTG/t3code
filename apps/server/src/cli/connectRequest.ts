import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Command, Flag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import * as EnvironmentKeys from "../cloud/environmentKeys.ts";
import * as HostEnrollment from "../cloud/HostEnrollment.ts";
import { hasCloudPublicConfig, relayUrlConfig } from "../cloud/publicConfig.ts";
import { projectLocationFlags } from "./config.ts";
import { acquireRelayClientForLink, requireConnectAllowed, runCloudCommand } from "./connect.ts";
import { resolveHostCliHint } from "./invocation.ts";
import * as CliService from "./service.ts";

const MAX_INVITE_BYTES = 1_024;

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Print one JSON object for scripts and agents."),
  Flag.withDefault(false),
);

export const hostRequestFlags = {
  for: Flag.String("for").pipe(
    Flag.withDescription(
      "Ask to add this machine to the T3 account with this verified email. Someone signed in to that account approves it from another device. This machine never receives the account's sign-in.",
    ),
    Flag.optional,
  ),
  inviteFile: Flag.String("invite-file").pipe(
    Flag.withDescription(
      "Read a setup invite from this file, or from stdin with `-`. Links the request to the setup that made the invite. Also read from T3_CONNECT_INVITE.",
    ),
    Flag.optional,
  ),
  json: jsonFlag,
} as const;

type HostRequestServiceOutcome =
  | { readonly status: "ready"; readonly message: string }
  | { readonly status: "queued"; readonly message: string }
  | { readonly status: "unsupported"; readonly message: string; readonly nextAction: string }
  | { readonly status: "error"; readonly message: string; readonly nextAction: string };

/** The structured result agents read. Never contains a secret or the full address. */
const formatResultJson = (
  record: HostEnrollment.LocalHostRequest,
  service?: HostRequestServiceOutcome,
) =>
  JSON.stringify(
    {
      requestId: record.requestId,
      status: record.status,
      words: record.words,
      hostKeyThumbprint: record.hostKeyThumbprint,
      environmentId: record.environmentId,
      for: record.maskedAddress,
      expiresAt: record.expiresAt,
      lastError: record.lastError,
      ...(service === undefined ? {} : { service }),
    },
    null,
    2,
  );

const ALREADY_LINKED = "This machine is already linked to T3 Connect. Nothing changed.";
const ALREADY_LINKED_JSON = JSON.stringify({ status: "already_linked", message: ALREADY_LINKED });

const readStdin = Effect.tryPromise({
  try: async () => {
    const chunks: Array<Buffer> = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      size += buffer.byteLength;
      if (size > MAX_INVITE_BYTES) throw new Error("too large");
      chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
  },
  catch: () =>
    new HostEnrollment.HostEnrollmentInputError({
      message: "Could not read the invite from stdin.",
    }),
});

/** The invite stays out of argv, so other users on the machine cannot read it from the process list. */
const readInvite = Effect.fn("cli.connect.read_invite")(function* (
  inviteFile: Option.Option<string>,
) {
  const fromEnv = yield* Config.String("T3_CONNECT_INVITE").pipe(Config.option);
  if (Option.isNone(inviteFile)) {
    return Option.isSome(fromEnv) ? fromEnv.value.trim() : null;
  }
  if (inviteFile.value === "-") return (yield* readStdin).trim();
  const fs = yield* FileSystem.FileSystem;
  const contents = yield* fs.readFileString(inviteFile.value).pipe(
    Effect.mapError(
      () =>
        new HostEnrollment.HostEnrollmentInputError({
          message: `Could not read the invite file ${inviteFile.value}.`,
        }),
    ),
  );
  return contents.trim();
});

const fail = (message: string) =>
  Effect.fail(new CliError.UserError({ cause: "host-request", userMessage: message }));

const layerSigningKey = EnvironmentKeys.layer.pipe(Layer.provide(NodeCrypto.layer));

/**
 * `t3 connect --for <email>`: files a request, makes sure the background service runs so it can
 * link later, and exits. Nothing has to stay connected for the approval to land.
 */
export const requestHostEnrollment = Effect.fn("cli.connect.request_host")(function* (flags: {
  readonly baseDir: Option.Option<string>;
  readonly address: string;
  readonly inviteFile: Option.Option<string>;
  readonly json: boolean;
}) {
  if (!hasCloudPublicConfig) return yield* fail("T3 Connect is unavailable in this build.");
  yield* requireConnectAllowed;
  const statusCommand = yield* resolveHostCliHint("connect request status", flags.baseDir);
  const print = (
    record: HostEnrollment.LocalHostRequest,
    text: string,
    service?: HostRequestServiceOutcome,
  ) => Console.log(flags.json ? formatResultJson(record, service) : text);

  // An already linked machine keeps its link. Unlinking first is an explicit choice.
  // While an active managed request is still finishing setup, let `createHostRequest` reuse its
  // recovery path or report an expired incomplete link rather than exiting with `already_linked`.
  const existingRequest = yield* HostEnrollment.readLocalHostRequest;
  const activeManagedRequest =
    existingRequest !== null &&
    HostEnrollment.isActiveHostRequestStatus(existingRequest.status) &&
    existingRequest.managedTunnelsEnabled;
  const linkStatus = yield* HostEnrollment.readLocalCloudLinkStatus();
  if (
    linkStatus === "completed_managed" ||
    (linkStatus === "completed_publish_only" && !activeManagedRequest)
  ) {
    return yield* Console.log(flags.json ? ALREADY_LINKED_JSON : ALREADY_LINKED);
  }
  if (
    linkStatus === "incomplete" &&
    !(activeManagedRequest && existingRequest.status === "approved")
  ) {
    return yield* fail(
      "This machine has an incomplete T3 Connect link. Run `t3 connect unlink` first, then try again.",
    );
  }

  const address = yield* HostEnrollment.validateHostRequestAddress(flags.address).pipe(
    Effect.catchTags({ HostEnrollmentInputError: (error) => fail(error.message) }),
  );
  const invite = yield* readInvite(flags.inviteFile).pipe(
    Effect.catchTags({ HostEnrollmentInputError: (error) => fail(error.message) }),
  );
  if (invite !== null) {
    yield* HostEnrollment.validateInviteCode(invite).pipe(
      Effect.catchTags({ HostEnrollmentInputError: (error) => fail(error.message) }),
    );
  }

  const relayClient = yield* RelayClient.RelayClient;
  const installed = yield* acquireRelayClientForLink(
    relayClient,
    () => Effect.succeed(true),
    () => Effect.void,
  );
  if (Option.isNone(installed)) return yield* fail("Could not install the T3 relay client.");

  const maybeRecord = yield* HostEnrollment.createHostRequest({
    relayUrl: yield* relayUrlConfig,
    address,
    inviteCode: invite,
    reported: yield* HostEnrollment.hostReported(packageJson.version),
  }).pipe(
    Effect.provide(layerSigningKey),
    Effect.asSome,
    Effect.catchTags({
      HostEnrollmentAlreadyLinkedError: () => Effect.succeedNone,
      HostEnrollmentInputError: (error) => fail(error.message),
      HostEnrollmentRefusedError: (error) => fail(error.message),
      HostEnrollmentUnavailableError: (error) => fail(error.message),
    }),
  );
  if (Option.isNone(maybeRecord)) {
    return yield* Console.log(flags.json ? ALREADY_LINKED_JSON : ALREADY_LINKED);
  }
  const record = maybeRecord.value;

  const serveCommand = yield* resolveHostCliHint("serve", flags.baseDir);
  const serviceOutcome: HostRequestServiceOutcome =
    yield* (yield* BootService.BootService).status.pipe(
      Effect.flatMap((service) =>
        !service.supported
          ? Effect.succeed<HostRequestServiceOutcome>({
              status: "unsupported",
              message: `No background service on this machine. Keep \`${serveCommand}\` running so it can link after approval.`,
              nextAction: serveCommand,
            })
          : CliService.reconcileService().pipe(
              Effect.map((result): HostRequestServiceOutcome => ({
                status: result.changed && result.plan.handedOff === true ? "queued" : "ready",
                message: result.changed
                  ? CliService.formatServiceChange(result)
                  : "Background service running.",
              })),
            ),
      ),
      Effect.catch((error) =>
        Effect.succeed<HostRequestServiceOutcome>({
          status: "error",
          message: `Background service not ready: ${error.message} The request stays pending; start T3 Code to finish linking.`,
          nextAction: serveCommand,
        }),
      ),
    );

  yield* print(
    record,
    [
      `Asked to add this machine to the T3 account for ${record.maskedAddress}.`,
      "",
      `  Verification words  ${record.words.join(" ")}`,
      `  Request             ${record.requestId}`,
      `  Expires             ${record.expiresAt}`,
      "",
      "On a device signed in to that account, open T3 Connect, check that the words match, and add the machine.",
      "It connects by itself after approval, even after a restart. This command can exit now.",
      serviceOutcome.message,
      `Check: \`${statusCommand}\``,
    ].join("\n"),
    serviceOutcome,
  );
});

const requireRecord = HostEnrollment.readLocalHostRequest.pipe(
  Effect.filterOrElse(
    (record): record is HostEnrollment.LocalHostRequest => record !== null,
    () => fail("No T3 Connect request on this machine."),
  ),
);

const describeStatus = (record: HostEnrollment.LocalHostRequest) => {
  switch (record.status) {
    case "pending":
      return record.lastError
        ? `Waiting for approval. Last status check failed and will retry: ${record.lastError}`
        : "Waiting for approval.";
    case "approved":
      return record.lastError
        ? `Approved. Linking failed and will retry: ${record.lastError}`
        : "Approved. Linking now.";
    case "linked":
      return "Linked. This machine is on T3 Connect.";
    case "rejected":
      return "Rejected. Run `t3 connect --for <email>` to ask again.";
    case "cancelled":
      return "Cancelled.";
    case "expired":
      return "Expired. Run `t3 connect --for <email>` to ask again.";
    case "superseded":
      return "Replaced by a newer request.";
  }
};

const requestStatusCommand = Command.make("status", {
  ...projectLocationFlags,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Show this machine's T3 Connect request."),
  Command.withHandler((flags) =>
    runCloudCommand(
      flags,
      Effect.gen(function* () {
        const record = yield* requireRecord;
        let current = record;
        if (HostEnrollment.isActiveHostRequestStatus(record.status)) {
          // Refresh from the relay when it answers; the stored state is the fallback.
          // Only the background service links, so any challenge in this answer is ignored.
          // Local completion is checked inside `applyRelayHostRequestView` after the poll so a
          // concurrent worker link cannot be overwritten with `expired`.
          const polled = yield* HostEnrollment.pollHostRequest(record).pipe(
            Effect.provide(layerSigningKey),
            Effect.map((view) => ({ _tag: "view" as const, view })),
            Effect.catchTags({
              HostEnrollmentRefusedError: (error) => {
                if (error.code === "host_request_rate_limited") {
                  return Effect.succeed(null);
                }
                const terminal = HostEnrollment.terminalStatusForRefusal(error);
                return Effect.succeed({
                  _tag: "update" as const,
                  update:
                    terminal !== null
                      ? {
                          status: terminal,
                          expiresAt: record.expiresAt,
                          lastError: error.message,
                        }
                      : {
                          lastError: error.message,
                        },
                });
              },
              HostEnrollmentUnavailableError: () => Effect.succeed(null),
            }),
          );
          if (polled !== null) {
            const updated =
              polled._tag === "view"
                ? yield* HostEnrollment.applyRelayHostRequestView(record, polled.view)
                : yield* HostEnrollment.updateLocalHostRequest(record, polled.update);
            current =
              updated ??
              (yield* HostEnrollment.readLocalHostRequest) ??
              (polled._tag === "view"
                ? {
                    ...record,
                    ...HostEnrollment.localUpdateForRelayView(
                      polled.view,
                      yield* HostEnrollment.hasCompletedLocalCloudLink(
                        record.managedTunnelsEnabled,
                      ),
                    ),
                  }
                : { ...record, ...polled.update });
          } else {
            const now = DateTime.formatIso(yield* DateTime.now);
            if (record.expiresAt <= now) {
              current = { ...record, status: "expired" };
            }
          }
        }
        yield* Console.log(
          flags.json
            ? formatResultJson(current)
            : [
                `T3 Connect request ${current.requestId} for ${current.maskedAddress}`,
                `  Status              ${describeStatus(current)}`,
                `  Verification words  ${current.words.join(" ")}`,
                `  Expires             ${current.expiresAt}`,
              ].join("\n"),
        );
      }),
      { quietLogs: true },
    ),
  ),
);

const requestCancelCommand = Command.make("cancel", {
  ...projectLocationFlags,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Cancel this machine's T3 Connect request."),
  Command.withHandler((flags) =>
    runCloudCommand(
      flags,
      Effect.gen(function* () {
        const record = yield* requireRecord;
        let next = record;
        let linkedRemotely = false;
        if (HostEnrollment.isActiveHostRequestStatus(record.status)) {
          const cancelled = yield* HostEnrollment.cancelHostRequest(record).pipe(
            Effect.provide(layerSigningKey),
            Effect.map((view) => {
              // Never finalize an active local request from a refused cancel: the background
              // worker may still need to finish local setup or retry managed-tunnel recovery registration.
              if (view.status === "linked") {
                linkedRemotely = true;
                return { status: "approved" as const, expiresAt: view.expiresAt };
              }
              return { status: view.status, expiresAt: view.expiresAt };
            }),
            Effect.catchTags({
              HostEnrollmentRefusedError: (error) =>
                error.code === "host_request_not_found"
                  ? Effect.succeed({ status: "expired" as const, expiresAt: record.expiresAt })
                  : fail(error.message),
              HostEnrollmentUnavailableError: (error) => fail(error.message),
            }),
          );
          const updated = yield* HostEnrollment.updateLocalHostRequest(record, cancelled);
          next = updated ??
            (yield* HostEnrollment.readLocalHostRequest) ?? { ...record, ...cancelled };
        }
        yield* Console.log(
          flags.json
            ? formatResultJson(next)
            : next.status === "cancelled"
              ? "Request cancelled. It cannot be approved now."
              : linkedRemotely && HostEnrollment.isActiveHostRequestStatus(next.status)
                ? "The request was already linked on T3 Connect and could not be cancelled; waiting for this machine to finish connecting."
                : `The request was already ${next.status}.`,
        );
      }),
      { quietLogs: true },
    ),
  ),
);

export const connectRequestCommand = Command.make("request").pipe(
  Command.withDescription("Check or cancel a request made with `t3 connect --for`."),
  Command.withSubcommands([requestStatusCommand, requestCancelCommand]),
);
