import type { SupabaseClient } from "@supabase/supabase-js";

import { LiveRuntimeError } from "./errors";
import {
  callRuntimeRpc,
  requireSingleRpcRow,
} from "./rpc-utils";

export type SimulationPipelineVersions = {
  resolution: string;
  points: string;
  fantacalcio: string;
  oneToOne: string;
  standings: string;
  ui: string;
  liveState: string;
};

export const DEFAULT_SIMULATION_PIPELINE_VERSIONS: SimulationPipelineVersions = {
  resolution: "prediction-resolution-v1",
  points: "round-simulation-v1",
  fantacalcio: "round-simulation-v1-fantacalcio-v1",
  oneToOne: "round-simulation-v1-one-to-one-v1",
  standings: "round-simulation-v1-standings-v1",
  ui: "round-simulation-v1-ui-v1",
  liveState: "live-state-v1",
};

type CalculationRunRpcRow = {
  calculation_run_id: string;
  league_round_id: string;
  run_version: number;
  calculation_status: string;
  member_count: number;
  match_count: number;
  result_count: number;
  input_hash: string;
  output_hash: string;
};

type SimulationRpcRow = {
  simulation_id: string;
  source_simulation_id?: string;
  league_round_id: string;
  calculation_run_id: string;
  simulation_version: number;
  simulation_status: string;
  builder_status: string;
  input_hash: string;
  output_hash: string;
  simulation_hash: string;
};

export type RebuiltLeagueRoundSimulation = {
  leagueRoundId: string;
  calculationRunId: string;
  pointsSimulationId: string;
  fantacalcioSimulationId: string;
  oneToOneSimulationId: string;
  standingsSimulationId: string;
  uiSimulationId: string;
  uiSimulationVersion: number;
  uiSimulationHash: string;
  digitalTwin: Record<string, unknown>;
};

async function callSingleSimulationRpc(
  client: SupabaseClient,
  functionName: string,
  args: Record<string, unknown>,
): Promise<SimulationRpcRow> {
  const rows = await callRuntimeRpc<SimulationRpcRow>(
    client,
    functionName,
    args,
  );

  return requireSingleRpcRow(rows, functionName);
}

async function loadSimulationDigitalTwin(
  client: SupabaseClient,
  simulationId: string,
): Promise<Record<string, unknown>> {
  const { data, error } = await client
    .from("round_simulations")
    .select("digital_twin")
    .eq("id", simulationId)
    .single();

  if (error) {
    throw new LiveRuntimeError({
      code: "LIVE_RUNTIME_RPC_ERROR",
      message: "Unable to load the completed UI Simulation Digital Twin",
      details: {
        simulationId,
        code: error.code,
        message: error.message,
        details: error.details,
        hint: error.hint,
      },
      cause: error,
    });
  }

  const digitalTwin = data?.digital_twin;

  if (
    !digitalTwin ||
    typeof digitalTwin !== "object" ||
    Array.isArray(digitalTwin)
  ) {
    throw new LiveRuntimeError({
      code: "LIVE_RUNTIME_INVALID_RPC_RESPONSE",
      message: "UI Simulation did not contain a valid Digital Twin",
      details: { simulationId },
    });
  }

  return digitalTwin as Record<string, unknown>;
}

async function loadCanonicalSurpriseCandidates(
  client: SupabaseClient,
  leagueRoundId: string,
): Promise<Record<string, unknown>> {
  const {
    data: leagueRoundData,
    error: leagueRoundError,
  } = await client
    .from("league_rounds")
    .select("fantagol_round_id")
    .eq("id", leagueRoundId)
    .single();

  if (leagueRoundError) {
    throw new Error(
      `SURPRISE_LEAGUE_ROUND_LOOKUP_FAILED:${leagueRoundError.message}`,
    );
  }

  const leagueRound =
    leagueRoundData as unknown as {
      fantagol_round_id: string | null;
    };

  if (!leagueRound.fantagol_round_id) {
    throw new Error(
      "SURPRISE_FANTAGOL_ROUND_ID_REQUIRED",
    );
  }

  const {
    data: surpriseCandidateData,
    error: surpriseCandidateError,
  } = await client.rpc(
    "build_surprise_candidates_internal",
    {
      p_fantagol_round_id:
        leagueRound.fantagol_round_id,
    },
  );

  if (surpriseCandidateError) {
    throw new Error(
      `SURPRISE_CANDIDATE_BUILD_FAILED:${surpriseCandidateError.message}`,
    );
  }

  if (
    typeof surpriseCandidateData !== "object" ||
    surpriseCandidateData === null ||
    Array.isArray(surpriseCandidateData)
  ) {
    throw new Error(
      "SURPRISE_CANDIDATE_PAYLOAD_INVALID",
    );
  }

  return surpriseCandidateData as Record<
    string,
    unknown
  >;
}

