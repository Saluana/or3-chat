import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readdir,
  readFile,
  lstat,
} from "node:fs/promises";
import { join, basename, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { backupCommand } from "../../packages/or3-cloud/src/commands/backup";
import {
  restoreCommand,
  rollbackCommand,
} from "../../packages/or3-cloud/src/commands/restore";
import { readManifest } from "../../packages/or3-cloud/src/backup/manifests";
import { updateCommand } from "../../packages/or3-cloud/src/commands/update";
import {
  parseEnv,
  serializeEnv,
} from "../../packages/or3-cloud/src/deployment/env";
import { readState } from "../../packages/or3-cloud/src/deployment/state-store";
import { run } from "../../packages/or3-cloud/src/runtime/command-runner";
import { composeArgs } from "../../packages/or3-cloud/src/runtime/compose";
import { imageDigest } from "../../packages/or3-cloud/src/runtime/images";
import { startProject } from "../../packages/or3-cloud/src/runtime/project";
import { PACKAGE_VERSION } from "../../packages/or3-cloud/src/package-info";

// Pull ghcr.io/saluana/or3-chat:0.1.143, then build this checkout as
// or3-shop-drill:step1 using the release-cloud-candidate.yml build arguments
// and source, revision and version labels. Run bun run --cwd packages/or3-cloud build
// to generate the local CLI's managed assets, then bun run test:e2e:shop --managed
// to exercise the managed CLI on a disposable, signed multi-member workspace.
const seed = resolve(process.argv[2] ?? "");
assert.match(basename(seed), /^or3-(workspace-cloud-e2e|shop-signed-seed)-/);
const reportId = "shop.report-builder";
const chartsId = "shop.report-charts";
const shopPath = "/data/admin/shop/offers/" + chartsId + ".json";
const record = await readFile(
  join(seed, "admin/shop/offers", chartsId + ".json"),
  "utf8",
);
assert.equal(JSON.parse(record).terms.kind, "plan");
for (const key of Object.keys(process.env))
  if (
    key.startsWith("OR3_") ||
    /API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|PROXY/i.test(key)
  )
    delete process.env[key];
process.env.OR3_CLOUD_SKIP_PULL = "true";
const docker = async (args: string[]) => {
  const result = await run("docker", args);
  assert(result.ok, result.stderr);
  return result.stdout.trim();
};
assert.match(
  await docker([
    "context",
    "inspect",
    "--format",
    "{{.Endpoints.docker.Host}}",
  ]),
  /^unix:\/\//,
);
assert(
  !process.env.DOCKER_HOST || process.env.DOCKER_HOST.startsWith("unix://"),
  "Remote Docker is forbidden",
);
const baseVersion = "0.1.143";
const baseImage = "ghcr.io/saluana/or3-chat:" + baseVersion;
const candidateImage = "or3-shop-drill:step1";
const baseDigest = await imageDigest(baseImage);
const candidateDigest = await imageDigest(candidateImage);
const temporary = await mkdtemp(join(tmpdir(), "or3-shop-lifecycle-"));
const directory = join(temporary, `shop-drill-${randomUUID()}`);
const port = await new Promise<number>((resolve) => {
  const server = createServer().listen(0, "127.0.0.1", () => {
    const address = server.address();
    assert(address && typeof address !== "string");
    server.close(() => resolve(address.port));
  });
});
const email = "shop-lifecycle@example.test";
const password = `Synthetic-${randomUUID()}!Aa1`;
const backups = join(directory, ".or3-cloud/backups");
const setEnv = (current: Record<string, string>) =>
  writeFile(join(directory, ".env"), serializeEnv(current), { mode: 0o600 });
const app = (code: string) =>
  docker(
    composeArgs(directory, "local", [
      "exec",
      "-T",
      "or3",
      "/nodejs/bin/node",
      "-e",
      code,
    ]),
  );
// Send only the disposable signed fixture's databases, reviewed offers and
// installed extensions into the stopped, private Compose deployment.
async function importSignedFixture() {
  const files: Record<string, string> = {};
  async function collect(name: string) {
    const path = join(seed, name);
    const stat = await lstat(path);
    if (stat.isDirectory()) {
      for (const entry of await readdir(path)) await collect(join(name, entry));
    } else {
      assert(stat.isFile(), "Unexpected fixture entry " + name);
      files[name] = (await readFile(path)).toString("base64");
    }
  }
  const rootNames = await readdir(seed);
  for (const name of ["auth.sqlite", "sync.sqlite", "admin/shop", "extensions"])
    await collect(name);
  for (const db of ["auth.sqlite", "sync.sqlite"]) {
    if (rootNames.includes(db + "-wal")) await collect(db + "-wal");
  }
  const loader = `
    const fs = require('node:fs'), path = require('node:path');
    const files = JSON.parse(fs.readFileSync(0, 'utf8'));
    for (const db of ['auth.sqlite', 'sync.sqlite']) {
      for (const suffix of ['-shm','-wal']) fs.rmSync('/data/'+db+suffix, {force:true});
    }
    for (const [name, contents] of Object.entries(files)) {
      const target = path.join('/data', name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, Buffer.from(contents, 'base64'), { mode: 0o600 });
    }`;
  const process = Bun.spawn(
    [
      "docker",
      ...composeArgs(directory, "local", [
        "run",
        "--rm",
        "--no-deps",
        "-T",
        "--entrypoint",
        "/nodejs/bin/node",
        "or3",
        "-e",
        loader,
      ]),
    ],
    {
      stdin: new Blob([JSON.stringify(files)]),
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  assert.equal(await process.exited, 0, "Could not import signed test data");
}

async function checkMembers(damaged = false, verifyLibraryWrites = false) {
  async function signIn(name: string) {
    const cookies = new Map<string, string>();
    async function request(path: string, data?: object) {
      const origin = "http://127.0.0.1:" + port;
      const response = await fetch(origin + path, {
        method: data ? "POST" : "GET",
        headers: {
          origin,
          "content-type": "application/json",
          "x-or3-cloud-intent": "mutation",
          cookie: [...cookies.values()].join("; "),
        },
        body: data ? JSON.stringify(data) : undefined,
      });
      for (const header of response.headers.getSetCookie()) {
        const value = header.split(";")[0]!;
        cookies.set(value.split("=")[0]!, value);
      }
      return response;
    }
    const signed = await request("/api/basic-auth/sign-in", {
      email: "shop-" + name + "@example.test",
      password: "DisposableShop!123",
    });
    assert(signed.ok, "Sign-in failed for " + name + ": " + signed.status);
    const list = await request("/api/workspaces");
    assert(list.ok);
    const { workspaces } = (await list.json()) as {
      workspaces: { id: string }[];
    };
    return { request, workspaces };
  }
  const kept = await signIn("member");
  const locked = await signIn("after");
  const shared = kept.workspaces.filter((a) =>
    locked.workspaces.some((b) => b.id === a.id),
  );
  assert.equal(shared.length, 1);
  const checks = [];
  for (const person of [kept, locked]) {
    const switched = await person.request("/api/workspaces/active", {
      id: shared[0]!.id,
    });
    assert(switched.ok);
    const res = await person.request("/api/plugins/runtime-manifest");
    assert(res.ok);
    const { runtime } = (await res.json()) as {
      runtime: Record<string, {
        descriptorStatus: string;
        blockCode?: string;
        loadDeniedReason?: string;
      }>;
    };
    const report = runtime[reportId];
    if (person === kept)
      assert.equal(
        report?.descriptorStatus,
        "ready",
        `Kept member's Report Builder status: ${report?.blockCode ?? "unknown"} (${report?.loadDeniedReason ?? "unknown"})`,
      );
    else
      assert(
        runtime[reportId] && runtime[reportId].descriptorStatus !== "ready",
      );
    const summary = await person.request(
      "/api/plugins/" + chartsId + "/summary",
    );
    if (damaged) {
      assert(
        runtime[chartsId] && runtime[chartsId].descriptorStatus !== "ready",
      );
      assert([403, 503].includes(summary.status));
    } else if (person === kept) {
      assert.equal(summary.status, 200);
      assert.deepEqual(await summary.json(), { title: "Report summary" });
    } else assert.equal(summary.status, 403);
    if (verifyLibraryWrites && person === kept) {
      for (const hidden of [true, false]) {
        const changed = await person.request("/api/shop/plugins/" + reportId + "/hide", {
          workspaceId: shared[0]!.id, hidden,
        });
        assert(changed.ok, "Restored library edit failed: " + changed.status);
        const list = await person.request("/api/shop/library");
        assert(list.ok);
        const library = await list.json() as { items: { pluginId: string }[] };
        assert.equal(library.items.some((item) => item.pluginId === reportId), !hidden);
      }
    }
    checks.push({
      member: person === kept ? "kept" : "locked",
      workspaceId: shared[0]!.id,
      report: runtime[reportId]!.descriptorStatus,
      chartsRoute: summary.status,
    });
  }
  return checks;
}
const backup = async () => {
  const before = new Set(await readdir(backups));
  await backupCommand(directory, [], {});
  const created = (await readdir(backups)).filter((name) => !before.has(name));
  assert.equal(created.length, 1);
  return await readManifest(join(backups, created[0]!), directory);
};
const evidence = {
  baseDigest,
  candidateDigest,
  managedBackupOfShopFile: false,
  managedRestoreOfShopFile: false,
  managedRollbackWithShopFile: false,
  damageScopedToOffer: false,
  restoredMembers: [] as Awaited<ReturnType<typeof checkMembers>>,
};
const passwordPath = join(temporary, "admin-password");
await writeFile(passwordPath, password, { mode: 0o600 });
try {
  // The published CLI validates its image against the release's authenticated digest.
  const init = Bun.spawn(
    [
      "npm",
      "exec",
      "--yes",
      "--package=@or3/cloud@" + baseVersion,
      "--",
      "or3",
      "init",
      directory,
      "--local",
      "--admin-email",
      email,
      "--admin-password-file",
      passwordPath,
      "--port",
      String(port),
    ],
    { cwd: temporary, stdout: "ignore", stderr: "pipe" },
  );
  const [status, error] = await Promise.all([
    init.exited,
    new Response(init.stderr).text(),
  ]);
  assert.equal(status, 0, error);
  assert.equal((await readState(directory)).imageDigest, baseDigest);
  process.env.OR3_CLOUD_TEST_IMAGE = candidateImage;
  await updateCommand(directory, { to: PACKAGE_VERSION });
  const updated = await readState(directory);
  assert.equal(updated.imageDigest, candidateDigest);
  assert.equal(updated.rollback?.imageDigest, baseDigest);
  const candidate = {
    ...parseEnv(await readFile(join(directory, ".env"), "utf8")),
    OR3_SHOP_ENABLED: "true",
    OR3_PLUGIN_MODULE_LOADER_V2_ENABLED: "true",
    OR3_PLUGIN_RUNTIME_V2_ENABLED: "true",
    OR3_PLUGIN_ISOLATION_ENABLED: "true",
  };
  await setEnv(candidate);
  await docker(composeArgs(directory, "local", ["stop", "or3"]));
  await importSignedFixture();
  await startProject(directory, "local", candidate);
  await checkMembers();
  const snapshot = await backup();
  evidence.managedBackupOfShopFile = true;
  await app(
    `require('node:fs').writeFileSync(${JSON.stringify(shopPath)}, '{bad')`,
  );
  await checkMembers(true);
  evidence.damageScopedToOffer = true;
  await rollbackCommand(directory, { yes: true });
  assert.equal((await readState(directory)).imageDigest, baseDigest);
  assert.equal(
    await app(
      `console.log(require('node:fs').existsSync(${JSON.stringify(shopPath)}))`,
    ),
    "false",
  );
  evidence.managedRollbackWithShopFile = true;
  await restoreCommand(directory, { yes: true }, [snapshot.backupId]);
  assert.equal((await readState(directory)).imageDigest, candidateDigest);
  assert.equal(
    await app(
      `console.log(require('node:fs').readFileSync(${JSON.stringify(shopPath)}, 'utf8'))`,
    ),
    record.trim(),
  );
  evidence.restoredMembers = await checkMembers(false, true);
  evidence.restoredLibraryWritable = true;
  evidence.managedRestoreOfShopFile = true;
} finally {
  const report = join(process.cwd(), "output/shop/managed-lifecycle.json");
  await mkdir(join(process.cwd(), "output/shop"), { recursive: true });
  await writeFile(report, `${JSON.stringify(evidence, null, 2)}\n`);
  if (await Bun.file(join(directory, ".env")).exists())
    await docker(composeArgs(directory, "local", ["down", "--volumes"]));
  console.log(`Disposable directory: ${directory}`);
}
