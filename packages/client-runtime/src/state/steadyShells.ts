// @effect-diagnostics globalTimers:off - The release timer runs in web and native clients, outside an Effect runtime.
import type { EnvironmentId, OrchestrationV2ShellSnapshot } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { AVAILABLE_CONNECTION_STATE, type SupervisorConnectionState } from "../connection/model.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import type { EnvironmentShellState, EnvironmentShellStatus } from "./shell.ts";

/**
 * How long fresh rows wait for environments that are still catching up. Each environment gets
 * its server data at its own time, and a list that follows each one moves once per environment.
 * The wait starts with the first fresh rows and does not start again until they show.
 */
const STEADY_SHELL_RELEASE_WINDOW_MS = 3_000;
/**
 * A socket that died while the app was in the background still reads live until the
 * supervisor's resume probe gives up on it, 1.5 s after a long background. Until this passes
 * or its server sends data, a live environment can still owe fresh rows after a resume.
 */
const STEADY_SHELL_RESUME_CONFIRM_MS = 2_000;

export interface SteadyShellInput {
  readonly environmentId: EnvironmentId;
  readonly snapshot: OrchestrationV2ShellSnapshot | null;
  /**
   * The snapshot's server sequence. It moves with new server data and with nothing else, and
   * it comes from the snapshot itself: a second atom could be one update behind the rows.
   */
  readonly serverSequence: number | null;
  readonly status: EnvironmentShellStatus;
  /** The shell state's generation: it grows with each server snapshot. */
  readonly generation: number;
  /**
   * The connection is opening or open, on any attempt, so fresh rows can come soon. Not while
   * a retry waits out its delay, the device is offline, or the host has not approved it.
   */
  readonly active: boolean;
  /** How many times the user moved or removed a row of this environment. */
  readonly rowActions: number;
}

/** Signals from outside the shells that decide when rows show. */
export interface SteadyShellSignals {
  /** Changes each time the app comes back from the background. */
  readonly foreground: number;
  /** Changes each time the user asks for the latest rows. */
  readonly requests: number;
  /** A list shows the rows. While none does, the rows show as they come. */
  readonly onScreen: boolean;
}

const DEFAULT_SIGNALS: SteadyShellSignals = { foreground: 0, requests: 0, onScreen: true };

/**
 * - `following`: server changes show at once.
 * - `waiting`: server changes wait for the next update, which this environment can hold up.
 * - `parked`: it missed the last update. Its server changes wait for the user or for a later
 *   update, and never hold one up or cause one.
 */
type SteadyShellMode = "following" | "waiting" | "parked";

interface SteadyShell {
  readonly shown: OrchestrationV2ShellSnapshot | null;
  readonly shownSequence: number | null;
  readonly shownGeneration: number;
  readonly mode: SteadyShellMode;
  /** A server snapshot came while the connection synchronizes, so the rows are current. */
  readonly caughtUp: boolean;
  /** Live when the app came back, with no server data since: its socket can be dead. */
  readonly unconfirmed: boolean;
  /** The `rowActions` count when the rows last showed while live. */
  readonly rowActions: number;
}

export interface SteadyShellsState {
  readonly shells: ReadonlyMap<EnvironmentId, SteadyShell>;
  /** When waiting rows show at the latest; null while none wait. */
  readonly releaseAt: number | null;
  /** When the outcome can change with no new input; null when it cannot. */
  readonly wakeAt: number | null;
  /** Until when an environment that reads live can still owe rows after a resume. */
  readonly confirmUntil: number | null;
  readonly foreground: number;
  readonly requests: number;
}

export const EMPTY_STEADY_SHELLS_STATE: SteadyShellsState = {
  shells: new Map(),
  releaseAt: null,
  wakeAt: null,
  confirmUntil: null,
  foreground: 0,
  requests: 0,
};

function sameShell(a: SteadyShell, b: SteadyShell): boolean {
  return (
    a.shown === b.shown &&
    a.shownSequence === b.shownSequence &&
    a.shownGeneration === b.shownGeneration &&
    a.mode === b.mode &&
    a.caughtUp === b.caughtUp &&
    a.unconfirmed === b.unconfirmed &&
    a.rowActions === b.rowActions
  );
}

/**
 * Decides which snapshot of each environment a list shows. After a resume or reconnect, server
 * rows wait and show in one update, once no connecting environment owes rows or the window ends.
 * Returns `previous` itself when nothing changes.
 */