/**
 * R99-S75-R3: reuse only a fully traceable, version-compatible final UI.
 * All read errors, missing lineage and malformed material fall back to the
 * existing five-builder path. No database writes occur in this probe.
 */
type ReusableSimulationRow = {
  id: string;
  league_round_id: string;
  calculation_run_id: string;
  simulation_version: number;
  engine_version: string;
  snapshot_schema_version: number;
  status: string;
  publishable: boolean;
  input_hash: string | null;
  output_hash: string | null;
  simulation_hash: string | null;
  digital_twin: unknown;
};

type ReusableBuilderRow = {
  builder_name: string;
  builder_version: string;
  builder_order: number;
  required: boolean;
  status: string;
  input_hash: string | null;
  output_hash: string | null;
};

const FINAL_BUILDER_CONTRACT = [
  ["PointsPreviewBuilder", "points-preview-v1", 1],
  ["FantacalcioPreviewBuilder", "fantacalcio-preview-v1", 2],
  ["OneToOnePreviewBuilder", "one-to-one-preview-v1", 3],
  ["StandingsPreviewBuilder", "standings-preview-v1", 4],
  ["UISnapshotBuilder", "ui-snapshot-v1", 50],
] as const;

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function isHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

async function tryReuseFinalUiSimulation(
  client: SupabaseClient,
  calculation: CalculationRunRpcRow,
  versions: SimulationPipelineVersions,
): Promise<RebuiltLeagueRoundSimulation | null> {
  try {
    if (!isUuid(calculation.calculation_run_id) ||
        !isUuid(calculation.league_round_id)) return null;

    // No .single(): older, valid candidates may coexist with superseded rows.
    const { data: candidates, error: candidateError } = await client
      .from("round_simulations")
      .select("id,league_round_id,calculation_run_id,simulation_version,engine_version,snapshot_schema_version,status,publishable,input_hash,output_hash,simulation_hash,digital_twin")
      .eq("league_round_id", calculation.league_round_id)
      .eq("calculation_run_id", calculation.calculation_run_id)
      .eq("engine_version", versions.ui)
      .eq("status", "preview_ready")
      .eq("publishable", true)
      .order("simulation_version", { ascending: false })
      .limit(5);
    if (candidateError || !candidates?.length) return null;

    // Resolution version is part of the cache identity, not merely metadata.
    const { data: run, error: runError } = await client
      .from("round_calculation_runs")
      .select("id,league_round_id,engine_version,input_hash,output_hash")
      .eq("id", calculation.calculation_run_id)
      .single();
    if (runError || !run || run.league_round_id !== calculation.league_round_id ||
        run.engine_version !== versions.resolution ||
        run.input_hash !== calculation.input_hash ||
        run.output_hash !== calculation.output_hash ||
        !isHash(run.input_hash) || !isHash(run.output_hash)) return null;

    for (const candidate of candidates as ReusableSimulationRow[]) {
      if (!isUuid(candidate.id) || candidate.snapshot_schema_version !== 1 ||
          candidate.status !== "preview_ready" || candidate.publishable !== true ||
          candidate.league_round_id !== calculation.league_round_id ||
          candidate.calculation_run_id !== calculation.calculation_run_id ||
          candidate.engine_version !== versions.ui ||
          !Number.isSafeInteger(candidate.simulation_version) ||
          candidate.simulation_version < 1 ||
          !isHash(candidate.input_hash) || !isHash(candidate.output_hash) ||
          !isHash(candidate.simulation_hash)) continue;

      const twin = asObject(candidate.digital_twin);
      const manifest = asObject(twin?.manifest);
      const uiSnapshot = asObject(twin?.ui_snapshot);
      const standingsPreview = asObject(twin?.standings_preview);
      if (!twin || !manifest || !uiSnapshot || !standingsPreview ||
          !asObject(twin.points_preview) ||
          !asObject(twin.fantacalcio_preview) ||
          !asObject(twin.one_to_one_preview) ||
          !Array.isArray(twin.matches) || twin.matches.length === 0 ||
          !Array.isArray(twin.members) || twin.members.length === 0) continue;

      const standingsId = manifest.source_simulation_id;
      const pointsId = standingsPreview.points_source_simulation_id;
      const fantacalcioId = standingsPreview.fantacalcio_source_simulation_id;
      const oneToOneId = standingsPreview.one_to_one_source_simulation_id;
      const ids = [pointsId, fantacalcioId, oneToOneId, standingsId];
      if (!ids.every(isUuid) || new Set(ids).size !== 4 ||
          manifest.simulation_id !== candidate.id ||
          manifest.simulation_version !== candidate.simulation_version ||
          manifest.engine_version !== versions.ui ||
          !isHash(manifest.source_simulation_hash) ||
          !isHash(manifest.ui_snapshot_hash) ||
          uiSnapshot.builder !== "UISnapshotBuilder" ||
          uiSnapshot.builder_version !== "ui-snapshot-v1" ||
          uiSnapshot.source_simulation_id !== standingsId ||
          standingsPreview.builder !== "StandingsPreviewBuilder" ||
          standingsPreview.builder_version !== "standings-preview-v1") continue;

      const { data: builderRows, error: buildersError } = await client
        .from("round_simulation_builder_runs")
        .select("builder_name,builder_version,builder_order,required,status,input_hash,output_hash")
        .eq("simulation_id", candidate.id);
      if (buildersError || !builderRows || builderRows.length !== 5) continue;
      const builders = new Map(
        (builderRows as ReusableBuilderRow[]).map(row => [row.builder_name, row]),
      );
      if (builders.size !== 5 || !FINAL_BUILDER_CONTRACT.every(
        ([name, version, order]) => {
          const row = builders.get(name);
          return row?.builder_version === version &&
            row.builder_order === order &&
            row.required === (name !== "FantacalcioPreviewBuilder" && name !== "OneToOnePreviewBuilder") &&
            row.status === "completed" &&
            isHash(row.input_hash) && isHash(row.output_hash);
        },
      ) || builders.get("UISnapshotBuilder")?.input_hash !== candidate.input_hash ||
          builders.get("UISnapshotBuilder")?.output_hash !== manifest.ui_snapshot_hash) continue;

      const { data: lineageRows, error: lineageError } = await client
        .from("round_simulations")
        .select("id,league_round_id,calculation_run_id,engine_version,status,simulation_hash")
        .in("id", ids as string[]);
      if (lineageError || !lineageRows || lineageRows.length !== 4) continue;
      const lineage = new Map(lineageRows.map(row => [row.id, row]));
      if (lineage.size !== 4) continue;
      const expected: Array<[unknown, string]> = [
        [pointsId, versions.points],
        [fantacalcioId, versions.fantacalcio],
        [oneToOneId, versions.oneToOne],
        [standingsId, versions.standings],
      ];
      if (!expected.every(([id, version]) => {
        const row = lineage.get(id as string);
        return row?.engine_version === version &&
          row.league_round_id === calculation.league_round_id &&
          row.calculation_run_id === calculation.calculation_run_id &&
          ["preview_ready", "preview_invalidated", "awaiting_certification", "certified"].includes(row.status) &&
          isHash(row.simulation_hash);
      }) || lineage.get(standingsId as string)?.simulation_hash !==
          manifest.source_simulation_hash) continue;

      return {
        leagueRoundId: calculation.league_round_id,
        calculationRunId: calculation.calculation_run_id,
        pointsSimulationId: pointsId as string,
        fantacalcioSimulationId: fantacalcioId as string,
        oneToOneSimulationId: oneToOneId as string,
        standingsSimulationId: standingsId as string,
        uiSimulationId: candidate.id,
        uiSimulationVersion: candidate.simulation_version,
        uiSimulationHash: candidate.simulation_hash as string,
        digitalTwin: twin,
      };
    }
  } catch {
    // Optional optimization: query/shape failures cannot suppress the real build.
  }
  return null;
}

