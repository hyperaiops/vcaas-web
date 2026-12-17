import assert from "node:assert/strict";
import { test } from "node:test";
import type { Prisma } from "@prisma/client";
import { generateDeploymentSshKey } from "../app/lib/deployment/ssh-key";
import { KeypairError, rejectUnsafeKeypairReset } from "../app/api/v1/deployment/servers/[serverId]/keypair/shared";

// Only the two ownership-scoped, locking reads are implemented. Any attempt
// to write or contact an actual server is outside this synthetic transaction.
function fakeTransaction(pair: { publicKey: string; privateKey: string }) {
  const queries: string[] = [];
  const transaction = {
    async $queryRaw(parts: TemplateStringsArray, ...values: string[]) {
      const sql = parts.join("?");
      queries.push(sql);
      assert.match(sql, /FOR UPDATE/);
      if (sql.includes("FROM servers")) {
        return values[0] === "server" && values[1] === "owner" ? [{ publicKey: pair.publicKey }] : [];
      }
      assert.match(sql, /FROM server_secrets/);
      assert.deepEqual(values, ["server", "owner", "ssh-private-key"]);
      return [{ value: pair.privateKey }];
    },
  } as unknown as Prisma.TransactionClient;
  return { transaction, queries };
}

function hasCode(code: string) {
  return (error: unknown) => error instanceof KeypairError && error.code === code;
}

test("reset fails closed and leaves credentials unchanged, including concurrent attempts", async () => {
  const pair = generateDeploymentSshKey();
  const before = { ...pair };
  const { transaction, queries } = fakeTransaction(pair);
  const attempts = await Promise.allSettled(Array.from({ length: 4 }, () =>
    rejectUnsafeKeypairReset(transaction, "server", "owner", pair.publicKey),
  ));
  for (const result of attempts) {
    assert.equal(result.status, "rejected");
    if (result.status === "rejected") assert.ok(hasCode("KEYPAIR_RESET_UNAVAILABLE")(result.reason));
  }
  assert.equal(queries.length, 8);
  assert.deepEqual(pair, before);
});

test("reset retains owner isolation, stale-key and corrupt-key checks", async () => {
  const pair = generateDeploymentSshKey();
  const other = generateDeploymentSshKey();
  const { transaction } = fakeTransaction(pair);
  await assert.rejects(rejectUnsafeKeypairReset(transaction, "server", "other", pair.publicKey), hasCode("SERVER_NOT_FOUND"));
  await assert.rejects(rejectUnsafeKeypairReset(transaction, "server", "owner", other.publicKey), hasCode("KEYPAIR_STALE"));
  const broken = fakeTransaction({ publicKey: pair.publicKey, privateKey: other.privateKey });
  await assert.rejects(rejectUnsafeKeypairReset(broken.transaction, "server", "owner", pair.publicKey), hasCode("KEYPAIR_INVALID"));
});