export function stepSteadyShells(
  previous: SteadyShellsState,
  inputs: ReadonlyArray<SteadyShellInput>,
  now: number,
  signals: SteadyShellSignals = DEFAULT_SIGNALS,
): SteadyShellsState {
  const resumed = signals.foreground !== previous.foreground;
  const requested = signals.requests !== previous.requests;
  const confirmUntil = resumed ? now + STEADY_SHELL_RESUME_CONFIRM_MS : previous.confirmUntil;
  const shells = new Map<EnvironmentId, SteadyShell>();
  const put = (environmentId: EnvironmentId, next: SteadyShell) => {
    const current = previous.shells.get(environmentId);
    shells.set(environmentId, current !== undefined && sameShell(current, next) ? current : next);
  };
  const show = (
    input: SteadyShellInput,
    rest: Omit<SteadyShell, "shown" | "shownSequence" | "shownGeneration">,
  ): SteadyShell => ({
    shown: input.snapshot,
    shownSequence: input.serverSequence,
    shownGeneration: input.generation,
    ...rest,
  });
  // Ready and held rows of each environment, for the update below.
  const ready = new Set<EnvironmentId>();
  const held = new Set<EnvironmentId>();
  let waitingRows = false;
  let owed = false;
  let confirming = false;

  for (const input of inputs) {
    const current = previous.shells.get(input.environmentId);
    if (current === undefined) {
      const mode = input.status === "live" ? "following" : "waiting";
      owed ||= mode === "waiting" && input.active;
      put(
        input.environmentId,
        show(input, { mode, caughtUp: false, unconfirmed: false, rowActions: input.rowActions }),
      );
      continue;
    }
    const newSnapshot = input.generation > current.shownGeneration;
    const caughtUp = input.status === "synchronizing" && (current.caughtUp || newSnapshot);
    const isReady = input.status === "live" || caughtUp;
    // Replayed events are complete only when the environment is live.
    const partial = input.status === "synchronizing" && !caughtUp;
    // Without new server data the change is local (cached links, rows loaded on demand), and
    // an environment that shows nothing (its cache is not read yet) has nothing to hold back.
    const local =
      current.shown === null || (input.serverSequence === current.shownSequence && !newSnapshot);
    let mode: SteadyShellMode = resumed ? "waiting" : current.mode;
    if (mode === "following" && !isReady) mode = "waiting";
    const unconfirmed =
      input.status === "live" && local && (resumed ? input.active : current.unconfirmed);
    // The hold stops changes the user did not cause. After the user moves or removes a row,
    // the environment's rows follow the live data until it is live.
    const userActed = input.rowActions !== current.rowActions;
    const rowActions = input.status === "live" ? input.rowActions : current.rowActions;

    let next: SteadyShell;
    // A following environment that is finishing a sync it already showed holds the replayed
    // events until it is live, like any other replay.
    if (local || userActed || (mode === "following" && input.status === "live")) {
      if (userActed && input.status === "live") mode = "following";
      next = show(input, { mode, caughtUp, unconfirmed, rowActions });
    } else if (!signals.onScreen && !partial) {
      mode = isReady ? "following" : "waiting";
      next = show(input, { mode, caughtUp, unconfirmed, rowActions });
    } else {
      held.add(input.environmentId);
      waitingRows ||= mode === "waiting" && !partial;
      next = { ...current, mode, caughtUp, unconfirmed };
    }
    if (isReady) ready.add(input.environmentId);
    if (mode === "waiting" && input.active) {
      const confirmPending = unconfirmed && confirmUntil !== null && now < confirmUntil;
      owed ||= !isReady || confirmPending;
      confirming ||= confirmPending;
    }
    put(input.environmentId, next);
  }

  let releaseAt = waitingRows
    ? ((resumed ? null : previous.releaseAt) ?? now + STEADY_SHELL_RELEASE_WINDOW_MS)
    : null;
  let wakeAt: number | null = null;
  if (requested || (waitingRows && (!owed || now >= (releaseAt ?? now)))) {
    // The one update: everything complete shows. What is still catching up is parked, or
    // waits for one more update when the user asked for the latest rows.
    releaseAt = null;
    for (const input of inputs) {
      const shell = shells.get(input.environmentId);
      if (shell === undefined || shell.mode === "following") continue;
      const isReady = ready.has(input.environmentId);
      const mode: SteadyShellMode = isReady ? "following" : requested ? "waiting" : "parked";
      const rest = { mode, caughtUp: shell.caughtUp, unconfirmed: false };
      const complete = isReady || input.status !== "synchronizing";
      put(
        input.environmentId,
        held.has(input.environmentId) && complete
          ? show(input, {
              ...rest,
              rowActions: input.status === "live" ? input.rowActions : shell.rowActions,
            })
          : { ...shell, ...rest },
      );
    }
  } else if (waitingRows && releaseAt !== null) {
    wakeAt = confirming && confirmUntil !== null ? Math.min(releaseAt, confirmUntil) : releaseAt;
  }

  const unchanged =
    releaseAt === previous.releaseAt &&
    wakeAt === previous.wakeAt &&
    confirmUntil === previous.confirmUntil &&
    signals.foreground === previous.foreground &&
    signals.requests === previous.requests &&
    shells.size === previous.shells.size &&
    [...shells].every(([environmentId, shell]) => previous.shells.get(environmentId) === shell);
  return unchanged
    ? previous
    : {
        shells,
        releaseAt,
        wakeAt,
        confirmUntil,
        foreground: signals.foreground,
        requests: signals.requests,
      };
}