export async function rebuildLeagueRoundSimulation(
  client: SupabaseClient,
  input: {
    leagueRoundId: string;
    createdByMemberId?: string | null;
    correlationId?: string | null;
    versions?: Partial<SimulationPipelineVersions>;
  },
): Promise<RebuiltLeagueRoundSimulation> {
  const versions: SimulationPipelineVersions = {
    ...DEFAULT_SIMULATION_PIPELINE_VERSIONS,
    ...input.versions,
  };

  const surpriseCandidates =
    await loadCanonicalSurpriseCandidates(
      client,
      input.leagueRoundId,
    );

  // R99-S76-R6: opt-in only. The default path remains the certified M370 RPC.
  // This flag is server-side; never enable before deploying and ACL-testing
  // the service_role-only wrapper and H2-v2 database implementation.
  // R99-S76-R30: mandatory single-round canary. A missing/invalid UUID
  // keeps all workers on the certified public RPC, even with flag=on.
  const h2CanaryRoundId =
    process.env.FANTAGOL_R99_H2_CANARY_LEAGUE_ROUND_ID?.trim().toLowerCase();
  const h2CanaryValid =
    h2CanaryRoundId != null &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(h2CanaryRoundId);
  const calculationRpcName =
    process.env.FANTAGOL_R99_H2_WORKER_ENABLED === "on" &&
    h2CanaryValid &&
    input.leagueRoundId.toLowerCase() === h2CanaryRoundId &&
    input.createdByMemberId == null
      ? "build_points_pure_calculation_run_h2_worker_rpc"
      : "build_points_pure_calculation_run_rpc";

  const calculationRows = await callRuntimeRpc<CalculationRunRpcRow>(
    client,
    calculationRpcName,
    {
      p_league_round_id: input.leagueRoundId,
      p_surprise_candidates: surpriseCandidates,
      p_engine_version: versions.resolution,
      p_created_by_member_id: input.createdByMemberId ?? null,
    },
  );
  // Deliberately no retry/fallback on an RPC error: writes may already
  // have happened in the remote transaction; fail closed rather than duplicate.
  const calculation = requireSingleRpcRow(
    calculationRows,
    calculationRpcName,
  );

  const reusable = await tryReuseFinalUiSimulation(client, calculation, versions);
  if (reusable) return reusable;

  const points = await callSingleSimulationRpc(
    client,
    "build_points_preview_simulation_rpc",
    {
      p_calculation_run_id: calculation.calculation_run_id,
      p_simulation_engine_version: versions.points,
      p_created_by_member_id: input.createdByMemberId ?? null,
      p_correlation_id: input.correlationId ?? null,
    },
  );

  const [fantacalcio, oneToOne] = await Promise.all([
    callSingleSimulationRpc(
      client,
      "build_fantacalcio_preview_simulation_rpc",
      {
        p_source_simulation_id: points.simulation_id,
        p_simulation_engine_version: versions.fantacalcio,
        p_created_by_member_id: input.createdByMemberId ?? null,
        p_correlation_id: input.correlationId ?? null,
      },
    ),
    callSingleSimulationRpc(
      client,
      "build_one_to_one_preview_simulation_rpc",
      {
        p_source_simulation_id: points.simulation_id,
        p_simulation_engine_version: versions.oneToOne,
        p_created_by_member_id: input.createdByMemberId ?? null,
        p_correlation_id: input.correlationId ?? null,
      },
    ),
  ]);

  const standings = await callSingleSimulationRpc(
    client,
    "build_standings_preview_simulation_rpc",
    {
      p_source_simulation_id: points.simulation_id,
      p_simulation_engine_version: versions.standings,
      p_created_by_member_id: input.createdByMemberId ?? null,
      p_correlation_id: input.correlationId ?? null,
    },
  );

  const ui = await callSingleSimulationRpc(
    client,
    "build_ui_snapshot_simulation_rpc",
    {
      p_source_simulation_id: standings.simulation_id,
      p_simulation_engine_version: versions.ui,
      p_created_by_member_id: input.createdByMemberId ?? null,
      p_correlation_id: input.correlationId ?? null,
    },
  );

  const digitalTwin = await loadSimulationDigitalTwin(
    client,
    ui.simulation_id,
  );

  return {
    leagueRoundId: calculation.league_round_id,
    calculationRunId: calculation.calculation_run_id,
    pointsSimulationId: points.simulation_id,
    fantacalcioSimulationId: fantacalcio.simulation_id,
    oneToOneSimulationId: oneToOne.simulation_id,
    standingsSimulationId: standings.simulation_id,
    uiSimulationId: ui.simulation_id,
    uiSimulationVersion: ui.simulation_version,
    uiSimulationHash: ui.simulation_hash,
    digitalTwin,
  };
}
