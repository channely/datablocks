import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createTrainingServer } from "./training.mjs";

async function createFixture(t, { base = "/datablocks/", manifest = true } = {}) {
  const dist = await mkdtemp(join(tmpdir(), "datablocks-training-"));
  t.after(() => rm(dist, { recursive: true, force: true }));
  await mkdir(join(dist, "assets"));
  const files = {
    "training.html": "<title>Training</title>",
    "index.html": "<title>Legacy editor</title>",
    "assets/training-a1.js": "export {};",
    "assets/unlisted.js": "export {};",
  };
  if (manifest) {
    files["training-release.json"] = JSON.stringify({
      version: 1,
      base,
      assets: ["assets/training-a1.js"],
    });
  }
  await Promise.all(Object.entries(files).map(([file, text]) => writeFile(join(dist, file), text)));
  return dist;
}

async function listen(t, options) {
  const server = await createTrainingServer(options);
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("serves the training HTML, health, and allowlisted assets under the build base", async (t) => {
  const dist = await createFixture(t);
  const url = await listen(t, { dist, env: { DATABLOCKS_RELEASE_ID: "abc123" } });
  const root = await fetch(url, { redirect: "manual" });
  assert.equal(root.status, 308);
  assert.equal(root.headers.get("location"), "/datablocks/");

  const home = await fetch(`${url}/datablocks/`);
  assert.equal(home.status, 200);
  assert.equal(await home.text(), "<title>Training</title>");
  assert.equal(home.headers.get("cache-control"), "no-cache");
  assert.match(home.headers.get("content-security-policy"), /connect-src 'self'/);
  assert.equal(home.headers.get("x-content-type-options"), "nosniff");

  const alias = await fetch(`${url}/datablocks/training.html`, { method: "HEAD" });
  assert.equal(alias.status, 200);
  assert.equal(await alias.text(), "");
  assert.equal(alias.headers.get("content-length"), "23");

  const asset = await fetch(`${url}/datablocks/assets/training-a1.js?cache-bust=1`);
  assert.equal(await asset.text(), "export {};");
  assert.match(asset.headers.get("cache-control"), /immutable/);
  assert.match(asset.headers.get("content-type"), /javascript/);

  const health = await fetch(`${url}/datablocks/healthz`);
  assert.deepEqual(await health.json(), { status: "ok", release: "abc123" });
});

test("hides the legacy app, unlisted files, and release metadata", async (t) => {
  const dist = await createFixture(t);
  const url = await listen(t, { dist, env: {} });
  const paths = [
    "/datablocks/index.html",
    "/datablocks/data/flows/introduction.json",
    "/datablocks/training-release.json",
    "/datablocks/assets/unlisted.js",
    "/datablocks/assets/%74raining-a1.js",
  ];
  await Promise.all(
    paths.map(async (path) => assert.equal((await fetch(`${url}${path}`)).status, 404, path)),
  );
  const post = await fetch(`${url}/datablocks/`, { method: "POST" });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET, HEAD");
});

test("refuses the shared build and symlinked release assets before listening", async (t) => {
  const shared = await createFixture(t, { manifest: false });
  await assert.rejects(createTrainingServer({ dist: shared, env: {} }), { code: "ENOENT" });

  const dist = await createFixture(t);
  const asset = join(dist, "assets", "training-a1.js");
  await rm(asset);
  await symlink(join(shared, "index.html"), asset);
  await assert.rejects(createTrainingServer({ dist, env: {} }), /outside its expected location/);
});

test("uses the release base for the gateway and never calls a provider without configuration", async (t) => {
  const dist = await createFixture(t, { base: "/workbench/" });
  const url = await listen(t, {
    dist,
    env: {},
    fetchImpl: () => assert.fail("Provider was called without configuration"),
  });
  const status = await fetch(`${url}/workbench/api/bailian/status`);
  assert.equal(status.status, 200);
  assert.equal((await fetch(`${url}/datablocks/api/bailian/status`)).status, 404);
  const probe = await fetch(`${url}/workbench/api/bailian/probe`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: url },
    body: "{}",
  });
  assert.ok(probe.status >= 400);
});
