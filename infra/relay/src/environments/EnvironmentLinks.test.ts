import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { PgDialect } from "drizzle-orm/pg-core";

import * as RelayDb from "../db.ts";
import { relayEnvironmentLinks, relayHostRequests } from "../persistence/schema.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";

describe("EnvironmentLinks", () => {
  it.effect("revokes only the active link owned by the requesting user", () => {
    const tables: Array<unknown> = [];
    const updateValues: Array<Record<string, unknown>> = [];
    const whereConditions: Array<unknown> = [];
    const fakeDb = {
      $client: {
        withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
      },
      update: (table: unknown) => {
        tables.push(table);
        return {
          set: (values: Record<string, unknown>) => {
            updateValues.push(values);
            return {
              where: (condition: unknown) => {
                whereConditions.push(condition);
                return table === relayEnvironmentLinks
                  ? {
                      returning: () => {
                        return Effect.succeed([{ environmentId: "env-1" }]);
                      },
                    }
                  : Effect.void;
              },
            };
          },
        };
      },
    } as unknown as RelayDb.RelayDb["Service"];

    return Effect.gen(function* () {
      const links = yield* EnvironmentLinks.EnvironmentLinks;
      const revoked = yield* links.revokeForUser({
        userId: "user-1",
        environmentId: "env-1",
      });

      expect(revoked).toBe(true);
      expect(tables).toEqual([relayEnvironmentLinks, relayHostRequests]);
      expect(updateValues).toHaveLength(2);
      expect(updateValues[0]?.revokedAt).toEqual(updateValues[0]?.updatedAt);
      expect(typeof updateValues[0]?.revokedAt).toBe("string");
      expect(updateValues[1]?.recoveryRevokedAt).toBe(updateValues[0]?.revokedAt);
      expect(whereConditions).toHaveLength(2);

      const dialect = new PgDialect();
      const query = dialect.sqlToQuery(whereConditions[0] as never);
      expect(query.sql).toContain('"relay_environment_links"."user_id" = $1');
      expect(query.sql).toContain('"relay_environment_links"."environment_id" = $2');
      expect(query.sql).toContain('"relay_environment_links"."revoked_at" is null');
      expect(query.params).toEqual(["user-1", "env-1"]);

      const hostRequestQuery = dialect.sqlToQuery(whereConditions[1] as never);
      expect(hostRequestQuery.sql).toContain('"relay_host_requests"."approver_user_id" = $1');
      expect(hostRequestQuery.sql).toContain('"relay_host_requests"."environment_id" = $2');
      expect(hostRequestQuery.sql).toContain('"relay_host_requests"."status" = $3');
      expect(hostRequestQuery.sql).toContain('"relay_host_requests"."recovery_revoked_at" is null');
      expect(hostRequestQuery.params).toEqual(["user-1", "env-1", "linked"]);
    }).pipe(
      Effect.provide(
        EnvironmentLinks.layer.pipe(Layer.provide(Layer.succeed(RelayDb.RelayDb, fakeDb))),
      ),
    );
  });
});