/**
 * The connection can bring fresh rows soon. An enabled environment starts out connecting,
 * before its supervisor reports.
 */
function activeConnection(connection: SupervisorConnectionState): boolean {
  if (connection === AVAILABLE_CONNECTION_STATE) return true;
  return (
    (connection.phase === "connecting" || connection.phase === "connected") &&
    connection.lastFailure?.reason !== "approval-pending"
  );
}

/**
 * Snapshots for lists that arrange threads across environments; see `stepSteadyShells`.
 * Point reads (a thread's own shell, route checks) keep the live snapshot, where a row
 * that the server just sent must not look missing.
 */
export function createSteadyShellAtoms<E>(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  readonly shellStateAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
  readonly rowActionsAtom: (environmentId: EnvironmentId) => Atom.Atom<number>;
  readonly connectionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, E>>;
  /** Counts returns of the app from the background. Without it, there are none. */
  readonly foregroundAtom?: Atom.Atom<number>;
  /** Whether a list shows the rows. Without it, one always does. */
  readonly onScreenAtom?: Atom.Atom<boolean>;
}) {
  const now = () => {
    // @effect-diagnostics-next-line globalDate:off - The release window is wall-clock time.
    return Date.now();
  };
  const latestRequestsAtom = Atom.make(0).pipe(
    Atom.keepAlive,
    Atom.withLabel("steady-shells-latest-requests"),
  );
  // Outlives the atom's rebuilds, and its unmount while no list is on screen.
  let state = EMPTY_STEADY_SHELLS_STATE;
  const stateAtom = Atom.make((get) => {
    const inputs: Array<SteadyShellInput> = [];
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const snapshot = get(input.snapshotAtom(environmentId));
      const shell = get(input.shellStateAtom(environmentId));
      const connection = AsyncResult.getOrElse(
        get(input.connectionStateAtom(environmentId)),
        () => AVAILABLE_CONNECTION_STATE,
      );
      inputs.push({
        environmentId,
        snapshot,
        serverSequence: snapshot?.snapshotSequence ?? null,
        status: shell.status,
        generation: shell.generation,
        active: activeConnection(connection),
        rowActions: get(input.rowActionsAtom(environmentId)),
      });
    }
    state = stepSteadyShells(state, inputs, now(), {
      foreground: input.foregroundAtom === undefined ? 0 : get(input.foregroundAtom),
      requests: get(latestRequestsAtom),
      onScreen: input.onScreenAtom === undefined ? true : get(input.onScreenAtom),
    });
    if (state.wakeAt !== null) {
      const timer = setTimeout(() => get.refreshSelf(), Math.max(0, state.wakeAt - now()));
      get.addFinalizer(() => clearTimeout(timer));
    }
    return state;
  }).pipe(Atom.withLabel("steady-shells"));

  const snapshotAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): OrchestrationV2ShellSnapshot | null =>
        get(stateAtom).shells.get(environmentId)?.shown ?? null,
    ).pipe(Atom.withLabel(`steady-shell-snapshot:${environmentId}`)),
  );

  // Reads the live snapshots too, so it is current when a handler reads it once.
  const holdingAtom = Atom.make((get) => {
    const { shells } = get(stateAtom);
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      if (shells.get(environmentId)?.shown !== get(input.snapshotAtom(environmentId))) return true;
    }
    return false;
  }).pipe(Atom.withLabel("steady-shells-holding"));

  return {
    /** The snapshot a thread list shows for an environment. */
    snapshotAtom,
    /** True while a list shows rows older than the server data the client holds. */
    holdingAtom,
    /** Add one to show every environment's latest rows now, for a user who asks for them. */
    latestRequestsAtom,
  };
}
